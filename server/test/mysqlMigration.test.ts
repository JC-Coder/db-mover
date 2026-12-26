import { dropConnections, execute, scalar, withMysqlDatabasePair } from "./mysqlHarness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCopyMigration } from "../src/databases/mysql/migration";
import { createJob } from "../src/lib/jobManager";

const numbers = (count: number) =>
  `WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${count})`;

const createNumbered = (count: number) =>
  `SET SESSION cte_max_recursion_depth = ${count};
   CREATE TABLE t (id int PRIMARY KEY, v varchar(300));
   INSERT INTO t ${numbers(count)} SELECT n, REPEAT('x', 200) FROM seq;`;

const createBlobs = (count: number) =>
  `CREATE TABLE t (id int, v mediumblob);
   INSERT INTO t ${numbers(count)} SELECT n, REPEAT('x', 700000) FROM seq;`;

test("mysql: fails the job when a table could not be copied, and copies the rest", () =>
  withMysqlDatabasePair(
    `CREATE TABLE a_bad (v varchar(10)) ENGINE=InnoDB; INSERT INTO a_bad VALUES ('x');
     CREATE TABLE b_good (v varchar(10)); INSERT INTO b_good VALUES ('y');
     CREATE VIEW good AS SELECT v FROM b_good;
     CREATE TRIGGER b_ins BEFORE INSERT ON b_good FOR EACH ROW SET NEW.v = 'set';
     CREATE TRIGGER a_ins BEFORE INSERT ON a_bad FOR EACH ROW SET NEW.v = 'set';`,
    async ({ copy, targetUri }) => {
      // A view under the same name makes creating the target table fail.
      await execute(targetUri, "CREATE VIEW a_bad AS SELECT 1 AS v");
      const job = await copy();
      assert.equal(job.status, "failed");
      assert.match(job.error ?? "", /a_bad/);
      assert.equal(await scalar(targetUri, "SELECT v FROM good"), "y");
      await execute(targetUri, "INSERT INTO b_good VALUES ('z')");
      assert.equal(await scalar(targetUri, "SELECT COUNT(*) FROM b_good WHERE v = 'set'"), 1);
      assert.ok(job.logs.some((line) => /^Warning: Left out: trigger a_ins on a_bad/.test(line)), job.logs.join("\n"));
    },
  ));

test("mysql: copies every value exactly as stored", () => {
  const read = `SELECT CAST(JSON_ARRAY(big, ubig, num, f + 0e0, d, HEX(bits), dt, ts, day, clock, HEX(bin), HEX(vbin),
      HEX(blo), txt, doc, ST_AsText(p), kind, tags, nothing, HEX(latin), \`odd \`\`name\`) AS CHAR) FROM t`;
  return withMysqlDatabasePair(
    `SET SESSION sql_mode = ''; SET time_zone = '+00:00';
     CREATE TABLE t (
       big bigint, ubig bigint unsigned, num decimal(40,20), f float, d double, bits bit(10),
       dt datetime(6), ts timestamp(6) NULL, day date, clock time(6), bin binary(4), vbin varbinary(10),
       blo blob, txt text, doc json, p point, kind enum('a','b,c'), tags set('x','y'), nothing text,
       latin varchar(10) CHARACTER SET latin1, \`odd \`\`name\` varchar(10)
     ) DEFAULT CHARSET=utf8mb4;
     INSERT INTO t VALUES (
       -9223372036854775807, 18446744073709551615, 12345678901234567890.12345678901234567890, 1234567.875,
       0.1e0 + 0.2e0, b'1010101010', '2026-01-01 10:00:00.123456', '2026-10-25 01:30:00.654321', '0000-00-00',
       '-26:01:02.000003', X'00FF0A27', X'5C27', X'00010203FF', 'quote '' slash \\\\ nl \\n é 😀',
       '{"n": 12345678901234567890, "a": [1, "x"]}', ST_GeomFromText('POINT(1.5 2)'), 'b,c', 'x,y', NULL, 'é', 'z'
     );`,
    async ({ copy, sourceUri, targetUri }) => {
      const job = await copy();
      assert.equal(job.status, "completed", job.error ?? job.logs.join("\n"));
      assert.deepEqual(await scalar(targetUri, read), await scalar(sourceUri, read));
    },
  );
});

