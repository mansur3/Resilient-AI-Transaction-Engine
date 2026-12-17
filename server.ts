import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import { redisCoordinator } from './src/server/redisCoordinator.ts';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

export interface PlannedWorkflowAction {
  actionType: 'raise_ticket_and_execute' | 'recover_transaction' | 'check_status';
  ticket?: {
    ticketId: string;
    title: string;
    category: 'refund' | 'payment' | 'subscription' | 'dispute' | 'adjustment';
    priority: 'low' | 'medium' | 'high' | 'critical';
    amountCents: number;
    summary: string;
  };
  transaction?: {
    txId: string;
    txType: 'debit' | 'refund' | 'credit';
    amountCents: number;
    idempotencyKey: string;
    crashPoint: 'none' | 'after_lock' | 'after_debit_reserve' | 'mid_gateway' | 'before_outbox';
  };
  recoveryTargetTxId?: string;
  recoveryResolution?: 'complete' | 'compensate';
}

const chatTools = [
  {
    type: 'function' as const,
    name: 'raise_ticket_and_execute_tx',
    description:
      'Raises a support/billing ticket from the user query and prepares an atomic, idempotent financial transaction with LangGraph checkpointing. Use this whenever the user asks to process a payment, issue a refund, apply a credit, resolve a billing dispute, or upgrade/pay for a subscription.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Concise ticket title (under 100 chars), e.g., "Refund duplicate invoice #4821".',
        },
        category: {
          type: 'string',
          enum: ['refund', 'payment', 'subscription', 'dispute', 'adjustment'],
          description: 'Ticket category matching the user request.',
        },
        priority: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'critical'],
          description: 'Priority level for the support ticket.',
        },
        txType: {
          type: 'string',
          enum: ['debit', 'refund', 'credit'],
          description: 'debit charges the wallet, refund or credit adds funds back to the wallet.',
        },
        amountDollars: {
          type: 'number',
          description: 'Transaction amount in USD dollars (positive number, e.g. 49.99).',
        },
        summary: {
          type: 'string',
          description: 'Short explanation of the ticket and transaction action.',
        },
        idempotencyKey: {
          type: 'string',
          description: 'Optional caller-supplied idempotency key; leave empty to generate a deterministic key.',
        },
      },
      required: ['title', 'category', 'priority', 'txType', 'amountDollars', 'summary'],
    },
  },
  {
    type: 'function' as const,
    name: 'recover_interrupted_transaction',
    description:
      'Recovers an interrupted transaction from its last saved LangGraph checkpoint using the transactional outbox and Redis lock fencing.',
    parameters: {
      type: 'object',
      properties: {
        txId: {
          type: 'string',
          description: 'The interrupted transaction ID to recover, e.g. "tx_abc123".',
        },
        resolution: {
          type: 'string',
          enum: ['complete', 'compensate'],
          description: 'complete finishes the interrupted payment; compensate rolls back reserved funds.',
        },
      },
      required: ['txId', 'resolution'],
    },
  },
];

// Health Check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'ledgergraph-coordinator' });
});

// Redis Coordinator Snapshot
app.get('/api/coordinator/state', requireAuth, (req: AuthRequest, res) => {
  const uid = req.user!.uid;
  res.json(redisCoordinator.getSnapshotForUser(uid));
});

// Acquire Redis Distributed Lock + Check Idempotency
app.post('/api/coordinator/lock', requireAuth, (req: AuthRequest, res) => {
  const uid = req.user!.uid;
  const { resourceKey, txId, idempotencyKey, ttlMs } = req.body as {
    resourceKey?: string;
    txId?: string;
    idempotencyKey?: string;
    ttlMs?: number;
  };

  if (!resourceKey || !txId || !idempotencyKey) {
    res.status(400).json({ error: 'resourceKey, txId, and idempotencyKey are required.' });
    return;
  }

  const existingIdem = redisCoordinator.getIdempotency(uid, idempotencyKey);
  if (existingIdem) {
    res.json({
      idempotentHit: true,
      existingRecord: existingIdem,
      acquired: false,
    });
    return;
  }

  const safeTtl = Math.min(Math.max(Number(ttlMs) || 30000, 3000), 120000);
  const lockRes = redisCoordinator.acquireLock(resourceKey, uid, txId, safeTtl);
  if (!lockRes.acquired) {
    res.status(409).json({
      idempotentHit: false,
      acquired: false,
      error: lockRes.reason ?? 'Resource is currently locked.',
      lock: lockRes.lock,
    });
    return;
  }

  res.json({
    idempotentHit: false,
    acquired: true,
    lock: lockRes.lock,
  });
});

