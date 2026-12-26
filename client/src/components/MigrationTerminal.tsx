import { useEffect, useRef } from "react";
import { CheckCircle2, XCircle, Loader2, Database, Layers, RotateCw, Ban, Download, HardDrive, SlidersHorizontal, TriangleAlert } from "lucide-react";
import { DatabaseBrand } from "@/components/DatabaseBrand";
import { getDatabaseBrand } from "@/lib/databaseBrands";
import { useTheme } from "@/lib/theme";
import { IJobUpdate, JobStatus } from "@/lib/watchJob";
import { cn } from "@/lib/utils";
import { motion } from "framer-motion";

export interface IMigrationTerminalProps {
  logs: string[];
  logTimes: number[];
  progress: number;
  status: JobStatus;
  isConnected?: boolean;
  isCancelling?: boolean;
  dbType?: string;
  type?: "copy" | "download";
  selectedObjects?: string[];
  downloadUrl?: string;
  downloadExpiry?: string;
  fileSizeBytes?: number;
  leftOut?: string[];
  stats?: IJobUpdate["stats"];
  onRetry?: () => void;
  onCancel?: () => void;
}

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / k ** i).toFixed(2))} ${sizes[i]}`;
};

const STATUS_CONFIG = {
  pending: { label: 'Waiting', color: 'text-[var(--landing-subtle)]', bg: 'bg-[var(--landing-card)]', border: 'border-[var(--landing-border)]' },
  running: { label: 'Running', color: 'text-[var(--landing-accent)]', bg: 'bg-[var(--landing-card-soft)]', border: 'border-[var(--landing-accent)]' },
  completed: { label: 'Completed', color: 'text-emerald-400', bg: 'bg-emerald-500/10', border: 'border-emerald-500/20' },
  failed: { label: 'Failed', color: 'text-rose-400', bg: 'bg-rose-500/10', border: 'border-rose-500/20' },
  cancelled: { label: 'Cancelled', color: 'text-amber-500', bg: 'bg-amber-500/10', border: 'border-amber-500/20' },
};

const getLogColor = (line: string): string => {
  if (line.startsWith('Error')) return 'text-rose-500';
  if (line.startsWith('Warning')) return 'text-amber-500';
  if (/successfully|^Export completed/.test(line)) return 'text-emerald-500';
  return 'text-[var(--landing-muted)]';
};

const formatLogTime = (time?: number): string =>
  time ? new Date(time).toLocaleTimeString('en-GB', { hour12: false }) : '';

const getCounts = (dbType: string | undefined, stats: NonNullable<IMigrationTerminalProps['stats']>) => {
  const { collections = 0, documents = 0, tables = 0, keys = 0, totalDocuments = 0 } = stats;
  if (dbType === 'redis') {
    return [{ label: 'Keys', value: keys }, { label: 'Total keys', value: totalDocuments }].filter(({ value }) => value > 0);
  }
  if (collections + documents + tables === 0) return [];
  return dbType === 'postgres' || dbType === 'mysql'
    ? [{ label: 'Tables', value: tables }, { label: 'Rows', value: documents }]
    : [{ label: 'Collections', value: collections }, { label: 'Documents', value: documents }];
};

export function MigrationTerminal({
  logs,
  logTimes,
  progress,
  status,
  isConnected = true,
  isCancelling = false,
  dbType,
  type = "copy",
  selectedObjects,
  downloadUrl,
  downloadExpiry,
  fileSizeBytes,
  leftOut = [],
  stats,
  onRetry,
  onCancel,
}: IMigrationTerminalProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const cfg = STATUS_CONFIG[status];
  const isActive = status === "pending" || status === "running";
  const counts = stats ? getCounts(dbType, stats) : [];
  const brand = getDatabaseBrand(dbType);
  const { theme } = useTheme();
  const isDownload = type === "download";

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [logs]);

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className="w-full max-w-2xl mx-auto space-y-8"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-4">
          {brand && dbType && (
            <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)]">
              <DatabaseBrand
                db={dbType}
                theme={theme}
                variant="icon"
                className="h-9 w-9"
              />
            </div>
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-3xl sm:text-4xl font-bold text-[var(--landing-text)]">
                {isDownload ? "Database Export" : "Migration"}
              </h1>
              {selectedObjects && selectedObjects.length > 0 && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-[var(--landing-accent)]/15 text-[var(--landing-accent)] border border-[var(--landing-accent)]/30">
                  <SlidersHorizontal className="h-3 w-3" />
                  Selective ({selectedObjects.length})
                </span>
              )}
            </div>
            <p className="mt-2 text-base text-[var(--landing-subtle)]">
              {isActive && !isConnected && 'Lost the connection to DB Mover. Trying to reconnect…'}
              {isActive && isConnected && isCancelling && 'Cancelling. This takes until the current step can be stopped safely.'}
              {status === 'pending' && isConnected && !isCancelling && (isDownload ? 'Preparing export…' : 'Starting up…')}
              {status === 'running' && isConnected && !isCancelling && (isDownload ? 'Exporting database to a compressed archive.' : 'Your data is being transferred.')}
              {status === 'cancelled' && (isDownload ? 'The export was cancelled and its archive was deleted.' : 'The copy was cancelled, so the destination is incomplete. Check the logs for what was already copied.')}
              {status === 'completed' && (isDownload ? 'Export completed! Your backup archive is ready.' : leftOut.length > 0 ? 'Your data was copied, but some things were left out. See the list below.' : 'All done. Your data has been transferred successfully.')}
              {status === 'failed' && 'Something went wrong. Check the logs below and retry.'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="flex items-center gap-2 rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] px-5 py-2.5 text-base font-medium text-[var(--landing-text)] hover:border-[var(--landing-border-strong)] transition-colors"
            >
              <RotateCw className="h-3.5 w-3.5" />
              Retry
            </button>
          )}
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              disabled={isCancelling}
              className="flex items-center gap-2 rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] px-5 py-2.5 text-base font-medium text-[var(--landing-text)] hover:border-[var(--landing-border-strong)] transition-colors disabled:opacity-50"
            >
              <Ban className="h-3.5 w-3.5" />
              {isCancelling ? 'Cancelling…' : 'Cancel'}
            </button>
          )}
          <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-4 py-1.5 text-sm font-medium", cfg.color, cfg.bg, cfg.border)}>
            {status === 'running' && <Loader2 className="h-3 w-3 animate-spin" />}
            {status === 'completed' && <CheckCircle2 className="h-3 w-3" />}
            {status === 'cancelled' && <Ban className="h-3 w-3" />}
            {status === 'failed' && <XCircle className="h-3 w-3" />}
            {cfg.label}
          </span>
        </div>
      </div>

      {/* Download Action Card if completed */}
      {isDownload && status === "completed" && downloadUrl && (
        <motion.div
          initial={{ opacity: 0, scale: 0.98 }}
          animate={{ opacity: 1, scale: 1 }}
          className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
        >
          <div className="space-y-1">
            <h3 className="text-lg font-semibold text-emerald-400 flex items-center gap-2">
              <Download className="h-5 w-5" /> Download Ready
            </h3>
            <p className="text-sm text-[var(--landing-subtle)]">
              {fileSizeBytes ? `Archive size: ${formatBytes(fileSizeBytes)} • ` : ""}
              {downloadExpiry
                ? `Direct download link valid until ${new Date(downloadExpiry).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
                : "Direct streaming download link generated."}
            </p>
          </div>
          <a
            href={downloadUrl}
            download
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white px-6 py-3 text-sm font-semibold transition-colors shadow-lg shadow-emerald-600/20"
          >
            <Download className="h-4 w-4" />
            Download .zip
          </a>
        </motion.div>
      )}

      {status === "completed" && leftOut.length > 0 && (
        <section
          aria-labelledby="left-out-title"
          className="space-y-3 rounded-2xl border border-amber-500/30 bg-amber-500/5 p-6"
        >
          <h2 id="left-out-title" className="flex items-center gap-2 text-lg font-semibold text-[var(--landing-text)]">
            <TriangleAlert className="h-5 w-5 shrink-0 text-amber-500" />
            Left out of the copy
          </h2>
          <ul tabIndex={0} aria-labelledby="left-out-title" className="max-h-60 space-y-2 overflow-y-auto text-sm text-[var(--landing-muted)]">
            {leftOut.map((item) => (
              <li key={item} className="break-words">
                {item}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Progress */}
      <div className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-6 space-y-4">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold uppercase tracking-widest text-[var(--landing-subtle)]">Progress</span>
          <span className="text-3xl font-bold text-[var(--landing-text)]">{Math.round(progress)}%</span>
        </div>
        <div className="h-1.5 w-full rounded-full bg-[var(--landing-border)] overflow-hidden">
          <motion.div
            initial={{ width: 0 }}
            animate={{ width: `${progress}%` }}
            transition={{ duration: 0.5, ease: 'easeInOut' }}
            className={cn("h-full rounded-full", status === 'failed' ? 'bg-rose-500' : status === 'cancelled' ? 'bg-amber-500' : status === 'completed' ? 'bg-emerald-500' : 'bg-[var(--landing-accent)]')}
          />
        </div>

        <div className="grid grid-cols-2 gap-3 pt-2">
          {fileSizeBytes && fileSizeBytes > 0 ? (
            <StatCard
              icon={<HardDrive className="h-4 w-4" />}
              label="Archive Size"
              value={formatBytes(fileSizeBytes)}
            />
          ) : null}
          {counts.map(({ label, value }, index) => (
            <StatCard
              key={label}
              icon={index === 0 ? <Layers className="h-4 w-4" /> : <Database className="h-4 w-4" />}
              label={label}
              value={value.toLocaleString()}
            />
          ))}
        </div>
      </div>

      {/* Log output */}
      <div className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-bg)] overflow-hidden">
        <div className="flex items-center gap-2 border-b border-[var(--landing-border)] px-4 py-3">
          <div className="flex gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-[var(--landing-border)]" />
            <span className="h-2.5 w-2.5 rounded-full bg-[var(--landing-border)]" />
            <span className="h-2.5 w-2.5 rounded-full bg-[var(--landing-border)]" />
          </div>
          <span className="text-sm text-[var(--landing-subtle)] ml-1">Log output</span>
        </div>
        <div
          ref={scrollRef}
          tabIndex={0}
          role="log"
          aria-label="Log output"
          className="h-[300px] overflow-y-auto p-5 font-mono text-sm space-y-2"
        >
          {logs.length === 0 ? (
            <div className="flex h-full items-center justify-center text-[var(--landing-subtle)]">
              Waiting for logs…
            </div>
          ) : (
            logs.map((log, i) => (
              <div key={i} className="flex gap-3">
                <span className="shrink-0 select-none text-[var(--landing-subtle)]">
                  {formatLogTime(logTimes[i])}
                </span>
                <span className={cn('min-w-0 break-words', getLogColor(log))}>
                  {log}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </motion.div>
  );
}

function StatCard({ icon, label, value }: { icon: React.ReactNode; label: string; value: string | number }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-[var(--landing-border)] bg-[var(--landing-bg)] p-3">
      <div className="text-[var(--landing-accent)]/70">{icon}</div>
      <div>
        <p className="text-xs text-[var(--landing-subtle)] uppercase tracking-wide">{label}</p>
        <p className="text-xl font-bold text-[var(--landing-text)]">{value}</p>
      </div>
    </div>
  );
}
