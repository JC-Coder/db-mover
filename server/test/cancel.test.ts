import { withFirestorePair, FIRESTORE_HOST } from "./firestoreHarness";
import { withMongoDatabasePair } from "./mongoHarness";
import { withMysqlDatabasePair, scalar as mysqlScalar } from "./mysqlHarness";
import { execute, scalar, withDatabasePair } from "./postgresHarness";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { IDatabaseAdapter } from "../src/databases/types";
import { mongoAdapter } from "../src/databases/mongo";
import { mysqlAdapter } from "../src/databases/mysql";
import { postgresAdapter } from "../src/databases/postgres";
import { cancelJob, Job } from "../src/lib/jobManager";

const cancelAtFirstRows = (job: Job): void => {
  job.emitter.on("update", () => {
    if ((job.stats.documents ?? 0) > 0) cancelJob(job);
  });
};

const cancelAtLog = (pattern: RegExp) => (job: Job): void => {
  job.emitter.on("log", (line: string) => {
    if (pattern.test(line)) cancelJob(job);
  });
};

const assertCancelled = (job: Job): void => {
  assert.equal(job.status, "cancelled", job.logs.join("\n"));
  assert.equal(job.error, undefined);
  assert.ok(job.finishedAt);
  assert.equal(job.logs.at(-1), "The job was cancelled.");
  assert.ok(!job.logs.some((line) => /^Error/.test(line)), job.logs.join("\n"));
};

/** An export stops on its own once nobody is left to write to. */
const assertExportStops = async (adapter: IDatabaseAdapter, sourceUri: string): Promise<void> => {
  const sink = new PassThrough();
  sink.once("data", () => sink.destroy(new Error("stopped")));
  await assert.rejects(adapter.runDownload("export", sourceUri, sink));
};

const PG_ROWS = "SELECT g AS id, repeat(md5(g::text), 6) AS v FROM generate_series(1, 700000) g";

test("postgres: cancelling stops inside a table and leaves the other target tables working", () =>
  withDatabasePair(`CREATE TABLE a AS ${PG_ROWS}; CREATE TABLE b (id int PRIMARY KEY); INSERT INTO b VALUES (1);`,
    async ({ sourceUri, targetUri, copy }) => {
      await execute(targetUri, `CREATE TABLE b (id int PRIMARY KEY);
        CREATE TABLE only_target (id int CONSTRAINT keep_me REFERENCES b);`);
      const job = await copy(undefined, cancelAtFirstRows);
      assertCancelled(job);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM a"), 0);
      assert.ok(!job.logs.includes("Copied 1 rows from table: b"));
      // The server notices a closed connection a moment later.
      let left = 1;
      for (let tries = 0; left > 0 && tries < 50; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        left = Number(await scalar(sourceUri, "SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle' AND pid <> pg_backend_pid()"));
      }
      assert.equal(left, 0);
      // The key can only come back when the table it points at was finished, and is reported otherwise.
      assert.ok(job.logs.some((line) => /Left out: foreign key keep_me/.test(line)), job.logs.join("\n"));
      await assertExportStops(postgresAdapter, sourceUri);
    }));

test("postgres: cancelling before the target is touched changes nothing", () =>
  withDatabasePair("CREATE TABLE a (id int); INSERT INTO a VALUES (1);", async ({ targetUri, copy }) => {
    await execute(targetUri, "CREATE TABLE a (id int); INSERT INTO a VALUES (7);");
    assertCancelled(await copy(undefined, cancelAtLog(/^Found 1 tables/)));
    assert.equal(await scalar(targetUri, "SELECT id FROM a"), 7);
  }));

test("postgres: cancelling while tables are being replaced keeps the ones that are left", () =>
  withDatabasePair(
    `CREATE TABLE a (id int PRIMARY KEY); CREATE TABLE b (id int PRIMARY KEY); CREATE TABLE c (id int PRIMARY KEY);
     CREATE VIEW va AS SELECT id FROM a;`,
    async ({ targetUri, copy }) => {
      await execute(targetUri, `CREATE TABLE a (id int PRIMARY KEY); CREATE TABLE b (id int PRIMARY KEY);
        INSERT INTO b VALUES (7); CREATE TABLE p (id int) PARTITION BY RANGE (id);
        CREATE TABLE c PARTITION OF p FOR VALUES FROM (0) TO (10); INSERT INTO c VALUES (3);
        CREATE VIEW va AS SELECT id FROM a; CREATE TABLE only_target (id int CONSTRAINT keep_me REFERENCES b);`);
      const job = await copy(undefined, cancelAtLog(/^Created table structure: a/));
      assertCancelled(job);
      assert.equal(await scalar(targetUri, "SELECT id FROM b"), 7);
      assert.equal(await scalar(targetUri, "SELECT id FROM p"), 3);
      const leftOut = job.logs.filter((line) => /Left out/.test(line));
      assert.equal(leftOut.length, 1, leftOut.join("\n"));
      assert.match(leftOut[0], /view va: deleted from the target/);
    },
  ));

test("mysql: cancelling stops inside a table and leaves later tables alone", () =>
  withMysqlDatabasePair(
    `SET SESSION cte_max_recursion_depth = 1000000;
     CREATE TABLE a (id int, v varchar(200));
     INSERT INTO a WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 300000)
       SELECT n, REPEAT(MD5(n), 6) FROM seq;
     CREATE TABLE b (id int); INSERT INTO b VALUES (1);`,
    async ({ sourceUri, targetUri, copy }) => {
      const job = await copy(undefined, cancelAtFirstRows);
      assertCancelled(job);
      const rows = Number(await mysqlScalar(targetUri, "SELECT COUNT(*) FROM a"));
      assert.ok(rows > 0 && rows < 300000, String(rows));
      assert.equal(await mysqlScalar(targetUri, "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()"), 1);
      await assertExportStops(mysqlAdapter, sourceUri);
    },
  ));

test("mongodb: cancelling stops inside a collection", () =>
  withMongoDatabasePair(async ({ source, target, sourceUri, copy }) => {
    const documents = Array.from({ length: 20000 }, (_, id) => ({ id, v: "x".repeat(500) }));
    await source.collection("a").insertMany(documents);
    assertCancelled(await copy(undefined, cancelAtFirstRows));
    const copied = await target.collection("a").countDocuments();
    assert.ok(copied > 0 && copied < documents.length, String(copied));
    await assertExportStops(mongoAdapter, sourceUri);
  }));

test("firestore: cancelling stops inside a collection", { skip: !FIRESTORE_HOST }, () =>
  withFirestorePair(async ({ source, target, copy }) => {
    const batch = source.batch();
    for (let i = 0; i < 300; i += 1) batch.set(source.doc(`a/${i}`), { i });
    await batch.commit();
    assertCancelled(await copy(undefined, cancelAtFirstRows));
    assert.equal((await target.collection("a").get()).size, 100);
  }));
