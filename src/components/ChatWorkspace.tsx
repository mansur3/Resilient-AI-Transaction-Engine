import React, { useState, useRef, useEffect } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CircleDot,
  Send,
  ShieldAlert,
  Sparkles,
  RotateCcw,
} from 'lucide-react';
import type {
  ChatMessageDoc,
  CheckpointDoc,
  CrashPoint,
  TicketDoc,
  TransactionDoc,
  UserProfileDoc,
} from '../lib/transactionEngine.ts';

interface ChatWorkspaceProps {
  wallet: UserProfileDoc | null;
  threadId: string;
  messages: ChatMessageDoc[];
  tickets: TicketDoc[];
  transactions: TransactionDoc[];
  checkpoints: CheckpointDoc[];
  crashMode: CrashPoint;
  onChangeCrashMode: (mode: CrashPoint) => void;
  onSendMessage: (message: string) => Promise<void>;
  onNewThread: () => void;
  onQuickRecover: (txId: string, resolution: 'complete' | 'compensate') => Promise<void>;
  isSending: boolean;
  errorBanner: string | null;
}

const CRASH_OPTIONS: Array<{ value: CrashPoint; label: string; hint: string }> = [
  { value: 'none', label: 'Normal Commit', hint: 'Executes all nodes and flushes outbox' },
  { value: 'after_lock', label: 'Crash: After Lock', hint: 'Halts with active Redis lock lease' },
  {
    value: 'after_debit_reserve',
    label: 'Crash: After Escrow Reserve',
    hint: 'Holds funds in escrow mid-transaction',
  },
  {
    value: 'mid_gateway',
    label: 'Crash: Mid-Payment Gateway',
    hint: 'Interrupts during processor authorization',
  },
  {
    value: 'before_outbox',
    label: 'Crash: Before Outbox Dispatch',
    hint: 'Leaves outbox event pending recovery',
  },
];

const GRAPH_NODES = [
  { id: 'intake', label: 'Intake' },
  { id: 'ticket_raised', label: 'Ticket Raised' },
  { id: 'lock_acquired', label: 'Lock Acquired' },
  { id: 'debit_reserved', label: 'Funds Reserved' },
  { id: 'payment_gateway', label: 'Gateway' },
  { id: 'outbox_committed', label: 'Outbox' },
  { id: 'completed', label: 'Settled' },
];

const SAMPLE_PROMPTS = [
  'Charge $120.00 to upgrade my workspace to Enterprise tier',
  'Issue a $45.00 refund for duplicate billing charge on invoice #8812',
  'Apply a $30.00 service credit for yesterday downtime',
  'Recover my interrupted transaction and complete settlement',
];

