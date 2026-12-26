import "./env";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { AddressInfo } from "node:net";
import { test } from "node:test";
import { cert, deleteApp } from "firebase-admin/app";
import { runCopyMigration } from "../src/databases/firebase/migration";
import { verifyConnection } from "../src/databases/firebase/connection";
import { initializer } from "../src/databases/firebase/helper";
import { createJob } from "../src/lib/jobManager";
import { describeConnectionFailure } from "../src/lib/operationErrors";

const createPrivateKey = (): string =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  }).privateKey;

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

test("realtime database: a key without access fails the connection test and the copy", async (t) => {
  delete process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  const otherProject = { ...credential, privateKey: createPrivateKey() };
  t.mock.method(Object.getPrototypeOf(cert(otherProject)), "getAccessToken", async () => ({
    access_token: "token",
    expires_in: 3600,
  }));
  // What Firebase answers for a key that belongs to another project.
  const server = http.createServer((_request, response) => response.writeHead(401).end('{"error":"Unauthorized request."}'));
  await once(server.listen(0, "127.0.0.1"), "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const error = await verifyConnection(url, otherProject).then(() => undefined, (reason: unknown) => reason);
    assert.equal(describeConnectionFailure(error).errorCode, "permission_denied");

    const job = createJob("copy", "firebase");
    await runCopyMigration(job.id, url, url, otherProject, otherProject, "rtdb");
    assert.equal(job.status, "failed");
    assert.match(String(job.error), /Permission denied/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("firebase: two connections opened at the same moment do not clash", async () => {
  const open = (projectId: string) =>
    initializer({ type: "firestore", name: "verify", credential: { ...credential, projectId, privateKey: createPrivateKey() } });
  const source = open("source");
  const target = open("target");
  assert.notEqual(source.app.name, target.app.name);
  await Promise.all([deleteApp(source.app), deleteApp(target.app)]);
});
