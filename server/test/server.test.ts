import { withDatabasePair } from "./postgresHarness";
import { withServer } from "./serverHarness";
import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

const LOCAL_POSTGRES = process.env.TEST_PG_SOURCE_URL || "postgresql://dbmover:dbmover@localhost:5442/source_db";
const HOSTED = { Host: "dbmover.cloud" };
const connection = { dbType: "postgres", uri: LOCAL_POSTGRES };

test("server: private addresses are blocked on the hosted app only", () =>
  withServer(async ({ post }) => {
    assert.equal((await post("/api/migrate/verify", connection)).body.success, true);
    assert.equal((await post("/api/migrate/verify", connection, HOSTED)).body.success, false);
    const schema = await post("/api/browser/schema", { dbType: "postgres", sourceUri: LOCAL_POSTGRES }, HOSTED);
    assert.equal(schema.status, 400);
    assert.match(String(schema.body.error), /private or local network/);
  }));

test("server: BLOCK_PRIVATE_NETWORKS overrides the host name", async () => {
  await withServer(
    async ({ post }) => assert.equal((await post("/api/migrate/verify", connection)).body.success, false),
    { BLOCK_PRIVATE_NETWORKS: "true" },
  );
  await withServer(
    async ({ post }) => assert.equal((await post("/api/migrate/verify", connection, HOSTED)).body.success, true),
    { BLOCK_PRIVATE_NETWORKS: "false" },
  );
});

test("server: limits how often one client can start jobs and open connections", () =>
  withServer(async ({ post }) => {
    const send = async (route: string, count: number, client: string) => {
      const responses = await Promise.all(
        Array.from({ length: count }, () => post(route, {}, { "X-Real-IP": client })),
      );
      return responses.filter((response) => response.status === 429);
    };
    // Copies and exports share one limit.
    assert.equal((await send("/api/migrate/start", 20, "8.8.8.8")).length, 0);
    const refused = await send("/api/download", 20, "8.8.8.8");
    assert.equal(refused.length, 10);
    assert.match(String(refused[0].body.error), /too many/i);
    assert.equal((await send("/api/download", 1, "8.8.4.4")).length, 0);

    assert.equal((await send("/api/browser/preview", 60, "8.8.8.8")).length, 0);
    assert.equal((await send("/api/migrate/verify", 80, "8.8.8.8")).length, 20);
  }));

test("server: limits visitors behind Cloudflare by their own address", () =>
  withServer(async ({ post }) => {
    const countRefused = async (count: number, proxy: string, visitor: (i: number) => string) => {
      const responses = await Promise.all(
        Array.from({ length: count }, (_, i) =>
          post("/api/download", {}, { "X-Real-IP": proxy, "CF-Connecting-IP": visitor(i) }),
        ),
      );
      return responses.filter((response) => response.status === 429).length;
    };
    assert.equal(await countRefused(31, "104.22.30.143", () => "8.8.8.8"), 1);
    assert.equal(await countRefused(1, "2606:4700::1", () => "8.8.8.8"), 1);
    assert.equal(await countRefused(1, "104.22.30.143", () => "8.8.4.4"), 0);

    // Someone who skips Cloudflare can put anything in CF-Connecting-IP.
    assert.equal(await countRefused(31, "9.9.9.9", (i) => `1.1.1.${i}`), 1);
  }));

interface IStatus {
  status: string;
  logs: string[];
  logTimes: number[];
  logOffset: number;
}

test("server: status updates send each log line once", () =>
  withDatabasePair(
    Array.from({ length: 60 }, (_, i) => `CREATE TABLE t${i} (id int);`).join(""),
    async ({ sourceUri, targetUri }) =>
      withServer(async ({ url, post }) => {
        const { body } = await post("/api/migrate/start", { type: "copy", dbType: "postgres", sourceUri, targetUri });
        assert.match(String(body.jobId), /^job_\d+_[0-9a-f-]{36}$/);
        const watch = async (): Promise<IStatus[]> => {
          const text = await (await fetch(`${url}/api/migrate/${body.jobId}/status`)).text();
          return text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
        };
        const [updates, others] = await Promise.all([watch(), watch()]);
        assert.ok(updates.length > 1);

        let lines: string[] = [];
        for (const update of updates) {
          assert.equal(update.logOffset, lines.length);
          lines = [...lines, ...update.logs];
        }
        assert.equal(updates.at(-1)?.status, "completed");
        assert.equal(lines.at(-1), "Migration completed successfully!");
        assert.deepEqual(others.flatMap((update) => update.logs), lines);

        const reopened = await watch();
        assert.equal(reopened.length, 1);
        assert.deepEqual(reopened[0].logs, lines);
        assert.deepEqual(reopened[0].logTimes, updates.flatMap((update) => update.logTimes));
      }),
  ));