export const ChatWorkspace: React.FC<ChatWorkspaceProps> = ({
  wallet,
  threadId,
  messages,
  tickets,
  transactions,
  checkpoints,
  crashMode,
  onChangeCrashMode,
  onSendMessage,
  onNewThread,
  onQuickRecover,
  isSending,
  errorBanner,
}) => {
  const [input, setInput] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  const threadMessages = messages
    .filter((m) => m.threadId === threadId)
    .sort((a, b) => {
      const ta = (a.createdAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;
      const tb = (b.createdAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;
      return ta - tb;
    });

  const latestTx = transactions[0] ?? null;
  const interruptedTxs = transactions.filter((t) => t.status === 'interrupted');
  const latestTxCheckpoints = latestTx
    ? checkpoints
        .filter((cp) => cp.txId === latestTx.txId)
        .sort((a, b) => a.stepIndex - b.stepIndex)
    : [];

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [threadMessages.length]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isSending) return;
    setInput('');
    await onSendMessage(trimmed);
  };

  return (
    <div className="space-y-6">
      {/* Top Metrics Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Available Wallet Balance</p>
          <p className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums font-mono">
            ${((wallet?.walletBalanceCents ?? 0) / 100).toFixed(2)}
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            Lock version {wallet?.version ?? 1} · USD Ledger
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Escrow / Reserved Funds</p>
          <p
            className={`text-2xl font-semibold mt-1 tabular-nums font-mono ${
              (wallet?.reservedCents ?? 0) > 0 ? 'text-amber-600' : 'text-slate-900'
            }`}
          >
            ${((wallet?.reservedCents ?? 0) / 100).toFixed(2)}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {(wallet?.reservedCents ?? 0) > 0
              ? 'Held pending crash recovery'
              : 'No uncommitted escrow'}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Tickets Raised</p>
          <p className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums font-mono">
            {tickets.length}
          </p>
          <p className="text-xs text-slate-500 mt-1 tabular-nums">
            {tickets.filter((t) => t.status === 'resolved').length} resolved ·{' '}
            {tickets.filter((t) => t.status === 'interrupted').length} interrupted
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Interrupted Transactions</p>
          <p
            className={`text-2xl font-semibold mt-1 tabular-nums font-mono ${
              interruptedTxs.length > 0 ? 'text-red-600' : 'text-emerald-700'
            }`}
          >
            {interruptedTxs.length}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {interruptedTxs.length > 0
              ? 'Awaiting LangGraph checkpoint replay'
              : 'All transactions settled'}
          </p>
        </div>
      </div>

      {errorBanner && (
        <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 flex items-center gap-3 text-sm text-red-700">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorBanner}</span>
        </div>
      )}

      {/* Main Split: AI Chatbot + Live Checkpoint & Chaos Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* AI Chatbot Column */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl flex flex-col min-h-[580px]">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                AI Support & Transaction Agent
              </h2>
              <p className="text-xs text-slate-500 mt-0.5 font-mono">
                Thread {threadId} · Gemini Function Calling
              </p>
            </div>
            <button
              type="button"
              onClick={onNewThread}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              New Thread
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-5 space-y-4 max-h-[420px]">
            {threadMessages.length === 0 ? (
              <div className="py-6 space-y-4">
                <div className="flex items-center gap-2 text-sm font-medium text-slate-700">
                  <Sparkles className="w-4 h-4 text-teal-700" />
                  <span>Ask the AI agent to raise a ticket or execute a payment</span>
                </div>
                <p className="text-sm text-slate-500">
                  Each financial request creates a support ticket, acquires a fenced Redis lock, writes an atomic ledger + outbox commit, and persists LangGraph checkpoints.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2">
                  {SAMPLE_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => void onSendMessage(prompt)}
                      disabled={isSending}
                      className="text-left p-3 text-xs text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg transition-colors"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              threadMessages.map((msg) => (
                <div
                  key={msg.messageId}
                  className={`flex flex-col ${
                    msg.role === 'user' ? 'items-end' : 'items-start'
                  }`}
                >
                  <div
                    className={`max-w-[85%] rounded-xl px-4 py-3 text-sm leading-relaxed ${
                      msg.role === 'user'
                        ? 'bg-slate-900 text-white'
                        : msg.role === 'system'
                        ? 'bg-amber-50 text-amber-900 border border-amber-200'
                        : 'bg-slate-100 text-slate-900'
                    }`}
                  >
                    <p className="whitespace-pre-wrap">{msg.content}</p>
                    {(msg.ticketId || msg.txId) && (
                      <p
                        className={`text-xs mt-2 font-mono ${
                          msg.role === 'user' ? 'text-slate-300' : 'text-slate-500'
                        }`}
                      >
                        {[
                          msg.ticketId ? `Ticket ${msg.ticketId}` : '',
                          msg.txId ? `Tx ${msg.txId}` : '',
                          msg.checkpointNode ? `Node ${msg.checkpointNode}` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    )}
                  </div>
                </div>
              ))
            )}
            <div ref={endRef} />
          </div>

          <form onSubmit={handleSubmit} className="p-4 border-t border-slate-200 flex gap-3">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask to pay an invoice, issue a refund, or recover a crashed transaction..."
              disabled={isSending}
              className="flex-1 px-3.5 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700 focus:bg-white"
            />
            <button
              type="submit"
              disabled={isSending || !input.trim()}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Send className="w-4 h-4" />
              <span>{isSending ? 'Executing...' : 'Send'}</span>
            </button>
          </form>
        </div>

        {/* Right Column: Crash Injection & Live LangGraph Checkpoint Pipeline */}
        <div className="lg:col-span-5 flex flex-col gap-6">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                Mid-Transaction Fault Injection
              </h3>
              <span className="text-xs font-mono text-slate-500">Chaos Control</span>
            </div>
            <p className="text-xs text-slate-600">
              Select where the server should simulate an unexpected crash during the next payment transaction.
            </p>
            <div className="space-y-1.5">
              {CRASH_OPTIONS.map((opt) => {
                const selected = crashMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onChangeCrashMode(opt.value)}
                    className={`w-full text-left px-3 py-2 rounded-lg border text-xs transition-colors flex items-center justify-between gap-3 ${
                      selected
                        ? opt.value === 'none'
                          ? 'bg-teal-50 border-teal-700 text-teal-950 font-medium'
                          : 'bg-red-50 border-red-400 text-red-900 font-medium'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span className="truncate">{opt.label}</span>
                    <span className="text-[11px] text-slate-500 truncate">{opt.hint}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-5 flex-1 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                LangGraph Checkpoint Pipeline
              </h3>
              {latestTx && (
                <span className="text-xs font-mono text-slate-500">{latestTx.txId}</span>
              )}
            </div>

            {!latestTx ? (
              <p className="text-xs text-slate-500 py-4">
                No transaction executed yet. Send a payment or refund message in the chatbot to trace each persisted LangGraph checkpoint node.
              </p>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs text-slate-600 pb-2 border-b border-slate-100">
                  <span>
                    Status:{' '}
                    <strong
                      className={
                        latestTx.status === 'interrupted'
                          ? 'text-red-600'
                          : latestTx.status === 'completed'
                          ? 'text-emerald-700'
                          : 'text-amber-700'
                      }
                    >
                      {latestTx.status}
                    </strong>
                  </span>
                  <span className="font-mono tabular-nums">
                    ${(latestTx.amountCents / 100).toFixed(2)} · Fence #{latestTx.lockVersion}
                  </span>
                </div>

                <div className="space-y-2">
                  {GRAPH_NODES.map((node) => {
                    const matchedCp = latestTxCheckpoints.find((cp) => cp.node === node.id);
                    const recoveredCp = latestTxCheckpoints.find((cp) => cp.node === 'recovered');
                    const isCrashNode =
                      matchedCp?.status === 'interrupted' && latestTx.status === 'interrupted';
                    const isCompleted =
                      Boolean(matchedCp && matchedCp.status !== 'interrupted') ||
                      Boolean(recoveredCp && latestTx.status === 'completed');

                    return (
                      <div
                        key={node.id}
                        className="flex items-center justify-between text-xs py-1"
                      >
                        <div className="flex items-center gap-2.5">
                          {isCrashNode ? (
                            <ShieldAlert className="w-4 h-4 text-red-600 shrink-0" />
                          ) : isCompleted ? (
                            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                          ) : (
                            <CircleDot className="w-4 h-4 text-slate-300 shrink-0" />
                          )}
                          <span
                            className={
                              isCrashNode
                                ? 'font-semibold text-red-700'
                                : isCompleted
                                ? 'text-slate-900 font-medium'
                                : 'text-slate-400'
                            }
                          >
                            {node.label}
                          </span>
                        </div>
                        <span className="font-mono text-[11px] text-slate-500">
                          {isCrashNode
                            ? 'Interrupted'
                            : matchedCp
                            ? `Step ${matchedCp.stepIndex}`
                            : recoveredCp
                            ? 'Recovered'
                            : 'Pending'}
                        </span>
                      </div>
                    );
                  })}
                </div>

                {latestTx.status === 'interrupted' && (
                  <div className="pt-3 border-t border-slate-100 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void onQuickRecover(latestTx.txId, 'complete')}
                      disabled={isSending}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Resume & Complete</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void onQuickRecover(latestTx.txId, 'compensate')}
                      disabled={isSending}
                      className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                    >
                      Compensate
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
