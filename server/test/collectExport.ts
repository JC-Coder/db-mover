import { Archiver } from "archiver";
import { EventEmitter } from "events";
import { Readable } from "stream";

/** Reads an export into memory by file name, standing in for the zip archive. */
export const collectExport = async (
  run: (archive: Archiver) => Promise<void>,
): Promise<Record<string, unknown>> => {
  const entries: Array<{ name: string; stream: Readable | string }> = [];
  const files: Record<string, unknown> = {};
  const archive = Object.assign(new EventEmitter(), {
    append: (stream: Readable | string, { name }: { name: string }) => entries.push({ name, stream }),
    finalize: async () => {
      for (const { name, stream } of entries) {
        let content = "";
        for await (const chunk of stream) content += chunk;
        files[name] = JSON.parse(content);
      }
    },
  });
  await run(archive as unknown as Archiver);
  return files;
};
