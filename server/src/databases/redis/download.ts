import { Archiver } from "archiver";
import Redis from "ioredis";
import { appendFile, finalizeArchive } from "../../lib/archive";
import { addLog, getCancelSignal, updateJob } from "../../lib/jobManager";
import { connectToRedis } from "./connection";
import { IDumpedKey, readKeys } from "./readKeys";
import { logError } from "../../lib/logError";

const toRecord = ({ key, value, ttl, type }: IDumpedKey) => {
  const name = key.toString();
  const isText = Buffer.from(name).equals(key);
  return {
    key: isText ? name : key.toString("base64"),
    ...(isText ? {} : { keyEncoding: "base64" }),
    value: value.toString("base64"),
    ttl,
    type,
  };
};

export const runDownload = async (
  jobId: string,
  sourceUri: string,
  archive: Archiver,
  selectedObjects?: string[],
) => {
  let source: Redis | null = null;
  let exported = 0;

  async function* toLines(redis: Redis): AsyncGenerator<string> {
    for await (const { keys, progress } of readKeys(redis, selectedObjects, getCancelSignal(jobId))) {
      if (keys.length === 0) continue;
      yield keys.map((key) => `${JSON.stringify(toRecord(key))}\n`).join("");
      exported += keys.length;
      updateJob(jobId, { progress, stats: { keys: exported } });
    }
  }

  try {
    updateJob(jobId, { status: "running", progress: 0 });
    source = await connectToRedis(sourceUri);
    addLog(jobId, "Connected to Redis instance");
    appendFile(archive, "redis_dump.jsonl", toLines(source));
    await finalizeArchive(archive);
  } catch (e) {
    logError("Redis download failed", e);
    throw e;
  } finally {
    source?.disconnect();
  }
};
