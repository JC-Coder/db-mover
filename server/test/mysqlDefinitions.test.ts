import assert from "node:assert/strict";
import { test } from "node:test";
import { connectToMysql } from "../src/databases/mysql/connection";
import { copyDefinitions } from "../src/databases/mysql/createDefinitions";
import { createJob } from "../src/lib/jobManager";
import {
  execute, runCopy, scalar, SOURCE_SERVER, TARGET_SERVER, withMysqlDatabasePair,
} from "./mysqlHarness";

const SEED = `
  CREATE TABLE orders (id int AUTO_INCREMENT PRIMARY KEY, total decimal(10,2), tax decimal(10,2));
  CREATE TABLE audit (id int AUTO_INCREMENT PRIMARY KEY, note varchar(100));
  CREATE TABLE \`we\`\`ird tbl\` (id int, v varchar(10));
  INSERT INTO orders (total) VALUES (100.00);
  CREATE FUNCTION add_tax(x decimal(10,2)) RETURNS decimal(10,2) DETERMINISTIC RETURN x * 1.2;
  CREATE PROCEDURE close_month() BEGIN DELETE FROM audit; SELECT COUNT(*) FROM orders; END;
  CREATE VIEW z_gross AS SELECT id, add_tax(total) AS gross FROM orders;
  CREATE VIEW a_big AS SELECT id, gross FROM z_gross WHERE gross > 100;
  CREATE DEFINER=\`gh@st\`\`s\`@\`nowhere\` SQL SECURITY INVOKER VIEW \`vw \`\`é\` AS SELECT id FROM orders;
  CREATE TRIGGER z_first BEFORE INSERT ON orders FOR EACH ROW BEGIN
    SET NEW.tax = add_tax(NEW.total) - NEW.total;
    INSERT INTO audit (note) VALUES (CONCAT('first ', NEW.total));
  END;
  CREATE TRIGGER a_second BEFORE INSERT ON orders FOR EACH ROW FOLLOWS z_first
    INSERT INTO audit (note) VALUES ('second');
  CREATE TRIGGER \`tr \`\`é\` AFTER DELETE ON \`we\`\`ird tbl\` FOR EACH ROW INSERT INTO audit (note) VALUES ('deleted');
  CREATE EVENT ev_one ON SCHEDULE EVERY 1 DAY DO SELECT 1;
  CREATE EVENT ev_two ON SCHEDULE EVERY 1 DAY DO SELECT 2;`;

const names = async (uri: string, sql: string) =>
  (await execute(uri, sql)).map((row) => Object.values(row)[0]);

const objectsIn = (uri: string) => ({
  views: names(uri, "SELECT TABLE_NAME FROM information_schema.views WHERE TABLE_SCHEMA = DATABASE() ORDER BY 1"),
  triggers: names(uri, "SELECT TRIGGER_NAME FROM information_schema.triggers WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY 1"),
  routines: names(uri, "SELECT ROUTINE_NAME FROM information_schema.routines WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY 1"),
  events: names(uri, "SELECT EVENT_NAME FROM information_schema.events WHERE EVENT_SCHEMA = DATABASE() ORDER BY 1"),
});

const EVENTS_ENTRY = "scheduled events: ev_one, ev_two (they would start running on the target)";

