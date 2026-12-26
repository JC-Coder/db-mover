import { useState, useEffect, useRef } from "react";
import { useParams, useNavigate } from "react-router-dom";
import confetti from "canvas-confetti";
import { MigrationTerminal } from "@/components/MigrationTerminal";
import { ThemeToggle } from "@/components/ThemeToggle";
import api from "@/lib/api";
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

const parseStoredMigrationConfig = (
  raw: string,
): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

export function MigrationPage() {
  const { jobId } = useParams<{ jobId: string }>();
  const navigate = useNavigate();
  const [logs, setLogs] = useState<string[]>([]);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState<
    "pending" | "running" | "completed" | "failed"
  >("pending");
  const [dbType, setDbType] = useState<string | undefined>(undefined);
  const [jobType, setJobType] = useState<"copy" | "download">("copy");
  const [selectedObjects, setSelectedObjects] = useState<string[] | undefined>(undefined);
  const [downloadUrl, setDownloadUrl] = useState<string | undefined>(undefined);
  const [downloadExpiry, setDownloadExpiry] = useState<string | undefined>(undefined);
  const [fileSizeBytes, setFileSizeBytes] = useState<number | undefined>(undefined);
  const [leftOut, setLeftOut] = useState<string[]>([]);
  const [stats, setStats] = useState({
    collections: 0,
    documents: 0,
    tables: 0,
    totalDocuments: 0,
  });

  const handleRetry = async () => {
    if (!jobId) return;

    try {
      // Get stored migration config
      const storedConfig = sessionStorage.getItem(`migration_${jobId}`);
      if (!storedConfig) {
        toast.error("Retry failed", {
          description:
            "Migration configuration not found. Please start a new migration.",
        });
        return;
      }

      const config = parseStoredMigrationConfig(storedConfig);
      if (!config) {
        sessionStorage.removeItem(`migration_${jobId}`);
        toast.error("Retry failed", {
          description:
            "Stored migration configuration is invalid. Please start a new migration.",
        });
        return;
      }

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
      try {
        // Store config for new job
        sessionStorage.setItem(`migration_${newJobId}`, JSON.stringify(config));
      } catch (error) {
        // Ignore storage access errors (e.g. when storage is blocked)
      }

      // Navigate to new migration page
      navigate(`/migration/${newJobId}`);
      toast.success(isExport ? "Export restarted" : "Migration restarted", {
        description:
          "Your operation has been restarted with the same configuration.",
      });
    } catch (err: unknown) {
      console.error(err);
      const msg =
        typeof err === "object" &&
          err !== null &&
          "response" in err &&
          typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === "string"
          ? (err as { response: { data: { error: string } } }).response.data.error
          : "Failed to restart operation.";
      toast.error("Retry failed", { description: msg });
    }
  };

  const hasTriggeredCompletion = useRef(false);

  useEffect(() => {
    if (status === "completed" && !hasTriggeredCompletion.current) {
      hasTriggeredCompletion.current = true;
      fireConfetti();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [status]);

  useEffect(() => {
    if (!jobId) return;

    const es = new EventSource(`/api/migrate/${jobId}/status`);

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        // Updates carry only new lines. A reconnect starts over from offset 0.
        if (data.logs) setLogs((lines) => [...lines.slice(0, data.logOffset), ...data.logs]);
        if (data.progress !== undefined) setProgress(data.progress);
        if (data.status) setStatus(data.status);
        if (data.dbType) setDbType(data.dbType);
        if (data.type) setJobType(data.type);
        if (Array.isArray(data.selectedObjects)) setSelectedObjects(data.selectedObjects);
        if (data.downloadUrl) setDownloadUrl(data.downloadUrl);
        if (data.downloadExpiry) setDownloadExpiry(data.downloadExpiry);
        if (data.fileSizeBytes !== undefined) setFileSizeBytes(data.fileSizeBytes);
        if (Array.isArray(data.leftOut)) setLeftOut(data.leftOut);
        if (data.stats) setStats(data.stats);

        if (data.status === "completed" || data.status === "failed") {
          es.close();
        }
      } catch (e) {
        console.error("Error parsing SSE", e);
      }
    };

    es.onerror = (err) => {
      console.error("SSE Error", err);
    };

    return () => {
      es.close();

      // Clean up session storage when navigating away
      if (jobId) {
        try {
          sessionStorage.removeItem(`migration_${jobId}`);
        } catch (storageError) {
          console.error("Error cleaning up migration storage", storageError);
        }
      }
    };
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
            {jobType === "download" ? "New export" : "New migration"}
          </button>
          <ThemeToggle />
        </div>
      </div>
      <MigrationTerminal
        logs={logs}
        progress={progress}
        status={status}
        dbType={dbType}
        type={jobType}
        selectedObjects={selectedObjects}
        downloadUrl={downloadUrl}
        downloadExpiry={downloadExpiry}
        fileSizeBytes={fileSizeBytes}
        leftOut={leftOut}
        stats={stats}
        onRetry={status === "failed" ? handleRetry : undefined}
      />
    </div>
  );
}
