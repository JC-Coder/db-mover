import { CheckCircle2, XCircle } from "lucide-react";

export interface IConnectionResult {
  side: "Source" | "Destination";
  isConnected: boolean;
  message: string;
  detail?: string;
}

export function ConnectionTest({ results }: { results: IConnectionResult[] }) {
  return (
    <ul role="status" className="space-y-2 empty:hidden">
      {results.map(({ side, isConnected, message, detail }) => (
        <li
          key={side}
          className="flex gap-3 rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] px-4 py-3 text-sm"
        >
          {isConnected ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
          ) : (
            <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
          )}
          <div className="min-w-0 space-y-1">
            <p className="text-[var(--landing-text)]">
              <span className="font-semibold">{side}:</span> {message}
            </p>
            {detail && <p className="break-words font-mono text-xs text-[var(--landing-muted)]">{detail}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}
