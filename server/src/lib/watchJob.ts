import { once } from "events";
import { setTimeout } from "timers/promises";
import { isFinished, Job } from "./jobManager";

const MIN_INTERVAL_MS = 200;

/**
 * Yields the state of a job as it changes, until it ends. Each update carries only the log lines
 * that are new since the last one, starting at `logOffset`.
 */
export async function* watchJob(job: Job, signal: AbortSignal): AsyncGenerator<string> {
  let logOffset = 0;
  let hasChanged = false;
  const onUpdate = () => {
    hasChanged = true;
  };
  job.emitter.on("update", onUpdate);

  try {
    while (!signal.aborted) {
      hasChanged = false;
      const hasEnded = isFinished(job);
      const logs = job.logs.slice(logOffset);
      yield JSON.stringify({
        status: job.status,
        progress: job.progress,
        isCancelling: job.canceller.signal.aborted,
        logs,
        logTimes: job.logTimes.slice(logOffset),
        logOffset,
        stats: job.stats,
        dbType: job.dbType,
        type: job.type,
        selectedObjects: job.selectedObjects,
        downloadUrl: job.downloadUrl,
        downloadExpiry: job.downloadExpiry,
        fileSizeBytes: job.fileSizeBytes,
        leftOut: job.leftOut,
        error: job.error,
      });
      if (hasEnded) return;
      logOffset += logs.length;
      await setTimeout(MIN_INTERVAL_MS, undefined, { signal });
      if (!hasChanged) await once(job.emitter, "update", { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    job.emitter.off("update", onUpdate);
  }
}
