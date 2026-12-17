import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import { auth, authFetch, db, logOut, signInWithGoogle } from './lib/firebase.ts';
import { handleFirestoreError, OperationType } from './lib/firestoreError.ts';
import {
  appendChatMessage,
  ensureUserWallet,
  executeResilientTransaction,
  flushPendingOutboxEvents,
  recoverInterruptedTransaction,
  type ChatMessageDoc,
  type CheckpointDoc,
  type CrashPoint,
  type OutboxEventDoc,
  type TicketDoc,
  type TransactionDoc,
  type UserProfileDoc,
} from './lib/transactionEngine.ts';
import { TopBar, type ActiveTab } from './components/TopBar.tsx';
import { AuthScreen } from './components/AuthScreen.tsx';
import { ChatWorkspace } from './components/ChatWorkspace.tsx';
import { LedgerAndLocksView } from './components/LedgerAndLocksView.tsx';
import { RecoveryLabView } from './components/RecoveryLabView.tsx';
import { PythonSqlViewer } from './components/PythonSqlViewer.tsx';

interface CoordinatorSnapshot {
  locks: Array<{
    key: string;
    owner: string;
    fencingToken: number;
    expiresAt: number;
    txId: string;
  }>;
  idempotencyKeys: Array<{
    key: string;
    txId: string;
    status: string;
    amountCents: number;
    txType: string;
    responseSummary: string;
  }>;
  serverTime: number;
}

interface PlannedActionResponse {
  actionType: 'raise_ticket_and_execute' | 'recover_transaction' | 'check_status';
  ticket?: {
    ticketId: string;
    title: string;
    category: TicketDoc['category'];
    priority: TicketDoc['priority'];
    amountCents: number;
    summary: string;
  };
  transaction?: {
    txId: string;
    txType: TransactionDoc['txType'];
    amountCents: number;
    idempotencyKey: string;
    crashPoint: CrashPoint;
  };
  recoveryTargetTxId?: string;
  recoveryResolution?: 'complete' | 'compensate';
}

