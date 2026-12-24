import { EventEmitter } from "events";
import { PassThrough, Readable } from "stream";

/**
 * Yields rows from a driver stream, opened on the first read, and rejects if its connection drops.
 *
 * Neither mysql2 nor pg-query-stream reliably reports a lost connection on the row stream: it can
 * stay pending forever. Reading through a stream we own lets the connection's error end it.
 */
export async function* readRows<TRow>(
  open: () => Readable,
  connection: EventEmitter,
): AsyncGenerator<TRow> {
  const output = new PassThrough({ objectMode: true });
  const fail = (error: Error) => output.destroy(error);
  // An error can arrive between two reads, when the iterator below is not listening.
  output.on("error", () => undefined);
  connection.on("error", fail);
  try {
    open().on("error", fail).pipe(output);
    yield* output as AsyncIterable<TRow>;
  } finally {
    connection.off("error", fail);
  }
}