// Record Idempotency State & Release Lock
app.post('/api/coordinator/commit', requireAuth, (req: AuthRequest, res) => {
  const uid = req.user!.uid;
  const {
    resourceKey,
    owner,
    idempotencyKey,
    txId,
    ticketId,
    status,
    amountCents,
    txType,
    responseSummary,
    keepLockOnCrash,
  } = req.body as {
    resourceKey?: string;
    owner?: string;
    idempotencyKey?: string;
    txId?: string;
    ticketId?: string;
    status?: 'in_progress' | 'interrupted' | 'completed' | 'compensated';
    amountCents?: number;
    txType?: 'debit' | 'refund' | 'credit';
    responseSummary?: string;
    keepLockOnCrash?: boolean;
  };

  if (!resourceKey || !idempotencyKey || !txId || !ticketId || !status) {
    res.status(400).json({ error: 'Missing required coordinator commit fields.' });
    return;
  }

  const record = redisCoordinator.setIdempotency({
    key: idempotencyKey,
    userId: uid,
    txId,
    ticketId,
    status,
    amountCents: Number(amountCents) || 0,
    txType: txType ?? 'debit',
    responseSummary: responseSummary ?? status,
  });

  if (!keepLockOnCrash) {
    redisCoordinator.releaseLock(resourceKey, uid, owner);
  }

  res.json({
    committed: true,
    idempotencyRecord: record,
    snapshot: redisCoordinator.getSnapshotForUser(uid),
  });
});

// Force release stale locks during recovery
app.post('/api/coordinator/release-locks', requireAuth, (req: AuthRequest, res) => {
  const uid = req.user!.uid;
  const released = redisCoordinator.forceReleaseUserLocks(uid);
  res.json({ released, snapshot: redisCoordinator.getSnapshotForUser(uid) });
});

