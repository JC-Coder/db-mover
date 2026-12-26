import { Client } from "pg";
import { from as copyFrom, to as copyTo } from "pg-copy-streams";
import { Transform } from "stream";
import { pipeline } from "stream/promises";

const FLUSH_BYTES = 64 * 1024;
const PROGRESS_INTERVAL_MS = 250;
const NEWLINE = 0x0a;

const countRows = (chunk: Buffer): number => {
  let rows = 0;
  // COPY text format escapes newlines inside values, so each raw one ends a row.
  for (let i = chunk.indexOf(NEWLINE); i !== -1; i = chunk.indexOf(NEWLINE, i + 1)) rows++;
  return rows;
};

/** Counts rows passing through and merges the per-row chunks COPY emits into larger writes. */
const createRowCounter = (onProgress: (rows: number) => void): Transform => {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let rows = 0;
  let reportedAt = Date.now();

  const takePending = (): Buffer => {
    const merged = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    return merged;
  };

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      pending.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes < FLUSH_BYTES) return callback();

      const merged = takePending();
      rows += countRows(merged);
      if (Date.now() - reportedAt >= PROGRESS_INTERVAL_MS) {
        reportedAt = Date.now();
        onProgress(rows);
      }
      callback(null, merged);
    },
    flush(callback) {
      callback(null, pendingBytes > 0 ? takePending() : undefined);
    },
  });
};

/**
 * Streams one table with COPY. Values stay in PostgreSQL's own text format end to end, so nothing
 * is rounded or reinterpreted by JavaScript types, and the source is read in a single pass.
 *
 * If this rejects, the source client may be stuck mid-COPY and must be replaced.
 */
export const copyTableRows = async (
  sourceClient: Client,
  targetClient: Client,
  tableRef: string,
  columnList: string,
  ownRowsOnly: boolean,
  onProgress: (rows: number) => void,
  signal?: AbortSignal
): Promise<number> => {
  const reader = sourceClient.query(
    copyTo(`COPY (SELECT ${columnList} FROM ${ownRowsOnly ? "ONLY " : ""}${tableRef}) TO STDOUT`)
  );
  const writer = targetClient.query(
    copyFrom(`COPY ${tableRef} (${columnList}) FROM STDIN`)
  );
  await pipeline(reader, createRowCounter(onProgress), writer, { signal });
  return writer.rowCount;
};
