import "./env";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { logError } from "../src/lib/logError";
import { withServer } from "./serverHarness";

const SECRET = "s3cret";
const SCHEMES = { postgres: "postgresql", mysql: "mysql", mongodb: "mongodb", redis: "redis" };
const KEY = { projectId: "p", clientEmail: `${SECRET}@p.iam.gserviceaccount.com`, privateKey: SECRET };

test("server log: connection details never appear in it", () =>
  withServer(async ({ post, output }) => {
    const connections = Object.entries(SCHEMES).flatMap(([dbType, scheme]) => [
      { dbType, uri: `${scheme}://${SECRET}:${SECRET}@127.0.0.1:1/${SECRET}?serverSelectionTimeoutMS=300` },
      // A slash that is not escaped, which makes the address impossible to read.
      { dbType, uri: `${scheme}://${SECRET}:a/${SECRET}@127.0.0.1:1x/${SECRET}` },
    ]);
    const firestore = { dbType: "firebase", firebaseType: "firestore", type: "firestore", credent: KEY };
    const requests = [
      ...connections.flatMap(({ dbType, uri }) => [
        post("/api/migrate/verify", { dbType, uri }),
        post("/api/browser/schema", { dbType, sourceUri: uri }),
        post("/api/browser/preview", { dbType, sourceUri: uri, objectName: SECRET }),
        post("/api/migrate/replaced-objects", { dbType, sourceUri: uri, targetUri: uri }),
        post("/api/migrate/start", { type: "copy", dbType, sourceUri: uri, targetUri: uri }),
        post("/api/download", { dbType, sourceUri: uri }),
      ]),
      post("/api/migrate/verify", firestore),
      post("/api/browser/schema", firestore),
      post("/api/migrate/start", { ...firestore, type: "copy", sourceCredent: KEY, targetCredent: KEY }),
      post("/api/download", firestore),
    ];
    await Promise.all(requests);

    const jobs = connections.length * 2 + 2;
    const failed = () => output().split("Job failed").length - 1;
    for (let tries = 0; failed() < jobs && tries < 200; tries += 1) await setTimeout(100);
    assert.equal(failed(), jobs);
    const leaks = output().split("\n").filter((line) => line.includes(SECRET));
    assert.deepEqual(leaks, []);
  }));

test("server log: an error is described without its message", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => lines.push(parts.join(" ")));
  const error = Object.assign(new Error(`Key (email)=(${SECRET})\n    at ${SECRET} already exists`), {
    code: "23505",
    detail: SECRET,
  });
  logError("Job failed", error);
  logError("Job failed", Object.assign(new Error("x"), { code: `${SECRET} in a code` }));
  logError("Job failed", SECRET);
  assert.match(lines[0], /^Job failed: unknown_error \(23505\)/);
  assert.match(lines[0], /serverLog\.test/);
  assert.ok(!lines.join("\n").includes(SECRET), lines.join("\n"));
});
