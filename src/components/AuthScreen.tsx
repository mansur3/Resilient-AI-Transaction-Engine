import React from 'react';
import { ArrowRight, Lock, RefreshCw, ShieldCheck } from 'lucide-react';

interface AuthScreenProps {
  onSignIn: () => void;
  authError: string | null;
  isSigningIn: boolean;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({
  onSignIn,
  authError,
  isSigningIn,
}) => {
  return (
    <div className="max-w-5xl mx-auto px-6 py-16">
      <div className="bg-white border border-slate-200 rounded-xl p-10 md:p-12 grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
        <div className="lg:col-span-7 space-y-5">
          <p className="text-xs font-medium text-teal-800 tracking-wide">
            Transactional AI Operations
          </p>
          <h1 className="text-3xl md:text-4xl font-semibold tracking-tight text-slate-900 text-balance">
            Fault-tolerant AI support and payment recovery in one console
          </h1>
          <p className="text-base text-slate-600 leading-relaxed max-w-xl">
            Raise billing tickets through conversational AI, execute atomic ledger transactions with distributed locking and idempotency keys, and simulate mid-payment server crashes with deterministic checkpoint recovery.
          </p>

          {authError && (
            <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
              {authError}
            </div>
          )}

          <div className="pt-2">
            <button
              type="button"
              onClick={onSignIn}
              disabled={isSigningIn}
              className="inline-flex items-center gap-2.5 px-6 py-3 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg transition-colors"
            >
              <span>{isSigningIn ? 'Signing in...' : 'Sign in with Google'}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="lg:col-span-5 space-y-6 border-t lg:border-t-0 lg:border-l border-slate-200 pt-8 lg:pt-0 lg:pl-10">
          <div className="flex items-start gap-3.5">
            <Lock className="w-5 h-5 text-teal-700 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Distributed Locking & Idempotency
              </h3>
              <p className="text-sm text-slate-600 mt-1">
                Fenced leases and idempotency keys guarantee duplicate retries never double-charge a wallet.
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3.5">
            <RefreshCw className="w-5 h-5 text-teal-700 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                LangGraph Checkpoint Recovery
              </h3>
              <p className="text-sm text-slate-600 mt-1">
                Every workflow step persists a state snapshot so interrupted payments resume or compensate cleanly.
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3.5">
            <ShieldCheck className="w-5 h-5 text-teal-700 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Transactional Outbox Pattern
              </h3>
              <p className="text-sm text-slate-600 mt-1">
                Ledger mutations and outbox events commit inside the same atomic transaction boundary.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
