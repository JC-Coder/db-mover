import { useState, useEffect, useRef } from "react";
import { useParams, useNavigate } from "react-router-dom";
import confetti from "canvas-confetti";
import { CancelJobDialog } from "@/components/CancelJobDialog";
import { MigrationTerminal } from "@/components/MigrationTerminal";
import { ThemeToggle } from "@/components/ThemeToggle";
import api from "@/lib/api";
import { getApiError } from "@/lib/apiError";
import { loadJobConfig, removeJobConfig, saveJobConfig } from "@/lib/jobConfig";
import { IJobUpdate, isJobFinished, watchJob } from "@/lib/watchJob";
import { toast } from "sonner";
import { ArrowLeft } from "lucide-react";

const fireConfetti = () => {
  // Center wide burst
  confetti({
    particleCount: 90,
    spread: 110,
    origin: { y: 0.6 },
    zIndex: 9999,
  });

  // Left side cannon
  confetti({
    particleCount: 45,
    angle: 60,
    spread: 75,
    origin: { x: 0, y: 0.7 },
    zIndex: 9999,
  });

  // Right side cannon
  confetti({
    particleCount: 45,
    angle: 120,
    spread: 75,
    origin: { x: 1, y: 0.7 },
    zIndex: 9999,
  });
};

export function MigrationPage() {
  const { jobId } = useParams<{ jobId: string }>();
  const navigate = useNavigate();
  const [job, setJob] = useState<IJobUpdate | null>(null);
  const [isMissing, setIsMissing] = useState(false);
  const [isConnected, setIsConnected] = useState(true);
  const [isConfirmingCancel, setIsConfirmingCancel] = useState(false);
  const status = job?.status ?? "pending";
  const isDownload = job?.type === "download";

  const handleRetry = async () => {
    if (!jobId) return;

    const config = loadJobConfig(jobId);
    if (!config) {
      toast.error("Retry failed", {
        description: "The connection details of this job are no longer in this tab. Please start a new one.",
      });
      return;
    }

    try {
      // Start new migration or download with same config.
      // The stored `type` is the job kind; the Firebase mode is kept as `typeMode`
      // so it does not collide with it, and must be remapped back for /download.
      const isExport = config.type === "download";
      const endpoint = isExport ? "/download" : "/migrate/start";
      const payload = isExport
        ? {
          sourceUri: config.sourceUri,
          credent: config.credent,
          type: config.typeMode,
          dbType: config.dbType,
          selectedObjects: config.selectedObjects,
        }
        : { ...config, retryOf: jobId };
      const res = await api.post(endpoint, payload);
      const newJobId = res.data.jobId;
      saveJobConfig(newJobId, config);

      // Navigate to new migration page
      navigate(`/migration/${newJobId}`);
      toast.success(isExport ? "Export restarted" : "Migration restarted", {
        description:
          "Your operation has been restarted with the same configuration.",
      });
    } catch (err: unknown) {
      console.error(err);
      toast.error("Retry failed", { description: getApiError(err, "Failed to restart operation.") });
    }
  };

  const handleCancel = async () => {
    setIsConfirmingCancel(false);
    try {
      await api.post(`/migrate/${jobId}/cancel`);
    } catch (err: unknown) {
      toast.error("Could not cancel", { description: getApiError(err, "DB Mover did not answer. Try again.") });
    }
  };

  const hasTriggeredCompletion = useRef(false);

  useEffect(() => {
    if (status === "completed" && !hasTriggeredCompletion.current) {
      hasTriggeredCompletion.current = true;
      fireConfetti();
      window.scrollTo({ top: 0, behavior: "smooth" });
      if (jobId) removeJobConfig(jobId);
    }
    if (isJobFinished(status)) setIsConfirmingCancel(false);
  }, [status, jobId]);

  useEffect(() => {
    if (!jobId) return;

    return watchJob(jobId, {
      onUpdate: (update) =>
        setJob((previous) => ({
          ...update,
          logs: [...(previous?.logs.slice(0, update.logOffset) ?? []), ...update.logs],
          logTimes: [...(previous?.logTimes.slice(0, update.logOffset) ?? []), ...update.logTimes],
        })),
      onMissing: () => setIsMissing(true),
      onConnectionChange: setIsConnected,
    });
  }, [jobId]);

  return (
    <div className="min-h-screen bg-[var(--landing-bg)] text-[var(--landing-text)] transition-colors duration-500 px-4 sm:px-6 pt-6 pb-24">
      <div className="w-full max-w-2xl mx-auto">
        <div className="mb-8 flex items-center justify-between">
          <button
            onClick={() => navigate("/select")}
            className="flex items-center gap-2 text-sm text-[var(--landing-subtle)] transition-colors hover:text-[var(--landing-text)]"
          >
            <ArrowLeft className="h-4 w-4" />
            {isDownload ? "New export" : "New migration"}
          </button>
          <ThemeToggle />
        </div>
      </div>
      {isMissing ? (
        <div className="mx-auto w-full max-w-2xl space-y-4 rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-8">
          <h1 className="text-2xl font-bold">This job is no longer available</h1>
          <p className="text-base leading-relaxed text-[var(--landing-muted)]">
            Finished jobs are kept for an hour, and a restart of the server clears all of them. If this one was
            still running when that happened, check the destination, because the copy may be incomplete.
          </p>
          <button
            type="button"
            onClick={() => navigate("/select")}
            className="rounded-xl bg-[var(--landing-accent)] px-5 py-2.5 text-base font-semibold text-[var(--landing-accent-text)] transition-colors hover:bg-[var(--landing-accent-hover)]"
          >
            Start a new job
          </button>
        </div>
      ) : (
        <MigrationTerminal
          logs={job?.logs ?? []}
          logTimes={job?.logTimes ?? []}
          progress={job?.progress ?? 0}
          status={status}
          isConnected={isConnected}
          isCancelling={job?.isCancelling}
          dbType={job?.dbType}
          type={job?.type}
          selectedObjects={job?.selectedObjects}
          downloadUrl={job?.downloadUrl}
          downloadExpiry={job?.downloadExpiry}
          fileSizeBytes={job?.fileSizeBytes}
          leftOut={job?.leftOut}
          stats={job?.stats}
          onRetry={status === "failed" || status === "cancelled" ? handleRetry : undefined}
          onCancel={job && !isJobFinished(status) ? () => setIsConfirmingCancel(true) : undefined}
        />
      )}
      {isConfirmingCancel && (
        <CancelJobDialog
          isDownload={isDownload}
          onClose={() => setIsConfirmingCancel(false)}
          onConfirm={handleCancel}
        />
      )}
    </div>
  );
}
