import React, { useState } from 'react';
import { CopyCheck, RotateCcw, ShieldAlert } from 'lucide-react';
import type {
  CheckpointDoc,
  OutboxEventDoc,
  TransactionDoc,
} from '../lib/transactionEngine.ts';

interface RecoveryLabViewProps {
  transactions: TransactionDoc[];
  checkpoints: CheckpointDoc[];
  outboxEvents: OutboxEventDoc[];
  onRecover: (txId: string, resolution: 'complete' | 'compensate') => Promise<void>;
  onTestDuplicateRetry: (tx: TransactionDoc) => Promise<string>;
  isBusy: boolean;
}

export const RecoveryLabView: React.FC<RecoveryLabViewProps> = ({
  transactions,
  checkpoints,
  outboxEvents,
  onRecover,
  onTestDuplicateRetry,
  isBusy,
}) => {
  const [duplicateResult, setDuplicateResult] = useState<string | null>(null);

  const interrupted = transactions.filter((t) => t.status === 'interrupted');
  const recentSettled = transactions.filter((t) => t.status !== 'interrupted').slice(0, 5);

  const handleDuplicateCheck = async (tx: TransactionDoc) => {
    const msg = await onTestDuplicateRetry(tx);
    setDuplicateResult(msg);
  };

  return (
    <div className="space-y-8">
      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-2">
        <h2 className="text-lg font-semibold text-slate-900">
          Crash Recovery & Idempotency Verification Lab
        </h2>
        <p className="text-sm text-slate-600 max-w-3xl">
          Inspect interrupted transactions halted mid-payment, replay them deterministically from their last persisted LangGraph checkpoint, or fire a duplicate request with an existing idempotency key to verify zero double-charging.
        </p>
      </div>

      {duplicateResult && (
        <div className="bg-teal-50 border border-teal-200 rounded-xl px-5 py-3.5 flex items-center gap-3 text-sm text-teal-950">
          <CopyCheck className="w-4 h-4 text-teal-700 shrink-0" />
          <span>{duplicateResult}</span>
        </div>
      )}

      {/* Interrupted Transactions Section */}
      <section className="space-y-4">
        <h3 className="text-sm font-semibold text-slate-900">
          Interrupted Transactions Awaiting Recovery ({interrupted.length})
        </h3>

        {interrupted.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2">
            <p className="text-sm font-medium text-slate-900">
              No interrupted transactions in queue
            </p>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Switch the Fault Injection mode in Workspace to Crash: After Escrow Reserve or Crash: Mid-Payment Gateway, then send a payment message to test crash recovery.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {interrupted.map((tx) => {
              const txCheckpoints = checkpoints
                .filter((cp) => cp.txId === tx.txId)
                .sort((a, b) => a.stepIndex - b.stepIndex);
              const txOutbox = outboxEvents.filter((o) => o.aggregateId === tx.txId);

              return (
                <div
                  key={tx.txId}
                  className="bg-white border border-slate-200 rounded-xl p-6 space-y-5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-slate-100">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                        <ShieldAlert className="w-4 h-4 text-red-600" />
                        <span className="font-mono">{tx.txId}</span>
                      </div>
                      <p className="text-xs text-slate-600 font-mono">
                        Ticket {tx.ticketId} · Thread {tx.threadId} · Idempotency {tx.idempotencyKey}
                      </p>
                      <p className="text-xs text-red-600">{tx.errorMessage}</p>
                    </div>

                    <div className="text-right">
                      <p className="text-lg font-semibold font-mono tabular-nums text-slate-900">
                        ${(tx.amountCents / 100).toFixed(2)} {tx.currency}
                      </p>
                      <p className="text-xs text-slate-500 font-mono">
                        Halted at {tx.currentNode} · Lock {tx.lockOwner}
                      </p>
                    </div>
                  </div>

                  {/* Persisted Checkpoint Chain */}
                  <div>
                    <p className="text-xs font-medium text-slate-700 mb-2">
                      Saved LangGraph Checkpoints ({txCheckpoints.length})
                    </p>
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                      {txCheckpoints.map((cp) => (
                        <div
                          key={cp.checkpointId}
                          className={`p-3 rounded-lg border text-xs ${
                            cp.status === 'interrupted'
                              ? 'bg-red-50 border-red-200 text-red-900'
                              : 'bg-slate-50 border-slate-200 text-slate-800'
                          }`}
                        >
                          <p className="font-mono font-medium">
                            Step {cp.stepIndex}: {cp.node}
                          </p>
                          <p className="text-[11px] opacity-80 mt-1">{cp.snapshotSummary}</p>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Outbox + Action Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-slate-100">
                    <div className="text-xs text-slate-600 font-mono">
                      Outbox:{' '}
                      {txOutbox.length > 0
                        ? `${txOutbox[0].eventType} (${txOutbox[0].status})`
                        : 'Pending creation'}
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => void handleDuplicateCheck(tx)}
                        disabled={isBusy}
                        className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                      >
                        Test Duplicate Retry
                      </button>
                      <button
                        type="button"
                        onClick={() => void onRecover(tx.txId, 'compensate')}
                        disabled={isBusy}
                        className="px-3.5 py-2 text-xs font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition-colors"
                      >
                        Compensate & Refund Escrow
                      </button>
                      <button
                        type="button"
                        onClick={() => void onRecover(tx.txId, 'complete')}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Complete From Checkpoint</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Idempotency Replay Bench on Settled Transactions */}
      {recentSettled.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200">
            <h3 className="text-sm font-semibold text-slate-900">
              Settled Transactions — Idempotency Replay Verification
            </h3>
          </div>
          <div className="divide-y divide-slate-100">
            {recentSettled.map((tx) => (
              <div
                key={tx.txId}
                className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 text-xs"
              >
                <div>
                  <p className="font-mono font-medium text-slate-900">
                    {tx.txId} · ${(tx.amountCents / 100).toFixed(2)} ({tx.status})
                  </p>
                  <p className="font-mono text-slate-500 mt-0.5">Key: {tx.idempotencyKey}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDuplicateCheck(tx)}
                  disabled={isBusy}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                >
                  Replay Same Idempotency Key
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
