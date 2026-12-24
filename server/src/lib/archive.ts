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
    archive.once("error", reject);
    archive.finalize().then(resolve, reject);
  });
