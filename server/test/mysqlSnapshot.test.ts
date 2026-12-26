import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { SAME_DATABASE_MESSAGE } from "../src/databases/copyResult";
import { runCopyMigration } from "../src/databases/mysql/migration";
import { createJob } from "../src/lib/jobManager";
import {
  dropConnections, execute, runCopy, scalar, SOURCE_SERVER, withMysqlDatabasePair,
} from "./mysqlHarness";

const waitFor = async (condition: () => boolean) => {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 1));
};

const digits = "(SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
const numbered = (places: number) =>
  Array.from({ length: places }, (_, i) => `${digits} d${i}`).join(", ");
const numberExpression = (places: number) =>
  Array.from({ length: places }, (_, i) => `d${i}.n * ${10 ** i}`).join(" + ") + " + 1";

const bigTable = `CREATE TABLE a (id int PRIMARY KEY, v varchar(300));
  INSERT INTO a SELECT ${numberExpression(5)}, REPEAT('x', 200) FROM ${numbered(5)} WHERE ${numberExpression(5)} <= 60000;
  CREATE TABLE b (id int PRIMARY KEY); INSERT INTO b VALUES (1);`;

const withSourceDatabase = async (seedSql: string, use: (name: string) => Promise<void>) => {
  const name = `dbmover_test_${randomUUID().replace(/-/g, "")}`;
  await execute(SOURCE_SERVER, `CREATE DATABASE ${name}`);
  try {
    await execute(`${SOURCE_SERVER}/${name}`, seedSql);
    await use(name);
  } finally {
    await execute(SOURCE_SERVER, `DROP DATABASE IF EXISTS ${name}`);
  }
};

test("mysql: refuses to copy a database onto itself, whatever the address is spelled like", () =>
  withSourceDatabase(
    "CREATE TABLE t (id int); INSERT INTO t VALUES (1), (2);",
    async (name) => {
      const sourceUri = `${SOURCE_SERVER}/${name}`;
      const spelled = SOURCE_SERVER.replace("127.0.0.1", "localhost");
      assert.notEqual(spelled, SOURCE_SERVER);
      for (const targetUri of [sourceUri, `${spelled}/${name}`, `${SOURCE_SERVER.replace("127.0.0.1", "127.1")}/${name}`]) {
        const job = await runCopy(sourceUri, targetUri);
        assert.equal(job.status, "failed");
        assert.equal(job.error, SAME_DATABASE_MESSAGE);
        assert.equal(await scalar(sourceUri, "SELECT COUNT(*) FROM t"), 2);
      }
    },
  ));

test("mysql: copies between two databases on one server", () =>
  withSourceDatabase(
    "CREATE TABLE t (id int); INSERT INTO t VALUES (1), (2);",
    async (name) => {
      const targetName = `${name}_copy`;
      try {
        const spelled = SOURCE_SERVER.replace("127.0.0.1", "localhost");
        const job = await runCopy(`${SOURCE_SERVER}/${name}`, `${spelled}/${targetName}`);
        assert.equal(job.status, "completed", job.error);
        assert.equal(await scalar(`${SOURCE_SERVER}/${targetName}`, "SELECT COUNT(*) FROM t"), 2);
        assert.equal(await scalar(`${SOURCE_SERVER}/${name}`, "SELECT COUNT(*) FROM t"), 2);
      } finally {
        await execute(SOURCE_SERVER, `DROP DATABASE IF EXISTS ${targetName}`);
      }
    },
  ));

test("mysql: reads every table from one moment", () =>
  withMysqlDatabasePair(bigTable, async ({ sourceUri, targetUri }) => {
    const job = createJob("copy", "mysql");
    const migration = runCopyMigration(job.id, sourceUri, targetUri);
    await waitFor(() => job.logs.some((line) => line.startsWith("Created table structure: a")));
    await execute(sourceUri, "INSERT INTO b VALUES (2)");
    await migration;
    assert.equal(job.status, "completed", job.error);
    assert.equal(await scalar(targetUri, "SELECT COUNT(*) FROM b"), 1);
    assert.equal(await scalar(sourceUri, "SELECT COUNT(*) FROM b"), 2);
  }));

test("mysql: names the tables that cannot be read from the same moment", () =>
  withMysqlDatabasePair(
    "CREATE TABLE plain (id int) ENGINE=InnoDB; CREATE TABLE old_style (id int) ENGINE=MyISAM;",
    async ({ copy }) => {
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      const notices = job.logs.filter((line) => /^Notice: .*may be from a slightly different moment/.test(line));
      assert.equal(notices.length, 1, job.logs.join("\n"));
      assert.match(notices[0], /old_style/);
      assert.doesNotMatch(notices[0], /plain/);
    },
  ));

test("mysql: says nothing about the moment when every table is InnoDB", () =>
  withMysqlDatabasePair("CREATE TABLE plain (id int);", async ({ copy }) => {
    const job = await copy();
    assert.ok(!job.logs.some((line) => /different moment/.test(line)), job.logs.join("\n"));
  }));

test("mysql: warns when a replaced source connection starts a later snapshot", () =>
  withMysqlDatabasePair(
    `CREATE TABLE a_big (id int, v mediumblob);
     INSERT INTO a_big SELECT ${numberExpression(2)}, REPEAT('x', 700000) FROM ${numbered(2)};
     CREATE TABLE b_small (id int); INSERT INTO b_small VALUES (1);`,
    async ({ sourceUri, targetUri }) => {
      const job = createJob("copy", "mysql");
      const migration = runCopyMigration(job.id, sourceUri, targetUri);
      await waitFor(() => job.logs.some((line) => line.startsWith("Created table structure: a_big")));
      await dropConnections(sourceUri);
      await migration;
      assert.equal(job.status, "failed");
      assert.ok(
        job.logs.some((line) => /^Warning: .*later moment/.test(line)),
        job.logs.join("\n"),
      );
      assert.equal(await scalar(targetUri, "SELECT COUNT(*) FROM b_small"), 1);
    },
  ));

test("mysql: a table that is already copied can be altered while the copy goes on", () =>
  withMysqlDatabasePair(bigTable.replace("CREATE TABLE b (id int PRIMARY KEY); INSERT INTO b VALUES (1);", "CREATE TABLE `0_first` (id int);"), async ({ sourceUri, targetUri }) => {
    const job = createJob("copy", "mysql");
    const migration = runCopyMigration(job.id, sourceUri, targetUri);
    await waitFor(() => job.logs.some((line) => line.startsWith("Created table structure: a")));
    await execute(sourceUri, "SET SESSION lock_wait_timeout = 1; ALTER TABLE `0_first` ADD COLUMN extra int");
    assert.equal(job.status, "running", "the change must arrive during the copy");
    await migration;
    assert.equal(job.status, "completed", job.error);
  }));
