import "./env";
import { S3Client } from "@aws-sdk/client-s3";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { test } from "node:test";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deleteExpiredExports, deleteExpiredLocalExports } from "../src/lib/storage";

const HOUR = 60 * 60 * 1000;
const EXPIRED = "job_1700000000000_0b0e9a52-6a5c-4c0e-9d0f-2f8f5c1f8f11_dump_1700000000001.zip";
const EXPIRED_OLD_ID = "job_1700000000000_abc123xyz_dump_1700000000001.zip";
const FRESH = "job_1700000000002_abc123xyz_dump_1700000000003.zip";

test("storage: deletes expired exports from the bucket and nothing else", async () => {
  const objects = new Map<string, number>([
    [EXPIRED, 3 * HOUR],
    [EXPIRED_OLD_ID, 3 * HOUR],
    [FRESH, HOUR],
    ["job_notes.txt", 3 * HOUR],
    ["logo.png", 3 * HOUR],
  ]);
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "DELETE") {
      objects.delete(decodeURIComponent(url.pathname.replace("/exports/", "")));
      return response.writeHead(204).end();
    }
    // One object per page, so that the paging is covered too.
    const names = [...objects.keys()].filter((name) => name.startsWith(url.searchParams.get("prefix") ?? "")).sort();
    const after = url.searchParams.get("continuation-token") ?? "";
    const name = names.find((candidate) => candidate > after);
    const isLast = !name || name === names.at(-1);
    response.writeHead(200, { "Content-Type": "application/xml" }).end(
      `<ListBucketResult><IsTruncated>${!isLast}</IsTruncated>${isLast ? "" : `<NextContinuationToken>${name}</NextContinuationToken>`}${
        name
          ? `<Contents><Key>${name}</Key><LastModified>${new Date(Date.now() - objects.get(name)!).toISOString()}</LastModified></Contents>`
          : ""
      }</ListBucketResult>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new S3Client({
    region: "auto",
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    forcePathStyle: true,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  try {
    await deleteExpiredExports(client, "exports", new Date(Date.now() - 2 * HOUR));
    assert.deepEqual([...objects.keys()].sort(), [FRESH, "job_notes.txt", "logo.png"].sort());
  } finally {
    client.destroy();
    server.close();
  }
});

test("storage: deletes expired exports from the local folder and nothing else", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "dbmover-exports-"));
  try {
    for (const [name, age] of [[EXPIRED, 3], [FRESH, 1], ["notes.txt", 3]] as const) {
      const modified = new Date(Date.now() - age * HOUR);
      await writeFile(path.join(directory, name), "");
      await utimes(path.join(directory, name), modified, modified);
    }
    await deleteExpiredLocalExports(directory, new Date(Date.now() - 2 * HOUR));
    assert.deepEqual((await readdir(directory)).sort(), [FRESH, "notes.txt"].sort());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
