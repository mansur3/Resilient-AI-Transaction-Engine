import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { authFetch, db } from './firebase.ts';
import { handleFirestoreError, OperationType } from './firestoreError.ts';

export type CrashPoint =
  | 'none'
  | 'after_lock'
  | 'after_debit_reserve'
  | 'mid_gateway'
  | 'before_outbox';

export interface UserProfileDoc {
  uid: string;
  email: string;
  displayName: string;
  walletBalanceCents: number;
  reservedCents: number;
  version: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TicketDoc {
  ticketId: string;
  userId: string;
  threadId: string;
  title: string;
  category: 'refund' | 'payment' | 'subscription' | 'dispute' | 'adjustment';
  priority: 'low' | 'medium' | 'high' | 'critical';
  status: 'open' | 'processing' | 'interrupted' | 'resolved' | 'failed';
  amountCents: number;
  summary: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TransactionDoc {
  txId: string;
  userId: string;
  ticketId: string;
  threadId: string;
  idempotencyKey: string;
  txType: 'debit' | 'refund' | 'credit';
  amountCents: number;
  currency: 'USD';
  status: 'initiated' | 'locked' | 'debit_reserved' | 'interrupted' | 'completed' | 'compensated';
  currentNode:
    | 'intake'
    | 'ticket_raised'
    | 'lock_acquired'
    | 'debit_reserved'
    | 'payment_gateway'
    | 'outbox_committed'
    | 'completed'
    | 'recovered';
  lockOwner: string;
  lockVersion: number;
  crashPoint: CrashPoint;
  errorMessage: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CheckpointDoc {
  checkpointId: string;
  userId: string;
  threadId: string;
  txId: string;
  parentCheckpointId: string;
  node: string;
  stepIndex: number;
  status: 'saved' | 'interrupted' | 'resumed' | 'completed';
  snapshotSummary: string;
  createdAt?: unknown;
}

export interface OutboxEventDoc {
  eventId: string;
  userId: string;
  aggregateType: 'transaction' | 'ticket';
  aggregateId: string;
  eventType:
    | 'PAYMENT_INITIATED'
    | 'PAYMENT_INTERRUPTED'
    | 'PAYMENT_COMPLETED'
    | 'PAYMENT_COMPENSATED'
    | 'TICKET_RESOLVED';
  payloadSummary: string;
  status: 'pending' | 'processing' | 'dispatched' | 'dead_letter';
  attempts: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ChatMessageDoc {
  messageId: string;
  userId: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  ticketId: string;
  txId: string;
  checkpointNode: string;
  createdAt?: unknown;
}

export interface ExecutionOutcome {
  idempotentHit: boolean;
  interrupted: boolean;
  txId: string;
  ticketId: string;
  idempotencyKey: string;
  status: string;
  message: string;
}

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export async function ensureUserWallet(
  uid: string,
  email: string,
  displayName: string,
): Promise<UserProfileDoc> {
  const path = `users/${uid}`;
  const ref = doc(db, 'users', uid);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      return snap.data() as UserProfileDoc;
    }
    const profile: UserProfileDoc = {
      uid,
      email: email || `${uid}@example.com`,
      displayName: (displayName || 'Workspace Operator').slice(0, 120),
      walletBalanceCents: 250000, // $2,500.00 starting ledger balance
      reservedCents: 0,
      version: 1,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(ref, profile);
    return profile;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function appendChatMessage(msg: Omit<ChatMessageDoc, 'messageId' | 'createdAt'>): Promise<void> {
  const messageId = makeId('msg');
  const path = `chatMessages/${messageId}`;
  try {
    await setDoc(doc(db, 'chatMessages', messageId), {
      messageId,
      userId: msg.userId,
      threadId: msg.threadId,
      role: msg.role,
      content: msg.content.slice(0, 4000),
      ticketId: msg.ticketId || '',
      txId: msg.txId || '',
      checkpointNode: msg.checkpointNode || '',
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function executeResilientTransaction(params: {
  userId: string;
  threadId: string;
  ticket: {
    ticketId: string;
    title: string;
    category: TicketDoc['category'];
    priority: TicketDoc['priority'];
    amountCents: number;
    summary: string;
  };
  transaction: {
    txId: string;
    txType: TransactionDoc['txType'];
    amountCents: number;
    idempotencyKey: string;
    crashPoint: CrashPoint;
  };
}): Promise<ExecutionOutcome> {
  const { userId, threadId, ticket, transaction } = params;
  const resourceKey = `wallet_${userId}`;

  // 1. Check persisted idempotency in Firestore first (survives server restarts)
  try {
    const existingQuery = query(
      collection(db, 'transactions'),
      where('userId', '==', userId),
      where('idempotencyKey', '==', transaction.idempotencyKey),
      limit(1),
    );
    const existingSnap = await getDocs(existingQuery);
    if (!existingSnap.empty) {
      const existingTx = existingSnap.docs[0].data() as TransactionDoc;
      return {
        idempotentHit: true,
        interrupted: existingTx.status === 'interrupted',
        txId: existingTx.txId,
        ticketId: existingTx.ticketId,
        idempotencyKey: existingTx.idempotencyKey,
        status: existingTx.status,
        message: `Idempotency hit (${existingTx.idempotencyKey}): returned existing ${existingTx.status} transaction ${existingTx.txId} with zero duplicate charges.`,
      };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'transactions');
  }

  // 2. Acquire Redis distributed lock & check in-memory idempotency cache
  const lockResp = await authFetch('/api/coordinator/lock', {
    method: 'POST',
    body: JSON.stringify({
      resourceKey,
      txId: transaction.txId,
      idempotencyKey: transaction.idempotencyKey,
      ttlMs: 45000,
    }),
  });

  const lockData = (await lockResp.json()) as {
    idempotentHit?: boolean;
    acquired?: boolean;
    error?: string;
    lock?: { owner: string; fencingToken: number };
    existingRecord?: { txId: string; ticketId: string; status: string; responseSummary: string };
  };

  if (lockData.idempotentHit && lockData.existingRecord) {
    return {
      idempotentHit: true,
      interrupted: lockData.existingRecord.status === 'interrupted',
      txId: lockData.existingRecord.txId,
      ticketId: lockData.existingRecord.ticketId,
      idempotencyKey: transaction.idempotencyKey,
      status: lockData.existingRecord.status,
      message: `Redis idempotency cache hit: ${lockData.existingRecord.responseSummary}`,
    };
  }

  if (!lockResp.ok || !lockData.acquired || !lockData.lock) {
    throw new Error(lockData.error || 'Could not acquire distributed lock on wallet.');
  }

  const lockOwner = lockData.lock.owner;
  const fencingToken = lockData.lock.fencingToken;
  const crashPoint = transaction.crashPoint;
  const willCrash = crashPoint !== 'none';

  // Determine checkpoint nodes traversed before completion or simulated crash
  const nodesOrder: Array<{ node: TransactionDoc['currentNode']; summary: string }> = [
    { node: 'intake', summary: `User query parsed on thread ${threadId}` },
    { node: 'ticket_raised', summary: `Ticket ${ticket.ticketId} (${ticket.category}) initialized` },
    { node: 'lock_acquired', summary: `Redis lock ${lockOwner} acquired (fence #${fencingToken})` },
    {
      node: 'debit_reserved',
      summary:
        transaction.txType === 'debit'
          ? `Reserved $${(transaction.amountCents / 100).toFixed(2)} in escrow`
          : `Validated ${transaction.txType} of $${(transaction.amountCents / 100).toFixed(2)}`,
    },
    { node: 'payment_gateway', summary: 'Payment processor settlement phase' },
    { node: 'outbox_committed', summary: 'Transactional outbox event written atomically' },
    { node: 'completed', summary: 'Transaction settled and ticket resolved' },
  ];

  const crashNodeCutoff: Record<CrashPoint, number> = {
    none: nodesOrder.length - 1,
    after_lock: 2,
    after_debit_reserve: 3,
    mid_gateway: 4,
    before_outbox: 4,
  };

  const lastIndex = crashNodeCutoff[crashPoint];
  const finalNode = nodesOrder[lastIndex].node;
  const reservesFundsOnCrash =
    willCrash &&
    transaction.txType === 'debit' &&
    (crashPoint === 'after_debit_reserve' || crashPoint === 'mid_gateway' || crashPoint === 'before_outbox');

  // 3. Atomic Firestore runTransaction (optimistic lock version check + ticket + tx + checkpoints + outbox)
  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db, 'users', userId);
      const userSnap = await tx.get(userRef);
      if (!userSnap.exists()) {
        throw new Error('User wallet profile does not exist.');
      }
      const userData = userSnap.data() as UserProfileDoc;

      if (transaction.txType === 'debit' && userData.walletBalanceCents < transaction.amountCents) {
        throw new Error(
          `Insufficient available balance ($${(userData.walletBalanceCents / 100).toFixed(2)}) for $${(transaction.amountCents / 100).toFixed(2)} transaction.`,
        );
      }

      let nextBalance = userData.walletBalanceCents;
      let nextReserved = userData.reservedCents;

      if (!willCrash) {
        if (transaction.txType === 'debit') {
          nextBalance -= transaction.amountCents;
        } else {
          nextBalance += transaction.amountCents;
        }
      } else if (reservesFundsOnCrash) {
        nextBalance -= transaction.amountCents;
        nextReserved += transaction.amountCents;
      }

      tx.update(userRef, {
        walletBalanceCents: nextBalance,
        reservedCents: nextReserved,
        version: userData.version + 1,
        updatedAt: serverTimestamp(),
      });

      const ticketRef = doc(db, 'tickets', ticket.ticketId);
      tx.set(ticketRef, {
        ticketId: ticket.ticketId,
        userId,
        threadId,
        title: ticket.title.slice(0, 140),
        category: ticket.category,
        priority: ticket.priority,
        status: willCrash ? 'interrupted' : 'resolved',
        amountCents: ticket.amountCents,
        summary: ticket.summary.slice(0, 1000),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      const txRef = doc(db, 'transactions', transaction.txId);
      tx.set(txRef, {
        txId: transaction.txId,
        userId,
        ticketId: ticket.ticketId,
        threadId,
        idempotencyKey: transaction.idempotencyKey,
        txType: transaction.txType,
        amountCents: transaction.amountCents,
        currency: 'USD',
        status: willCrash ? 'interrupted' : 'completed',
        currentNode: finalNode,
        lockOwner,
        lockVersion: fencingToken,
        crashPoint,
        errorMessage: willCrash
          ? `Server process terminated at node "${finalNode}" mid-transaction.`
          : '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      let parentCpId = '';
      for (let i = 0; i <= lastIndex; i += 1) {
        const cpId = makeId(`cp_${i}`);
        const step = nodesOrder[i];
        const isCrashStep = willCrash && i === lastIndex;
        const cpRef = doc(db, 'checkpoints', cpId);
        tx.set(cpRef, {
          checkpointId: cpId,
          userId,
          threadId,
          txId: transaction.txId,
          parentCheckpointId: parentCpId,
          node: step.node,
          stepIndex: i,
          status: isCrashStep ? 'interrupted' : i === nodesOrder.length - 1 ? 'completed' : 'saved',
          snapshotSummary: isCrashStep
            ? `CRASHED at ${step.node}: ${step.summary}`
            : step.summary,
          createdAt: serverTimestamp(),
        });
        parentCpId = cpId;
      }

      const outboxId = makeId('obx');
      const outboxRef = doc(db, 'outbox', outboxId);
      tx.set(outboxRef, {
        eventId: outboxId,
        userId,
        aggregateType: 'transaction',
        aggregateId: transaction.txId,
        eventType: willCrash ? 'PAYMENT_INTERRUPTED' : 'PAYMENT_COMPLETED',
        payloadSummary: willCrash
          ? `Crash at ${finalNode}; ticket ${ticket.ticketId}; escrow=${reservesFundsOnCrash ? transaction.amountCents : 0}c`
          : `Settled ${transaction.txType} $${(transaction.amountCents / 100).toFixed(2)} for ticket ${ticket.ticketId}`,
        status: willCrash ? 'pending' : 'dispatched',
        attempts: willCrash ? 0 : 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    // Ensure lock is released on failed pre-commit validation
    await authFetch('/api/coordinator/release-locks', { method: 'POST' }).catch(() => undefined);
    handleFirestoreError(error, OperationType.WRITE, `transactions/${transaction.txId}`);
  }

  // 4. Commit idempotency record in Redis (keep lock alive on crash to visualize stale lock lease)
  await authFetch('/api/coordinator/commit', {
    method: 'POST',
    body: JSON.stringify({
      resourceKey,
      owner: lockOwner,
      idempotencyKey: transaction.idempotencyKey,
      txId: transaction.txId,
      ticketId: ticket.ticketId,
      status: willCrash ? 'interrupted' : 'completed',
      amountCents: transaction.amountCents,
      txType: transaction.txType,
      responseSummary: willCrash
        ? `Interrupted at ${finalNode} (awaiting recovery)`
        : `Completed $${(transaction.amountCents / 100).toFixed(2)} ${transaction.txType}`,
      keepLockOnCrash: willCrash,
    }),
  });

  return {
    idempotentHit: false,
    interrupted: willCrash,
    txId: transaction.txId,
    ticketId: ticket.ticketId,
    idempotencyKey: transaction.idempotencyKey,
    status: willCrash ? 'interrupted' : 'completed',
    message: willCrash
      ? `Simulated server crash at node "${finalNode}". Wallet lock, checkpoint, and pending outbox event preserved for recovery.`
      : `Transaction ${transaction.txId} committed atomically with outbox dispatch and LangGraph checkpoints.`,
  };
}

export async function recoverInterruptedTransaction(params: {
  userId: string;
  txId: string;
  resolution: 'complete' | 'compensate';
}): Promise<ExecutionOutcome> {
  const { userId, txId, resolution } = params;
  const resourceKey = `wallet_${userId}`;

  // Release any stale lock held by the crashed worker, then acquire a fresh fenced lock
  await authFetch('/api/coordinator/release-locks', { method: 'POST' });

  const recoveryLockResp = await authFetch('/api/coordinator/lock', {
    method: 'POST',
    body: JSON.stringify({
      resourceKey,
      txId,
      idempotencyKey: `recover_${txId}_${Date.now()}`,
      ttlMs: 30000,
    }),
  });
  const recoveryLockData = (await recoveryLockResp.json()) as {
    acquired?: boolean;
    lock?: { owner: string; fencingToken: number };
    error?: string;
  };
  if (!recoveryLockResp.ok || !recoveryLockData.acquired || !recoveryLockData.lock) {
    throw new Error(recoveryLockData.error || 'Failed to acquire recovery lock.');
  }

  const newOwner = recoveryLockData.lock.owner;
  const newFence = recoveryLockData.lock.fencingToken;

  // Query pending outbox event and checkpoint count for this txId beforehand
  const outboxSnap = await getDocs(
    query(
      collection(db, 'outbox'),
      where('userId', '==', userId),
      where('aggregateId', '==', txId),
      limit(5),
    ),
  );
  const cpSnap = await getDocs(
    query(
      collection(db, 'checkpoints'),
      where('userId', '==', userId),
      where('txId', '==', txId),
      limit(20),
    ),
  );
  const lastCp = cpSnap.docs
    .map((d) => d.data() as CheckpointDoc)
    .sort((a, b) => b.stepIndex - a.stepIndex)[0];

  let resolvedTicketId = '';
  let resolvedIdemKey = '';
  let resolvedAmount = 0;
  let resolvedType: TransactionDoc['txType'] = 'debit';
  let alreadyTerminal = false;

  try {
    await runTransaction(db, async (tx) => {
      const txRef = doc(db, 'transactions', txId);
      const txSnap = await tx.get(txRef);
      if (!txSnap.exists()) {
        throw new Error(`Transaction ${txId} not found.`);
      }
      const txData = txSnap.data() as TransactionDoc;
      resolvedTicketId = txData.ticketId;
      resolvedIdemKey = txData.idempotencyKey;
      resolvedAmount = txData.amountCents;
      resolvedType = txData.txType;

      if (txData.status === 'completed' || txData.status === 'compensated') {
        alreadyTerminal = true;
        return;
      }

      const userRef = doc(db, 'users', userId);
      const userSnap = await tx.get(userRef);
      if (!userSnap.exists()) {
        throw new Error('User wallet profile missing.');
      }
      const userData = userSnap.data() as UserProfileDoc;

      const ticketRef = doc(db, 'tickets', txData.ticketId);
      const ticketSnap = await tx.get(ticketRef);

      const hadReservedEscrow =
        txData.txType === 'debit' &&
        (txData.crashPoint === 'after_debit_reserve' ||
          txData.crashPoint === 'mid_gateway' ||
          txData.crashPoint === 'before_outbox');

      let nextBalance = userData.walletBalanceCents;
      let nextReserved = userData.reservedCents;

      if (resolution === 'complete') {
        if (txData.txType === 'debit') {
          if (hadReservedEscrow) {
            nextReserved = Math.max(0, nextReserved - txData.amountCents);
          } else {
            if (nextBalance < txData.amountCents) {
              throw new Error('Insufficient balance to complete interrupted debit.');
            }
            nextBalance -= txData.amountCents;
          }
        } else {
          nextBalance += txData.amountCents;
        }
      } else {
        // Compensate: release escrow back to available balance
        if (hadReservedEscrow) {
          const releaseAmount = Math.min(nextReserved, txData.amountCents);
          nextReserved -= releaseAmount;
          nextBalance += releaseAmount;
        }
      }

      const finalStatus = resolution === 'complete' ? 'completed' : 'compensated';

      tx.update(userRef, {
        walletBalanceCents: nextBalance,
        reservedCents: nextReserved,
        version: userData.version + 1,
        updatedAt: serverTimestamp(),
      });

      tx.update(txRef, {
        status: finalStatus,
        currentNode: 'recovered',
        lockOwner: newOwner,
        lockVersion: Math.max(txData.lockVersion + 1, newFence),
        crashPoint: txData.crashPoint,
        errorMessage: '',
        updatedAt: serverTimestamp(),
      });

      if (ticketSnap.exists() && (ticketSnap.data() as TicketDoc).status !== 'resolved') {
        tx.update(ticketRef, {
          status: 'resolved',
          summary: `${(ticketSnap.data() as TicketDoc).summary} [Recovered: ${finalStatus}]`.slice(0, 1000),
          updatedAt: serverTimestamp(),
        });
      }

      const recoveryCpId = makeId('cp_rec');
      tx.set(doc(db, 'checkpoints', recoveryCpId), {
        checkpointId: recoveryCpId,
        userId,
        threadId: txData.threadId,
        txId,
        parentCheckpointId: lastCp?.checkpointId ?? '',
        node: 'recovered',
        stepIndex: (lastCp?.stepIndex ?? 0) + 1,
        status: 'completed',
        snapshotSummary: `Resumed from ${lastCp?.node ?? txData.currentNode} -> ${finalStatus} (fence #${newFence})`,
        createdAt: serverTimestamp(),
      });

      // Flush pending outbox events atomically
      for (const obDoc of outboxSnap.docs) {
        const obData = obDoc.data() as OutboxEventDoc;
        if (obData.status !== 'dispatched') {
          tx.update(doc(db, 'outbox', obDoc.id), {
            eventType: resolution === 'complete' ? 'PAYMENT_COMPLETED' : 'PAYMENT_COMPENSATED',
            payloadSummary: `Recovered ${txId} (${finalStatus}) from checkpoint ${lastCp?.node ?? txData.currentNode}`,
            status: 'dispatched',
            attempts: obData.attempts + 1,
            updatedAt: serverTimestamp(),
          });
        }
      }
    });
  } catch (error) {
    await authFetch('/api/coordinator/release-locks', { method: 'POST' }).catch(() => undefined);
    handleFirestoreError(error, OperationType.WRITE, `transactions/${txId}`);
  }

  const finalStatus = resolution === 'complete' ? 'completed' : 'compensated';

  await authFetch('/api/coordinator/commit', {
    method: 'POST',
    body: JSON.stringify({
      resourceKey,
      owner: newOwner,
      idempotencyKey: resolvedIdemKey,
      txId,
      ticketId: resolvedTicketId,
      status: finalStatus,
      amountCents: resolvedAmount,
      txType: resolvedType,
      responseSummary: `Recovered via ${finalStatus} from checkpoint`,
      keepLockOnCrash: false,
    }),
  });

  return {
    idempotentHit: alreadyTerminal,
    interrupted: false,
    txId,
    ticketId: resolvedTicketId,
    idempotencyKey: resolvedIdemKey,
    status: finalStatus,
    message: alreadyTerminal
      ? `Transaction ${txId} was already in a terminal state.`
      : `Recovered transaction ${txId} from checkpoint (${finalStatus}) and dispatched outbox event.`,
  };
}

export async function flushPendingOutboxEvents(userId: string): Promise<number> {
  try {
    const q = query(
      collection(db, 'outbox'),
      where('userId', '==', userId),
      where('status', '==', 'pending'),
      limit(20),
    );
    const snap = await getDocs(q);
    if (snap.empty) return 0;

    const batch = writeBatch(db);
    let count = 0;
    for (const d of snap.docs) {
      const data = d.data() as OutboxEventDoc;
      batch.update(doc(db, 'outbox', d.id), {
        status: 'dispatched',
        attempts: data.attempts + 1,
        payloadSummary: data.payloadSummary,
        eventType: data.eventType,
        updatedAt: serverTimestamp(),
      });
      count += 1;
    }
    await batch.commit();
    return count;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, 'outbox');
  }
}