test("server: a request body that is not a JSON object is refused with a clear message", () =>
  withServer(async ({ url, output }) => {
    const routes = [
      "/api/migrate/verify",
      "/api/migrate/replaced-objects",
      "/api/migrate/start",
      "/api/download",
      "/api/browser/schema",
      "/api/browser/preview",
    ];
    for (const route of routes) {
      for (const body of ['{"uri": "s3cret', "", "null", "[]", '"text"']) {
        const response = await fetch(url + route, { method: "POST", body });
        const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        assert.equal(response.status, 400, `${route} with ${body}`);
        assert.equal(answer.error, "The request body must be a JSON object.");
        assert.equal(answer.message, answer.error);
      }
    }
    assert.doesNotMatch(output(), /s3cret|Error/);
  }));

test("server: a failed connection test says why, without repeating the password", () =>
  withServer(async ({ post }) => {
    const verify = async (dbType: string, uri: string) => (await post("/api/migrate/verify", { dbType, uri })).body;
    const [missing, refused, rejected, unknownHost, invalid] = await Promise.all([
      verify("postgres", LOCAL_POSTGRES.replace(/[^/]+$/, "no_such_db")),
      verify("mysql", "mysql://root:s3cret@127.0.0.1:1/x"),
      verify("postgres", LOCAL_POSTGRES.replace(/:[^:@]+@/, ":s3cret@")),
      verify("redis", "redis://:s3cret@no-such-host.invalid:6379"),
      verify("mongodb", "http://127.0.0.1"),
    ]);
    assert.equal(missing.errorCode, "database_not_found");
    assert.match(String(missing.detail), /no_such_db/);
    assert.equal(refused.errorCode, "connection_refused");
    assert.equal(rejected.errorCode, "auth_failed");
    assert.equal(unknownHost.errorCode, "host_not_found");
    assert.match(String(invalid.message), /Invalid mongodb connection string/);
    for (const body of [missing, refused, rejected, unknownHost, invalid]) {
      assert.equal(body.success, false);
      assert.doesNotMatch(JSON.stringify(body), /s3cret/);
    }
  }));

test("server: a running export can be cancelled, and leaves no file behind", () =>
  withDatabasePair(
    "CREATE TABLE t (v text); INSERT INTO t SELECT repeat(md5(g::text), 30) FROM generate_series(1, 400000) g;",
    async ({ sourceUri }) =>
      withServer(async ({ url, post, directory }) => {
        const { body } = await post("/api/download", { dbType: "postgres", sourceUri });
        while ((await readdir(directory)).length === 0) await setTimeout(20);
        assert.equal((await post(`/api/migrate/${body.jobId}/cancel`, {})).status, 200);
        const text = await (await fetch(`${url}/api/migrate/${body.jobId}/status`)).text();
        const last = JSON.parse(text.trim().split("\n").at(-1)!.slice("data: ".length)) as IStatus;
        assert.equal(last.status, "cancelled");
        assert.deepEqual(await readdir(directory), []);
        assert.equal((await post("/api/migrate/job_1_unknown/cancel", {})).status, 404);
      }),
  ));

test("server: an export that fails at once ends its job, even before the folder for it exists", () =>
  withServer(async ({ url, post, directory }) => {
    await rm(directory, { recursive: true });
    const badKey = { projectId: "p", clientEmail: "a@b.c", privateKey: "unreadable" };
    for (const body of [
      { dbType: "firebase", type: "firestore" },
      { dbType: "firebase", type: "firestore", credent: badKey },
      { dbType: "nonsense", sourceUri: "x" },
    ]) {
      const { body: started } = await post("/api/download", body);
      const text = await (await fetch(`${url}/api/migrate/${started.jobId}/status`)).text();
      assert.match(text, /"status":"failed"/);
    }
    assert.ok((await fetch(`${url}/health`)).ok);
  }));
