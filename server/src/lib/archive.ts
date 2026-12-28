import archiver, { Archiver } from "archiver";
import { Readable, Writable } from "stream";
import { logError } from "./logError";

async function* toJsonArray(rows: AsyncIterable<unknown>): AsyncGenerator<string> {
  yield "[\n";
  let isFirst = true;
  for await (const row of rows) {
    if (!isFirst) yield ",\n";
    yield JSON.stringify(row);
    isFirst = false;
  }
  yield "\n]";
}

/** Adds a file to the archive, reading its content only when the archive reaches it. */
export const appendFile = (
  archive: Archiver,
  name: string,
  content: AsyncIterable<string>,
): void => {
  const file = Readable.from(content);
  // archiver does not listen for errors on its inputs, so one would end the whole process.
  file.on("error", (error) => archive.emit("error", error));
  archive.append(file, { name });
};

export const appendJsonRows = (
  archive: Archiver,
  name: string,
  rows: AsyncIterable<unknown>,
): void => appendFile(archive, name, toJsonArray(rows));

/** Like `archive.finalize()`, which never settles when one of the files fails part-way. */
export const finalizeArchive = (archive: Archiver): Promise<void> =>
  new Promise((resolve, reject) => {
    if (archive.destroyed) throw new Error("The export was stopped.");
    archive.once("error", reject);
    archive.finalize().then(resolve, reject);
  });

/** Writes a zip archive to `sink`. Ending `sink` with an error stops the export. */
export const writeArchive = async (
  sink: Writable,
  fill: (archive: Archiver) => Promise<void>,
): Promise<void> => {
  const archive = archiver("zip", { zlib: { level: 1 } });
  const written = new Promise<void>((resolve, reject) => {
    sink.on("finish", resolve);
    sink.on("error", reject);
  });
  // Only awaited once the archive is complete, so an earlier error would otherwise end the process.
  void written.catch(() => undefined);
  let failure: Error | undefined;
  archive.on("error", (error) => {
    failure ??= error;
    logError("Archive error", error);
    sink.destroy(error);
  });
  sink.on("error", (error) => archive.destroy(error));
  archive.pipe(sink);

  try {
    await fill(archive);
    await written;
  } catch (error) {
    // The first error is the cause. Later ones only say that the export had stopped.
    const cause = failure ?? error;
    archive.destroy(cause instanceof Error ? cause : new Error(String(cause)));
    throw cause;
  }
};