test("mysql: recomputes generated columns", () =>
  withMysqlDatabasePair(
    `CREATE TABLE t (a int, doubled int AS (a * 2) STORED, tripled int AS (a * 3) VIRTUAL,
       made datetime DEFAULT CURRENT_TIMESTAMP);
     INSERT INTO t (a, made) VALUES (2, '2020-01-02 03:04:05');`,
    async ({ copy, targetUri }) => {
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.deepEqual({ ...(await execute(targetUri, "SELECT * FROM t"))[0] }, {
        a: 2, doubled: 4, tripled: 6, made: "2020-01-02 03:04:05",
      });
    },
  ));

test("mysql: keeps a zero id and the auto-increment position", () =>
  withMysqlDatabasePair(
    `SET SESSION sql_mode = 'NO_AUTO_VALUE_ON_ZERO';
     CREATE TABLE t (id int AUTO_INCREMENT PRIMARY KEY, v varchar(5));
     INSERT INTO t VALUES (0, 'a'), (7, 'b');`,
    async ({ copy, targetUri }) => {
      await copy();
      const ids = await execute(targetUri, "SELECT id FROM t ORDER BY id");
      assert.deepEqual(ids.map((row) => row.id), [0, 7]);
      await execute(targetUri, "INSERT INTO t (v) VALUES ('c')");
      assert.equal(await scalar(targetUri, "SELECT MAX(id) FROM t"), 8);
    },
  ));

test("mysql: rows deleted during the copy do not make it miss others", () =>
  withMysqlDatabasePair(createNumbered(60000), async ({ sourceUri, targetUri }) => {
    const job = createJob("copy", "mysql");
    const migration = runCopyMigration(job.id, sourceUri, targetUri);
    while (!job.stats.documents && job.status !== "failed") {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await execute(sourceUri, "DELETE FROM t WHERE id <= 1000");
    await migration;
    assert.equal(job.status, "completed", job.error);
    assert.equal(await scalar(targetUri, "SELECT COUNT(*) FROM t WHERE id > 1000"), 59000);
  }));

test("mysql: copies rows whose combined size exceeds the target packet limit", () =>
  withMysqlDatabasePair(
    createBlobs(100),
    async ({ copy, targetUri }) => {
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.equal(job.stats.documents, 100);
      assert.equal(Number(await scalar(targetUri, "SELECT SUM(LENGTH(v)) FROM t")), 70000000);
    },
  ));

for (const side of ["source", "target"] as const) {
  test(`mysql: fails the job instead of the process when the ${side} drops the connection`, () =>
    withMysqlDatabasePair(createBlobs(100), async ({ sourceUri, targetUri }) => {
      const job = createJob("copy", "mysql");
      const migration = runCopyMigration(job.id, sourceUri, targetUri);
      while (!job.logs.some((line) => line.startsWith("Created table structure"))) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      await dropConnections(side === "source" ? sourceUri : targetUri);
      await migration;
      assert.equal(job.status, "failed");
    }));
}

test("mysql: a selective copy keeps internal foreign keys and drops external ones", () =>
  withMysqlDatabasePair(
    `CREATE TABLE users (id int PRIMARY KEY); CREATE TABLE products (id int PRIMARY KEY);
     CREATE TABLE orders (id int PRIMARY KEY, u int, p int,
       CONSTRAINT fk_u FOREIGN KEY (u) REFERENCES users (id), CONSTRAINT fk_p FOREIGN KEY (p) REFERENCES products (id));
     INSERT INTO users VALUES (1); INSERT INTO products VALUES (1); INSERT INTO orders VALUES (1, 1, 1);`,
    async ({ copy, targetUri }) => {
      const job = await copy(["users", "orders"]);
      assert.equal(job.status, "completed", job.error);
      const keys = await execute(
        targetUri,
        "SELECT CONSTRAINT_NAME AS name FROM information_schema.referential_constraints WHERE constraint_schema = DATABASE()",
      );
      assert.deepEqual(keys.map((row) => row.name), ["fk_u"]);
      assert.equal(await scalar(targetUri, "SELECT COUNT(*) FROM orders"), 1);
    },
  ));
