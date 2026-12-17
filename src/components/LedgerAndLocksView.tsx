import React, { useState } from 'react';
import { RefreshCw, Unlock } from 'lucide-react';
import type {
  OutboxEventDoc,
  TicketDoc,
  TransactionDoc,
} from '../lib/transactionEngine.ts';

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

interface LedgerAndLocksViewProps {
  tickets: TicketDoc[];
  transactions: TransactionDoc[];
  outboxEvents: OutboxEventDoc[];
  coordinatorSnapshot: CoordinatorSnapshot | null;
  onRefreshCoordinator: () => Promise<void>;
  onReleaseLocks: () => Promise<void>;
  onFlushOutbox: () => Promise<void>;
}

export const LedgerAndLocksView: React.FC<LedgerAndLocksViewProps> = ({
  tickets,
  transactions,
  outboxEvents,
  coordinatorSnapshot,
  onRefreshCoordinator,
  onReleaseLocks,
  onFlushOutbox,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'interrupted' | 'completed' | 'compensated'>('all');

  const filteredTx = transactions.filter((tx) => {
    const matchesStatus = statusFilter === 'all' || tx.status === statusFilter;
    const term = searchTerm.trim().toLowerCase();
    const matchesSearch =
      !term ||
      tx.txId.toLowerCase().includes(term) ||
      tx.idempotencyKey.toLowerCase().includes(term) ||
      tx.ticketId.toLowerCase().includes(term);
    return matchesStatus && matchesSearch;
  });

  const pendingOutboxCount = outboxEvents.filter((e) => e.status === 'pending').length;

  return (
    <div className="space-y-8">
      {/* Transactions & Idempotency Table */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Idempotent Transactions Ledger
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Atomic transactions with fencing lock versions and idempotency keys
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Filter by txId or idempotency key..."
              className="px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(['all', 'interrupted', 'completed', 'compensated'] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => setStatusFilter(status)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    statusFilter === status
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {status === 'all' ? 'All' : status.charAt(0).toUpperCase() + status.slice(1)}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 bg-slate-50">
                <th className="py-3 px-4">Transaction ID</th>
                <th className="py-3 px-4">Ticket</th>
                <th className="py-3 px-4">Idempotency Key</th>
                <th className="py-3 px-4">Type</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 px-4">Node</th>
                <th className="py-3 px-4">Fence</th>
                <th className="py-3 px-4">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredTx.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500">
                    No matching transactions recorded yet.
                  </td>
                </tr>
              ) : (
                filteredTx.map((tx) => (
                  <tr key={tx.txId} className="hover:bg-slate-50">
                    <td className="py-3 px-4 font-mono text-slate-900">{tx.txId}</td>
                    <td className="py-3 px-4 font-mono text-slate-600">{tx.ticketId}</td>
                    <td className="py-3 px-4 font-mono text-slate-600 max-w-[180px] truncate">
                      {tx.idempotencyKey}
                    </td>
                    <td className="py-3 px-4 text-slate-700 capitalize">{tx.txType}</td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900">
                      ${(tx.amountCents / 100).toFixed(2)}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-600">{tx.currentNode}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-600">
                      #{tx.lockVersion}
                    </td>
                    <td className="py-3 px-4 font-medium">
                      <span
                        className={
                          tx.status === 'completed'
                            ? 'text-emerald-700'
                            : tx.status === 'interrupted'
                            ? 'text-red-600'
                            : tx.status === 'compensated'
                            ? 'text-amber-700'
                            : 'text-slate-700'
                        }
                      >
                        {tx.status}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Distributed Redis Locks & Transactional Outbox Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Redis Distributed Locks & Idempotency Store
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Active SET NX PX leases and deduplicated keys
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void onRefreshCoordinator()}
                className="p-1.5 text-slate-600 hover:text-slate-900 bg-slate-100 rounded-lg"
                title="Refresh Coordinator State"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => void onReleaseLocks()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
              >
                <Unlock className="w-3.5 h-3.5" />
                <span>Release Stale Locks</span>
              </button>
            </div>
          </div>

          <div className="p-5 space-y-4">
            <div>
              <p className="text-xs font-medium text-slate-700 mb-2">
                Active Locks ({coordinatorSnapshot?.locks.length ?? 0})
              </p>
              {!coordinatorSnapshot || coordinatorSnapshot.locks.length === 0 ? (
                <p className="text-xs text-slate-500">No active wallet locks held.</p>
              ) : (
                <div className="space-y-2">
                  {coordinatorSnapshot.locks.map((lock) => {
                    const ttlSec = Math.max(
                      0,
                      Math.round((lock.expiresAt - coordinatorSnapshot.serverTime) / 1000),
                    );
                    return (
                      <div
                        key={lock.key}
                        className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs flex items-center justify-between gap-3"
                      >
                        <div>
                          <p className="font-mono font-medium text-amber-950">{lock.owner}</p>
                          <p className="font-mono text-amber-800 mt-0.5">
                            Tx {lock.txId} · Fence #{lock.fencingToken}
                          </p>
                        </div>
                        <span className="font-mono tabular-nums text-amber-900">
                          TTL {ttlSec}s
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-slate-100">
              <p className="text-xs font-medium text-slate-700 mb-2">
                Cached Idempotency Keys ({coordinatorSnapshot?.idempotencyKeys.length ?? 0})
              </p>
              {!coordinatorSnapshot || coordinatorSnapshot.idempotencyKeys.length === 0 ? (
                <p className="text-xs text-slate-500">No keys cached in current coordinator session.</p>
              ) : (
                <div className="space-y-1.5 max-h-48 overflow-y-auto">
                  {coordinatorSnapshot.idempotencyKeys.map((item) => (
                    <div
                      key={item.key}
                      className="flex items-center justify-between text-xs py-1.5 border-b border-slate-100 last:border-0"
                    >
                      <span className="font-mono text-slate-800 truncate max-w-[200px]">
                        {item.key}
                      </span>
                      <span className="text-slate-500 font-mono">
                        {item.txId} · {item.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Transactional Outbox Events
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Events committed inside the atomic ledger transaction ({pendingOutboxCount} pending)
              </p>
            </div>
            <button
              type="button"
              onClick={() => void onFlushOutbox()}
              disabled={pendingOutboxCount === 0}
              className="px-3 py-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Flush Pending Outbox
            </button>
          </div>

          <div className="divide-y divide-slate-100 max-h-[340px] overflow-y-auto">
            {outboxEvents.length === 0 ? (
              <p className="p-5 text-xs text-slate-500">No outbox events written yet.</p>
            ) : (
              outboxEvents.map((evt) => (
                <div key={evt.eventId} className="px-5 py-3 text-xs space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-medium text-slate-900">{evt.eventType}</span>
                    <span
                      className={`font-medium ${
                        evt.status === 'dispatched' ? 'text-emerald-700' : 'text-amber-600'
                      }`}
                    >
                      {evt.status} · attempts: {evt.attempts}
                    </span>
                  </div>
                  <p className="text-slate-600">{evt.payloadSummary}</p>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Tickets Raised Table */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Support & Billing Tickets</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 bg-slate-50">
                <th className="py-3 px-4">Ticket ID</th>
                <th className="py-3 px-4">Title</th>
                <th className="py-3 px-4">Category</th>
                <th className="py-3 px-4">Priority</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 px-4">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {tickets.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    No tickets raised yet.
                  </td>
                </tr>
              ) : (
                tickets.map((tkt) => (
                  <tr key={tkt.ticketId} className="hover:bg-slate-50">
                    <td className="py-3 px-4 font-mono text-slate-800">{tkt.ticketId}</td>
                    <td className="py-3 px-4 text-slate-900 font-medium">{tkt.title}</td>
                    <td className="py-3 px-4 text-slate-600 capitalize">{tkt.category}</td>
                    <td className="py-3 px-4 text-slate-600 capitalize">{tkt.priority}</td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900">
                      ${(tkt.amountCents / 100).toFixed(2)}
                    </td>
                    <td className="py-3 px-4 font-medium">
                      <span
                        className={
                          tkt.status === 'resolved'
                            ? 'text-emerald-700'
                            : tkt.status === 'interrupted'
                            ? 'text-red-600'
                            : 'text-slate-700'
                        }
                      >
                        {tkt.status}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