// AI Chatbot Endpoint (Gemini 4 Hydrogen + Function Calling)
app.post('/api/chat', requireAuth, async (req: AuthRequest, res) => {
  try {
    const uid = req.user!.uid;
    const {
      message,
      threadId,
      walletBalanceCents,
      crashMode,
      interruptedTxIds,
      history,
    } = req.body as {
      message?: string;
      threadId?: string;
      walletBalanceCents?: number;
      crashMode?: 'none' | 'after_lock' | 'after_debit_reserve' | 'mid_gateway' | 'before_outbox';
      interruptedTxIds?: string[];
      history?: Array<{ role: string; content: string }>;
    };

    if (!message || typeof message !== 'string' || !message.trim()) {
      res.status(400).json({ error: 'Message is required.' });
      return;
    }

    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({
        error: 'GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.',
      });
      return;
    }

    const activeThreadId = threadId && /^[a-zA-Z0-9_-]+$/.test(threadId) ? threadId : `thr_${crypto.randomBytes(4).toString('hex')}`;
    const safeCrashMode = crashMode ?? 'none';

    const historyText = (history ?? [])
      .slice(-6)
      .map((h) => `${h.role.toUpperCase()}: ${h.content}`)
      .join('\n');

    const systemInstruction = `You are LedgerGraph AI Support & Payment Coordinator.
You help users resolve billing queries, raise structured support tickets, execute atomic idempotent transactions, and recover interrupted payments from LangGraph checkpoints.
Current user wallet balance: $${((walletBalanceCents ?? 250000) / 100).toFixed(2)} USD.
Active LangGraph thread: ${activeThreadId}.
Current crash simulation mode: ${safeCrashMode}.
Interrupted transactions awaiting recovery: ${(interruptedTxIds ?? []).length > 0 ? interruptedTxIds!.join(', ') : 'None'}.
Rules:
- If the user asks to pay, charge, purchase, upgrade, refund, credit, or dispute an amount, ALWAYS call raise_ticket_and_execute_tx.
- If the user asks to recover, resume, retry, or roll back an interrupted transaction, ALWAYS call recover_interrupted_transaction.
- Keep responses concise, factual, and operational.`;

    const promptInput = historyText
      ? `Recent conversation:\n${historyText}\n\nLatest user message:\n${message.trim()}`
      : message.trim();

    const interaction1 = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      input: promptInput,
      system_instruction: systemInstruction,
      tools: chatTools,
      store: false,
    });

    const functionCalls = (interaction1.steps ?? []).filter(
      (step): step is Extract<typeof step, { type: 'function_call' }> => step.type === 'function_call',
    );

    const plannedActions: PlannedWorkflowAction[] = [];

    if (functionCalls.length > 0) {
      const resultSteps = await Promise.all(
        functionCalls.map(async (call) => {
          const args = (call.arguments ?? {}) as Record<string, unknown>;
          if (call.name === 'raise_ticket_and_execute_tx') {
            const ticketId = `tkt_${crypto.randomBytes(4).toString('hex')}`;
            const txId = `tx_${crypto.randomBytes(4).toString('hex')}`;
            const rawAmount = Number(args.amountDollars) || 25;
            const amountCents = Math.max(100, Math.min(10000000, Math.round(rawAmount * 100)));
            const rawKey = typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim().length >= 8
              ? args.idempotencyKey.trim().replace(/[^a-zA-Z0-9_-]/g, '_')
              : `idem_${activeThreadId}_${crypto.randomBytes(4).toString('hex')}`;

            const txType = (['debit', 'refund', 'credit'].includes(String(args.txType))
              ? String(args.txType)
              : 'debit') as 'debit' | 'refund' | 'credit';

            const category = (['refund', 'payment', 'subscription', 'dispute', 'adjustment'].includes(String(args.category))
              ? String(args.category)
              : 'payment') as 'refund' | 'payment' | 'subscription' | 'dispute' | 'adjustment';

            const priority = (['low', 'medium', 'high', 'critical'].includes(String(args.priority))
              ? String(args.priority)
              : 'medium') as 'low' | 'medium' | 'high' | 'critical';

            const action: PlannedWorkflowAction = {
              actionType: 'raise_ticket_and_execute',
              ticket: {
                ticketId,
                title: String(args.title || 'Support Transaction').slice(0, 140),
                category,
                priority,
                amountCents,
                summary: String(args.summary || 'Automated transaction initiated from AI query').slice(0, 900),
              },
              transaction: {
                txId,
                txType,
                amountCents,
                idempotencyKey: rawKey.slice(0, 120),
                crashPoint: safeCrashMode,
              },
            };
            plannedActions.push(action);

            return {
              type: 'function_result' as const,
              call_id: call.id,
              name: call.name,
              result: JSON.stringify({
                scheduled: true,
                ticketId,
                txId,
                idempotencyKey: rawKey,
                amountCents,
                crashMode: safeCrashMode,
              }),
            };
          }

          if (call.name === 'recover_interrupted_transaction') {
            const targetTxId = String(args.txId || (interruptedTxIds?.[0] ?? ''));
            const resolution = args.resolution === 'compensate' ? 'compensate' : 'complete';
            plannedActions.push({
              actionType: 'recover_transaction',
              recoveryTargetTxId: targetTxId,
              recoveryResolution: resolution,
            });
            return {
              type: 'function_result' as const,
              call_id: call.id,
              name: call.name,
              result: JSON.stringify({
                scheduled: true,
                targetTxId,
                resolution,
              }),
            };
          }

          return {
            type: 'function_result' as const,
            call_id: call.id,
            name: call.name,
            result: JSON.stringify({ error: `Unknown tool: ${call.name}` }),
          };
        }),
      );

      const interaction2 = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: [
          { type: 'user_input', content: [{ type: 'text', text: promptInput }] },
          ...(interaction1.steps ?? []),
          ...resultSteps,
        ],
        system_instruction: systemInstruction,
        tools: chatTools,
        store: false,
      });

      res.json({
        reply: interaction2.output_text ?? 'Ticket raised and transaction workflow queued.',
        threadId: activeThreadId,
        plannedActions,
        coordinatorSnapshot: redisCoordinator.getSnapshotForUser(uid),
      });
      return;
    }

    res.json({
      reply: interaction1.output_text ?? 'How can I assist with your billing ticket or transaction?',
      threadId: activeThreadId,
      plannedActions,
      coordinatorSnapshot: redisCoordinator.getSnapshotForUser(uid),
    });
  } catch (error: unknown) {
    console.error('Gemini chat endpoint error:', error);
    const msg = error instanceof Error ? error.message : 'Failed to process AI request.';
    res.status(500).json({ error: msg });
  }
});

// Serve Python LangGraph & PostgreSQL Reference Module Files
app.get('/api/python-module', (_req, res) => {
  const baseDir = path.resolve(process.cwd(), 'python_engine');
  const filesToRead = [
    { name: 'langgraph_tx_agent.py', rel: 'langgraph_tx_agent.py', language: 'python' },
    { name: 'postgres_outbox.py', rel: 'postgres_outbox.py', language: 'python' },
    { name: 'schema.sql', rel: 'schema.sql', language: 'sql' },
    { name: 'requirements.txt', rel: 'requirements.txt', language: 'text' },
  ];

  const files = filesToRead.map((item) => {
    const fullPath = path.resolve(baseDir, item.rel);
    if (!fullPath.startsWith(baseDir + path.sep) || !fs.existsSync(fullPath)) {
      return { name: item.name, language: item.language, content: '# File not found' };
    }
    return {
      name: item.name,
      language: item.language,
      content: fs.readFileSync(fullPath, 'utf-8'),
    };
  });

  res.json({ files });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`LedgerGraph server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
