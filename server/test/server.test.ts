import { withDatabasePair } from "./postgresHarness";
import { withServer } from "./serverHarness";
import assert from "node:assert/strict";
import { test } from "node:test";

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
      }),
  ));
