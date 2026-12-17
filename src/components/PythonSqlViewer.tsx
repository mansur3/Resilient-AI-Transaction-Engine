import React, { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface ModuleFile {
  name: string;
  language: string;
  content: string;
}

export const PythonSqlViewer: React.FC = () => {
  const [files, setFiles] = useState<ModuleFile[]>([]);
  const [selectedName, setSelectedName] = useState<string>('langgraph_tx_agent.py');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/python-module')
      .then(async (res) => {
        if (!res.ok) throw new Error('Failed to load Python & PostgreSQL module files.');
        return res.json() as Promise<{ files: ModuleFile[] }>;
      })
      .then((data) => {
        if (!active) return;
        setFiles(data.files);
        if (data.files.length > 0) {
          setSelectedName(data.files[0].name);
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load source files.');
      });
    return () => {
      active = false;
    };
  }, []);

  const currentFile = files.find((f) => f.name === selectedName) ?? files[0] ?? null;

  const handleCopy = async () => {
    if (!currentFile) return;
    await navigator.clipboard.writeText(currentFile.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-2">
        <h2 className="text-lg font-semibold text-slate-900">
          Python LangGraph + PostgreSQL + Redis Reference Module
        </h2>
        <p className="text-sm text-slate-600 max-w-3xl">
          Production Python worker implementation under <span className="font-mono text-slate-800">python_engine/</span> using <span className="font-mono text-slate-800">langgraph.checkpoint.postgres.PostgresSaver</span>, PostgreSQL <span className="font-mono text-slate-800">FOR UPDATE SKIP LOCKED</span> row locking, Redis <span className="font-mono text-slate-800">SET NX PX</span> leases, and the Transactional Outbox pattern.
        </p>
      </div>

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {files.map((file) => (
              <button
                key={file.name}
                type="button"
                onClick={() => setSelectedName(file.name)}
                className={`px-3 py-1.5 text-xs font-mono rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                  currentFile?.name === file.name
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-700 hover:bg-slate-200'
                }`}
              >
                {file.name}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void handleCopy()}
            disabled={!currentFile}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg transition-colors"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied' : 'Copy Source'}</span>
          </button>
        </div>

        <pre className="p-5 text-xs font-mono text-slate-800 bg-white overflow-x-auto leading-relaxed max-h-[600px]">
          <code>{currentFile?.content ?? 'Loading Python module...'}</code>
        </pre>
      </div>
    </div>
  );
};
