import Redis from "ioredis";
import { addLog, updateJob } from "../../lib/jobManager";
import { connectToRedis } from "./connection";
import { IDumpedKey, readKeys, toRestoreTtl } from "./readKeys";

const MAX_LOGGED_FAILURES = 10;

const restoreKeys = async (
  target: Redis,
  keys: IDumpedKey[],
): Promise<Array<{ key: string; reason: string }>> => {
  const pipeline = target.pipeline();
  for (const { key, ttl, value } of keys) pipeline.restore(key, toRestoreTtl(ttl), value, "REPLACE");
  const results = (await pipeline.exec()) ?? [];
  // Per-key errors would otherwise hide that the connection is gone.
  if (target.status !== "ready") throw new Error("The connection to the target was lost.");
  return results.flatMap(([error], index) =>
    error ? [{ key: keys[index].key.toString(), reason: error.message }] : [],
  );
};

export const runCopyMigration = async (
  jobId: string,
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[],
) => {
  let source: Redis | null = null;
  let target: Redis | null = null;

  try {
    updateJob(jobId, { status: "running", progress: 0 });
    addLog(jobId, "Connecting to source Redis...");
    source = await connectToRedis(sourceUri);
    addLog(jobId, "Connecting to target Redis...");
    target = await connectToRedis(targetUri);
    addLog(jobId, "Connected to source and target Redis instances");

    if (selectedObjects?.length) {
      addLog(jobId, `Selective migration enabled (${selectedObjects.length} key groups selected)`);
    }

    const totalDocuments = await source.dbsize();
    addLog(jobId, `Estimated total keys: ${totalDocuments}`);

    let copied = 0;
    let failed = 0;
    let firstReason = "";
    for await (const { keys, progress } of readKeys(source, selectedObjects)) {
      const failures = await restoreKeys(target, keys);
      for (const { key, reason } of failures) {
        if (failed === 0) firstReason = reason;
        if (failed < MAX_LOGGED_FAILURES) addLog(jobId, `Error restoring key ${key}: ${reason}`);
        failed += 1;
      }
      copied += keys.length - failures.length;
      updateJob(jobId, { progress, stats: { documents: copied, keys: copied, totalDocuments } });
    }

    addLog(jobId, `Copied ${copied} keys.`);
    if (failed > 0) {
      throw new Error(`${failed} keys were rejected by the target (${firstReason})`);
    }
    addLog(jobId, "Migration completed successfully!");
    updateJob(jobId, { status: "completed", progress: 100 });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("Redis migration failed:", error);
    addLog(jobId, `Error: ${errorMessage}`);
    updateJob(jobId, { status: "failed", error: errorMessage });
  } finally {
    source?.disconnect();
    target?.disconnect();
  }
};
