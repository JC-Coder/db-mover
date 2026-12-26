import "./env";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { AddressInfo } from "node:net";
import { test } from "node:test";
import { runCopyMigration } from "../src/databases/firebase/migration";
import { verifyConnection } from "../src/databases/firebase/connection";
import { createJob } from "../src/lib/jobManager";
import { describeConnectionFailure } from "../src/lib/operationErrors";

const credential = { projectId: "p", clientEmail: "test@p.iam.gserviceaccount.com", privateKey: "unused" };

test("realtime database: one that does not exist fails the connection test and the copy", async () => {
  delete process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  // What Firebase answers for a database that does not exist.
  const server = http.createServer((_request, response) => response.writeHead(404).end('{"error":"404 Not Found"}'));
  await once(server.listen(0, "127.0.0.1"), "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const error = await verifyConnection(url, credential).then(() => undefined, (reason: unknown) => reason);
    assert.equal(describeConnectionFailure(error).errorCode, "database_not_found");

    const job = createJob("copy", "firebase");
    await runCopyMigration(job.id, url, url, credential, credential, "rtdb");
    assert.equal(job.status, "failed");
    assert.match(String(job.error), /Realtime Database not found/);
  } finally {
    server.close();
  }
});