function makeThreadId(): string {
  return `thr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function getCreatedMillis(docItem: { createdAt?: unknown }): number {
  const ts = docItem.createdAt as { toMillis?: () => number } | undefined;
  return ts?.toMillis?.() ?? 0;
}

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>('workspace');
  const [threadId, setThreadId] = useState<string>(() => makeThreadId());
  const [crashMode, setCrashMode] = useState<CrashPoint>('none');

  const [wallet, setWallet] = useState<UserProfileDoc | null>(null);
  const [tickets, setTickets] = useState<TicketDoc[]>([]);
  const [transactions, setTransactions] = useState<TransactionDoc[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointDoc[]>([]);
  const [outboxEvents, setOutboxEvents] = useState<OutboxEventDoc[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessageDoc[]>([]);
  const [coordinatorSnapshot, setCoordinatorSnapshot] = useState<CoordinatorSnapshot | null>(null);

  const [isBusy, setIsBusy] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // 1. Auth Readiness Gate
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  const refreshCoordinator = useCallback(async () => {
    if (!auth.currentUser) return;
    try {
      const res = await authFetch('/api/coordinator/state');
      if (res.ok) {
        const snap = (await res.json()) as CoordinatorSnapshot;
        setCoordinatorSnapshot(snap);
      }
    } catch (err) {
      console.error('Coordinator state fetch failed:', err);
    }
  }, []);

  // 2. Initialize User Wallet & Attach Real-Time Firestore Listeners
  useEffect(() => {
    if (!authReady || !user) {
      setWallet(null);
      setTickets([]);
      setTransactions([]);
      setCheckpoints([]);
      setOutboxEvents([]);
      setChatMessages([]);
      setCoordinatorSnapshot(null);
      return;
    }

    const uid = user.uid;
    void ensureUserWallet(uid, user.email ?? '', user.displayName ?? 'Workspace Operator');
    void refreshCoordinator();

    const unsubWallet = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        if (snap.exists()) {
          setWallet(snap.data() as UserProfileDoc);
        }
      },
      (err) => handleFirestoreError(err, OperationType.GET, `users/${uid}`),
    );

    const unsubTickets = onSnapshot(
      query(collection(db, 'tickets'), where('userId', '==', uid), limit(50)),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as TicketDoc)
          .sort((a, b) => getCreatedMillis(b) - getCreatedMillis(a));
        setTickets(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'tickets'),
    );

    const unsubTx = onSnapshot(
      query(collection(db, 'transactions'), where('userId', '==', uid), limit(50)),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as TransactionDoc)
          .sort((a, b) => getCreatedMillis(b) - getCreatedMillis(a));
        setTransactions(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'transactions'),
    );

    const unsubCp = onSnapshot(
      query(collection(db, 'checkpoints'), where('userId', '==', uid), limit(100)),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as CheckpointDoc)
          .sort((a, b) => getCreatedMillis(b) - getCreatedMillis(a));
        setCheckpoints(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'checkpoints'),
    );

    const unsubOutbox = onSnapshot(
      query(collection(db, 'outbox'), where('userId', '==', uid), limit(50)),
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as OutboxEventDoc)
          .sort((a, b) => getCreatedMillis(b) - getCreatedMillis(a));
        setOutboxEvents(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'outbox'),
    );

    const unsubMessages = onSnapshot(
      query(collection(db, 'chatMessages'), where('userId', '==', uid), limit(100)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as ChatMessageDoc);
        setChatMessages(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'chatMessages'),
    );

    return () => {
      unsubWallet();
      unsubTickets();
      unsubTx();
      unsubCp();
      unsubOutbox();
      unsubMessages();
    };
  }, [authReady, user, refreshCoordinator]);

  const handleSignIn = async () => {
    setAuthError(null);
    setIsSigningIn(true);
    try {
      await signInWithGoogle();
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await logOut();
  };

  const handleSendMessage = async (message: string) => {
    if (!user) return;
    setErrorBanner(null);
    setIsBusy(true);
    try {
      await appendChatMessage({
        userId: user.uid,
        threadId,
        role: 'user',
        content: message,
        ticketId: '',
        txId: '',
        checkpointNode: 'intake',
      });

      const threadHistory = chatMessages
        .filter((m) => m.threadId === threadId)
        .sort((a, b) => getCreatedMillis(a) - getCreatedMillis(b))
        .slice(-6)
        .map((m) => ({ role: m.role, content: m.content }));

      const interruptedTxIds = transactions
        .filter((t) => t.status === 'interrupted')
        .map((t) => t.txId);

      const chatRes = await authFetch('/api/chat', {
        method: 'POST',
        body: JSON.stringify({
          message,
          threadId,
          walletBalanceCents: wallet?.walletBalanceCents ?? 250000,
          crashMode,
          interruptedTxIds,
          history: threadHistory,
        }),
      });

      const chatData = (await chatRes.json()) as {
        reply?: string;
        error?: string;
        plannedActions?: PlannedActionResponse[];
        coordinatorSnapshot?: CoordinatorSnapshot;
      };

      if (!chatRes.ok) {
        throw new Error(chatData.error || 'Failed to get AI response.');
      }

      if (chatData.coordinatorSnapshot) {
        setCoordinatorSnapshot(chatData.coordinatorSnapshot);
      }

      let linkedTicketId = '';
      let linkedTxId = '';
      let linkedNode = 'completed';

      for (const action of chatData.plannedActions ?? []) {
        if (action.actionType === 'raise_ticket_and_execute' && action.ticket && action.transaction) {
          const outcome = await executeResilientTransaction({
            userId: user.uid,
            threadId,
            ticket: action.ticket,
            transaction: action.transaction,
          });
          linkedTicketId = outcome.ticketId;
          linkedTxId = outcome.txId;
          linkedNode = outcome.interrupted ? action.transaction.crashPoint : 'completed';

          await appendChatMessage({
            userId: user.uid,
            threadId,
            role: 'system',
            content: outcome.message,
            ticketId: outcome.ticketId,
            txId: outcome.txId,
            checkpointNode: linkedNode,
          });
        } else if (action.actionType === 'recover_transaction' && action.recoveryTargetTxId) {
          const outcome = await recoverInterruptedTransaction({
            userId: user.uid,
            txId: action.recoveryTargetTxId,
            resolution: action.recoveryResolution ?? 'complete',
          });
          linkedTicketId = outcome.ticketId;
          linkedTxId = outcome.txId;
          linkedNode = 'recovered';

          await appendChatMessage({
            userId: user.uid,
            threadId,
            role: 'system',
            content: outcome.message,
            ticketId: outcome.ticketId,
            txId: outcome.txId,
            checkpointNode: 'recovered',
          });
        }
      }

      await appendChatMessage({
        userId: user.uid,
        threadId,
        role: 'assistant',
        content: chatData.reply ?? 'Request processed.',
        ticketId: linkedTicketId,
        txId: linkedTxId,
        checkpointNode: linkedNode,
      });

      await refreshCoordinator();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Transaction workflow failed.';
      setErrorBanner(msg);
    } finally {
      setIsBusy(false);
    }
  };

  const handleRecoverTx = async (txId: string, resolution: 'complete' | 'compensate') => {
    if (!user) return;
    setErrorBanner(null);
    setIsBusy(true);
    try {
      const outcome = await recoverInterruptedTransaction({
        userId: user.uid,
        txId,
        resolution,
      });
      await appendChatMessage({
        userId: user.uid,
        threadId,
        role: 'system',
        content: outcome.message,
        ticketId: outcome.ticketId,
        txId: outcome.txId,
        checkpointNode: 'recovered',
      });
      await refreshCoordinator();
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Recovery failed.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleTestDuplicateRetry = async (tx: TransactionDoc): Promise<string> => {
    if (!user) return 'Sign in required.';
    setErrorBanner(null);
    setIsBusy(true);
    try {
      const outcome = await executeResilientTransaction({
        userId: user.uid,
        threadId: tx.threadId,
        ticket: {
          ticketId: `tkt_dup_${Date.now().toString(36)}`,
          title: 'Duplicate Retry Verification',
          category: 'payment',
          priority: 'medium',
          amountCents: tx.amountCents,
          summary: 'Duplicate request replay using same idempotency key',
        },
        transaction: {
          txId: `tx_dup_${Date.now().toString(36)}`,
          txType: tx.txType,
          amountCents: tx.amountCents,
          idempotencyKey: tx.idempotencyKey,
          crashPoint: 'none',
        },
      });
      await refreshCoordinator();
      return outcome.message;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Idempotency test failed.';
      setErrorBanner(msg);
      return msg;
    } finally {
      setIsBusy(false);
    }
  };

  const handleReleaseLocks = async () => {
    try {
      const res = await authFetch('/api/coordinator/release-locks', { method: 'POST' });
      if (res.ok) {
        const data = (await res.json()) as { snapshot: CoordinatorSnapshot };
        setCoordinatorSnapshot(data.snapshot);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to release locks.');
    }
  };

  const handleFlushOutbox = async () => {
    if (!user) return;
    setIsBusy(true);
    try {
      await flushPendingOutboxEvents(user.uid);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to flush outbox.');
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        userEmail={user?.email ?? null}
        onSignIn={() => void handleSignIn()}
        onSignOut={() => void handleSignOut()}
      />

      <main className="flex-1 max-w-[1360px] w-full mx-auto px-6 py-8">
        {!authReady ? (
          <div className="py-20 text-center text-sm text-slate-500">
            Initializing workspace...
          </div>
        ) : !user && activeTab !== 'python' ? (
          <AuthScreen
            onSignIn={() => void handleSignIn()}
            authError={authError}
            isSigningIn={isSigningIn}
          />
        ) : activeTab === 'workspace' ? (
          <ChatWorkspace
            wallet={wallet}
            threadId={threadId}
            messages={chatMessages}
            tickets={tickets}
            transactions={transactions}
            checkpoints={checkpoints}
            crashMode={crashMode}
            onChangeCrashMode={setCrashMode}
            onSendMessage={handleSendMessage}
            onNewThread={() => setThreadId(makeThreadId())}
            onQuickRecover={handleRecoverTx}
            isSending={isBusy}
            errorBanner={errorBanner}
          />
        ) : activeTab === 'ledger' ? (
          <LedgerAndLocksView
            tickets={tickets}
            transactions={transactions}
            outboxEvents={outboxEvents}
            coordinatorSnapshot={coordinatorSnapshot}
            onRefreshCoordinator={refreshCoordinator}
            onReleaseLocks={handleReleaseLocks}
            onFlushOutbox={handleFlushOutbox}
          />
        ) : activeTab === 'recovery' ? (
          <RecoveryLabView
            transactions={transactions}
            checkpoints={checkpoints}
            outboxEvents={outboxEvents}
            onRecover={handleRecoverTx}
            onTestDuplicateRetry={handleTestDuplicateRetry}
            isBusy={isBusy}
          />
        ) : (
          <PythonSqlViewer />
        )}
      </main>
    </div>
  );
}