test("mysql: copies views, triggers, functions and procedures, twice over", () =>
  withMysqlDatabasePair(SEED, async ({ copy, sourceUri, targetUri }) => {
    for (const round of [1, 2]) {
      const job = await copy();
      assert.equal(job.status, "completed", `${round}: ${job.error}\n${job.logs.join("\n")}`);
      assert.deepEqual(job.leftOut, [EVENTS_ENTRY]);
      for (const line of ["Created view: a_big", "Created view: z_gross", "Created trigger: z_first",
        "Created function: add_tax", "Created procedure: close_month"]) {
        assert.ok(job.logs.includes(line), `${line}\n${job.logs.join("\n")}`);
      }
      assert.ok(job.logs.includes(`Warning: Left out: ${EVENTS_ENTRY}`));
    }

    const target = objectsIn(targetUri);
    assert.deepEqual(await target.views, ["a_big", "vw `é", "z_gross"]);
    assert.deepEqual(await target.triggers, ["a_second", "tr `é", "z_first"]);
    assert.deepEqual(await target.routines, ["add_tax", "close_month"]);
    assert.deepEqual(await target.events, []);
    assert.equal(await scalar(targetUri, "SELECT gross FROM a_big"), "120.00");

    const owner = await scalar(targetUri, "SELECT CURRENT_USER()");
    assert.deepEqual(
      await names(targetUri, "SELECT DISTINCT DEFINER FROM information_schema.views WHERE TABLE_SCHEMA = DATABASE()"),
      [owner],
    );
    assert.equal(
      await scalar(targetUri, "SELECT SECURITY_TYPE FROM information_schema.views WHERE TABLE_NAME = 'vw `é'"),
      "INVOKER",
    );

    await execute(targetUri, "INSERT INTO orders (total) VALUES (50.00)");
    assert.equal(await scalar(targetUri, "SELECT GROUP_CONCAT(note ORDER BY id) FROM audit"), "first 50.00,second");
    assert.equal(await scalar(targetUri, "SELECT tax FROM orders WHERE total = 50"), "10.00");
    await execute(targetUri, "INSERT INTO `we``ird tbl` VALUES (1, 'x'); DELETE FROM `we``ird tbl`;");
    assert.equal(await scalar(targetUri, "SELECT COUNT(*) FROM audit WHERE note = 'deleted'"), 1);
    await execute(targetUri, "CALL close_month()");
    assert.equal(await scalar(sourceUri, "SELECT COUNT(*) FROM audit"), 0);
  }, { differentTargetName: true }));

test("mysql: creates each object under the settings it was written with", () =>
  withMysqlDatabasePair(
    `CREATE TABLE t (note varchar(20));
     SET SESSION collation_connection = 'latin1_swedish_ci', character_set_client = 'latin1';
     CREATE VIEW lat AS SELECT 'abc' AS c;
     SET SESSION collation_connection = 'utf8mb4_unicode_ci', character_set_client = 'utf8mb4';
     SET SESSION sql_mode = 'ANSI_QUOTES';
     CREATE TRIGGER ansi BEFORE INSERT ON t FOR EACH ROW SET NEW."note" = 'ansi';
     SET SESSION sql_mode = 'PIPES_AS_CONCAT';
     CREATE FUNCTION pipes(a varchar(5)) RETURNS varchar(20) DETERMINISTIC RETURN a || 'z';`,
    async ({ copy, sourceUri, targetUri }) => {
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.equal(await scalar(targetUri, "SELECT pipes('a')"), "az");
      await execute(targetUri, "INSERT INTO t VALUES ('x')");
      assert.equal(await scalar(targetUri, "SELECT note FROM t"), "ansi");
      const read = (sql: string) => scalar(targetUri, sql);
      const readSource = (sql: string) => scalar(sourceUri, sql);
      for (const sql of [
        "SELECT CONCAT(CHARACTER_SET_CLIENT, COLLATION_CONNECTION) FROM information_schema.views WHERE TABLE_NAME = 'lat'",
        "SELECT CONCAT(SQL_MODE, CHARACTER_SET_CLIENT, COLLATION_CONNECTION) FROM information_schema.triggers WHERE TRIGGER_NAME = 'ansi'",
        "SELECT SQL_MODE FROM information_schema.routines WHERE ROUTINE_NAME = 'pipes'",
      ]) assert.equal(await read(sql), await readSource(sql), sql);
    },
  ));

test("mysql: reports what could not be created and still completes", () =>
  withMysqlDatabasePair(
    `CREATE TABLE t (id int); CREATE TABLE gone (id int);
     CREATE VIEW broken AS SELECT * FROM gone; DROP TABLE gone;
     CREATE VIEW taken AS SELECT * FROM t; CREATE VIEW fine AS SELECT * FROM t;`,
    async ({ copy, targetUri }) => {
      await execute(targetUri, "CREATE TABLE taken (id int); INSERT INTO taken VALUES (9)");
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.equal(job.leftOut?.length, 2, String(job.leftOut));
      assert.match(job.leftOut?.[0] ?? "", /^view broken: .*gone/);
      assert.match(job.leftOut?.[1] ?? "", /^view taken: .*table/);
      assert.equal(await scalar(targetUri, "SELECT id FROM taken"), 9);
      assert.equal(await scalar(targetUri, "SELECT TABLE_TYPE FROM information_schema.tables WHERE TABLE_NAME = 'taken'"), "BASE TABLE");
      assert.deepEqual(await objectsIn(targetUri).views, ["fine"]);
    },
  ));

