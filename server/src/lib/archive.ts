import { Archiver } from "archiver";
import { Readable } from "stream";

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

/** Adds rows to the archive as a JSON file, reading them only when the archive reaches it. */
export const appendJsonRows = (
  archive: Archiver,
  name: string,
  rows: AsyncIterable<unknown>,
): void => {
  const file = Readable.from(toJsonArray(rows));
  // archiver does not listen for errors on its inputs, so one would end the whole process.
  file.on("error", (error) => archive.emit("error", error));
  archive.append(file, { name });
};

/** Like `archive.finalize()`, which never settles when one of the files fails part-way. */
export const finalizeArchive = (archive: Archiver): Promise<void> =>
  new Promise((resolve, reject) => {
    archive.once("error", reject);
    archive.finalize().then(resolve, reject);
  });