const limitedUser = async (database: string, grants: string) => {
  const server = new URL(TARGET_SERVER);
  const user = "dbm_limited";
  await execute(
    TARGET_SERVER,
    `DROP USER IF EXISTS '${user}'@'%'; CREATE USER '${user}'@'%' IDENTIFIED BY 'pw';
     GRANT ${grants} ON \`${database}\`.* TO '${user}'@'%'`,
  );
  server.username = user;
  server.password = "pw";
  server.pathname = `/${database}`;
  server.searchParams.set("allowPublicKeyRetrieval", "true");
  return { uri: server.toString(), drop: () => execute(TARGET_SERVER, `DROP USER IF EXISTS '${user}'@'%'`) };
};

test("mysql: explains what a target user without enough rights could not create", () =>
  withMysqlDatabasePair(
    `CREATE TABLE t (id int);
     CREATE FUNCTION add_tax(x int) RETURNS int DETERMINISTIC RETURN x + 1;
     CREATE TRIGGER audit_t BEFORE INSERT ON t FOR EACH ROW SET @x = 1;
     CREATE VIEW v AS SELECT * FROM t;`,
    async ({ sourceUri, targetUri }) => {
      const database = new URL(targetUri).pathname.slice(1);
      const user = await limitedUser(
        database,
        "SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, INDEX, REFERENCES, CREATE VIEW, SHOW VIEW, CREATE ROUTINE, ALTER ROUTINE, EXECUTE",
      );
      try {
        const job = await runCopy(sourceUri, user.uri);
        assert.equal(job.status, "completed", job.error);
        const left = job.leftOut ?? [];
        assert.equal(left.length, 2, left.join("\n"));
        assert.match(left.find((entry) => entry.startsWith("function add_tax:")) ?? "", /log_bin_trust_function_creators = 1/);
        assert.match(left.find((entry) => entry.startsWith("trigger audit_t on t:")) ?? "", /TRIGGER/i);
        assert.deepEqual(await objectsIn(targetUri).views, ["v"]);
      } finally {
        await user.drop();
      }
    },
  ));

test("mysql: lists what a source user is not allowed to read", () =>
  withMysqlDatabasePair(
    `CREATE TABLE t (id int);
     CREATE FUNCTION add_tax(x int) RETURNS int DETERMINISTIC RETURN x + 1;
     CREATE VIEW v AS SELECT * FROM t;`,
    async ({ sourceUri, targetUri }) => {
      const database = new URL(sourceUri).pathname.slice(1);
      const server = new URL(SOURCE_SERVER);
      await execute(
        SOURCE_SERVER,
        `DROP USER IF EXISTS 'dbm_reader'@'%'; CREATE USER 'dbm_reader'@'%' IDENTIFIED BY 'pw';
         GRANT SELECT, EXECUTE ON \`${database}\`.* TO 'dbm_reader'@'%'`,
      );
      server.username = "dbm_reader";
      server.password = "pw";
      server.pathname = `/${database}`;
      server.searchParams.set("allowPublicKeyRetrieval", "true");
      try {
        const job = await runCopy(server.toString(), targetUri);
        assert.equal(job.status, "completed", job.error);
        const left = job.leftOut ?? [];
        assert.equal(left.length, 2, left.join("\n"));
        assert.ok(left.some((entry) => entry.startsWith("view v:")), left.join("\n"));
        assert.ok(left.some((entry) => entry.startsWith("function add_tax:")), left.join("\n"));
        assert.deepEqual(await objectsIn(targetUri).views, []);
        assert.equal(await scalar(targetUri, "SELECT COUNT(*) FROM t"), 0);
      } finally {
        await execute(SOURCE_SERVER, "DROP USER IF EXISTS 'dbm_reader'@'%'");
      }
    },
  ));

test("mysql: a source with no tables still gets its views and routines", () =>
  withMysqlDatabasePair(
    "CREATE FUNCTION fn_one() RETURNS int DETERMINISTIC RETURN 1; CREATE VIEW v AS SELECT fn_one() AS n;",
    async ({ copy, targetUri }) => {
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.equal(await scalar(targetUri, "SELECT n FROM v"), 1);
    },
  ));

test("mysql: a selective copy takes the triggers of the chosen tables and the routines they need", () =>
  withMysqlDatabasePair(
    `CREATE TABLE a (id int); CREATE TABLE b (id int); CREATE TABLE log (note varchar(20));
     CREATE FUNCTION inner_fn() RETURNS varchar(20) DETERMINISTIC RETURN 'inner';
     CREATE FUNCTION outer_fn() RETURNS varchar(20) DETERMINISTIC RETURN inner_fn();
     CREATE FUNCTION other_fn() RETURNS int DETERMINISTIC RETURN 1;
     CREATE PROCEDURE some_proc() SELECT 1;
     CREATE VIEW some_view AS SELECT * FROM a;
     CREATE TRIGGER a_ins AFTER INSERT ON a FOR EACH ROW INSERT INTO log VALUES (outer_fn());
     CREATE TRIGGER b_ins AFTER INSERT ON b FOR EACH ROW INSERT INTO log VALUES (other_fn());
     CREATE EVENT ev ON SCHEDULE EVERY 1 DAY DO SELECT 1;`,
    async ({ copy, targetUri }) => {
      const job = await copy(["a", "log"]);
      assert.equal(job.status, "completed", job.error);
      assert.deepEqual(job.leftOut, ["not selected: view some_view, function other_fn, procedure some_proc"]);
      const target = objectsIn(targetUri);
      assert.deepEqual(await target.triggers, ["a_ins"]);
      assert.deepEqual(await target.routines, ["inner_fn", "outer_fn"]);
      assert.deepEqual(await target.views, []);
      await execute(targetUri, "INSERT INTO a VALUES (1)");
      assert.equal(await scalar(targetUri, "SELECT note FROM log"), "inner");
    },
  ));

test("mysql: the target keeps its own routine when the new one is refused", () =>
  withMysqlDatabasePair(
    "CREATE TABLE t (id int); CREATE FUNCTION f() RETURNS int DETERMINISTIC RETURN 1;",
    async ({ sourceUri, targetUri }) => {
      await execute(targetUri, "CREATE FUNCTION f() RETURNS int DETERMINISTIC RETURN 2");
      const user = await limitedUser(
        new URL(targetUri).pathname.slice(1),
        "SELECT, INSERT, CREATE, DROP, ALTER, CREATE ROUTINE, ALTER ROUTINE, EXECUTE",
      );
      try {
        const job = await runCopy(sourceUri, user.uri);
        assert.equal(job.status, "completed", job.error);
        assert.match(job.leftOut?.[0] ?? "", /^function f: /);
        assert.equal(await scalar(targetUri, "SELECT f()"), 2);
        assert.deepEqual(await objectsIn(targetUri).routines, ["f"]);
      } finally {
        await user.drop();
      }
      assert.equal((await runCopy(sourceUri, targetUri)).status, "completed");
      assert.equal(await scalar(targetUri, "SELECT f()"), 1);
      assert.deepEqual(await objectsIn(targetUri).routines, ["f"]);
    },
  ));

test("mysql: a trigger of an unrelated target table is not dropped", () =>
  withMysqlDatabasePair(
    "CREATE TABLE t (id int); CREATE TRIGGER stamp BEFORE INSERT ON t FOR EACH ROW SET NEW.id = 1;",
    async ({ copy, targetUri }) => {
      await execute(targetUri, "CREATE TABLE theirs (id int); CREATE TRIGGER stamp BEFORE INSERT ON theirs FOR EACH ROW SET NEW.id = 9;");
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.match(job.leftOut?.[0] ?? "", /^trigger stamp on t: /);
      await execute(targetUri, "INSERT INTO theirs VALUES (0)");
      assert.equal(await scalar(targetUri, "SELECT id FROM theirs"), 9);
    },
  ));

test("mysql: leaves out modes that the target server does not have", () =>
  withMysqlDatabasePair("CREATE TABLE t (id int)", async ({ targetUri }) => {
    const target = await connectToMysql(targetUri);
    const job = createJob("copy", "mysql");
    const session = { sqlMode: "PIPES_AS_CONCAT,NO_AUTO_CREATE_USER", characterSet: "utf8mb4", collation: "utf8mb4_uca1400_ai_ci" };
    const sql = "CREATE FUNCTION `f`() RETURNS varchar(5) DETERMINISTIC RETURN 'a' || 'b'";
    try {
      const leftOut = await copyDefinitions(job.id, target, {
        tables: [], availableTables: 0, views: [], triggers: [], unreadable: [], events: [], notSelected: [],
        routines: [{ kind: "function", name: "f", sql, body: sql, session }],
      });
      assert.deepEqual(leftOut, []);
      assert.equal(await scalar(targetUri, "SELECT f()"), "ab");
    } finally {
      await target.end();
    }
  }));
