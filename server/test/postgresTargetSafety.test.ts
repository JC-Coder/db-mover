import { execute, scalar, withDatabasePair } from "./postgresHarness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCopyMigration } from "../src/databases/postgres/migration";
import { findReplacedObjects } from "../src/databases/postgres/replacedObjects";
import { createJob } from "../src/lib/jobManager";

const DELETED = "deleted from the target, because it used something that was replaced";

test("names what a replaced table takes with it, before and after the copy", () =>
  withDatabasePair(
    `CREATE TABLE orders (id int); CREATE VIEW ours AS SELECT * FROM orders;
     CREATE FUNCTION ours_too(orders) RETURNS int LANGUAGE sql AS 'SELECT 1';`,
    async ({ copy, sourceUri, targetUri }) => {
      await execute(
        targetUri,
        `CREATE TABLE orders (id int PRIMARY KEY); CREATE INDEX ON orders (id);
         CREATE VIEW ours AS SELECT * FROM orders; CREATE VIEW theirs AS SELECT * FROM ours;
         CREATE FUNCTION ours_too(orders) RETURNS int LANGUAGE sql AS 'SELECT 2';
         CREATE FUNCTION uses_row(orders) RETURNS int LANGUAGE sql AS 'SELECT 1';
         CREATE SCHEMA audit; CREATE TABLE audit.history (note text, snap orders);
         INSERT INTO audit.history VALUES ('kept', ROW(1));
         CREATE TABLE linked (order_id int REFERENCES orders);`,
      );
      const lost = ["column snap of table audit.history", "function uses_row(orders)", "view theirs"];
      assert.deepEqual(await findReplacedObjects(sourceUri, targetUri), {
        tables: ["orders"], definitions: ["view ours", "function ours_too(orders)"], lost,
      });
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      const [foreignKey, ...deleted] = job.leftOut ?? [];
      assert.match(foreignKey, /^foreign key linked_order_id_fkey on the target table linked, /);
      assert.deepEqual(deleted, lost.map((label) => `${label}: ${DELETED}`));
      assert.equal(await scalar(targetUri, "SELECT note FROM audit.history"), "kept");
    },
  ));

test("lists deleted target objects in the result of the job", () =>
  withDatabasePair("CREATE TABLE t (id int); CREATE VIEW v AS SELECT * FROM t;", async ({ copy, targetUri }) => {
    await execute(targetUri, "CREATE TABLE t (id int); CREATE VIEW v AS SELECT * FROM t; CREATE VIEW mine AS SELECT * FROM t;");
    const job = await copy(["t"]);
    assert.equal(job.status, "completed", job.error);
    assert.deepEqual(job.leftOut, ["not selected: view v", `view mine: ${DELETED}`, `view v: ${DELETED}`]);
  }));

test("keeps partitions and child tables that only the target has, with their rows", () =>
  withDatabasePair(
    `CREATE TABLE m (id int, at int PRIMARY KEY) PARTITION BY RANGE (at);
     CREATE TABLE m_one PARTITION OF m FOR VALUES FROM (0) TO (10); INSERT INTO m VALUES (1, 1);
     CREATE TABLE base (id int); INSERT INTO base VALUES (1);`,
    async ({ copy, sourceUri, targetUri }) => {
      await execute(
        targetUri,
        `CREATE TABLE m (id int, at int PRIMARY KEY) PARTITION BY RANGE (at);
         CREATE TABLE m_one PARTITION OF m FOR VALUES FROM (0) TO (10);
         CREATE TABLE m_archive PARTITION OF m FOR VALUES FROM (10) TO (20); INSERT INTO m VALUES (1, 11), (2, 12);
         CREATE TABLE base (id int); CREATE TABLE kid (extra int) INHERITS (base); INSERT INTO kid VALUES (5, 6);`,
      );
      assert.deepEqual((await findReplacedObjects(sourceUri, targetUri)).lost, []);
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.deepEqual(
        [...(job.leftOut ?? [])].sort(),
        [["kid", "base"], ["m_archive", "m"]].map(
          ([child, parent]) => `${child}: only the target has it, so it stays there as a separate table, no longer part of ${parent}`,
        ),
      );
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM m_archive"), 2);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM m"), 1);
      assert.equal(await scalar(targetUri, "SELECT id FROM kid"), 5);
    },
  ));

test("a partition copied alone goes back into the target table it was part of", () => {
  const table = `CREATE TABLE m (at int) PARTITION BY RANGE (at);
    CREATE TABLE m_one PARTITION OF m FOR VALUES FROM (0) TO (10);
    CREATE TABLE m_two PARTITION OF m FOR VALUES FROM (10) TO (20);`;
  return withDatabasePair(`${table} INSERT INTO m VALUES (1), (2), (11);`, async ({ copy, targetUri }) => {
    await execute(targetUri, `${table} INSERT INTO m VALUES (12);`);
    const job = await copy(["m_one"]);
    assert.equal(job.status, "completed", job.error);
    assert.equal(await scalar(targetUri, "SELECT array_agg(at ORDER BY at)::text FROM m"), "{1,2,12}");
  });
});

test("adds new enum values to a type that other target tables use", () =>
  withDatabasePair(
    "CREATE TYPE state AS ENUM ('new', 'open', 'held', 'paid'); CREATE TABLE t (s state); INSERT INTO t VALUES ('held'), ('new');",
    async ({ copy, targetUri }) => {
      await execute(
        targetUri,
        `CREATE TYPE state AS ENUM ('open', 'paid', 'old'); CREATE TABLE t (s state);
         CREATE TABLE theirs (s state); INSERT INTO theirs VALUES ('old');`,
      );
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.equal(await scalar(targetUri, "SELECT enum_range(NULL::state)::text"), "{new,open,held,paid,old}");
      assert.equal(await scalar(targetUri, "SELECT array_agg(s ORDER BY s)::text FROM t"), "{new,held}");
      assert.equal(await scalar(targetUri, "SELECT s::text FROM theirs"), "old");
    },
  ));

test("replaces other types that changed, unless something else in the target uses them", () =>
  withDatabasePair(
    `CREATE TYPE pair AS (a int, b text); CREATE DOMAIN small AS int CHECK (VALUE < 100); CREATE DOMAIN busy AS int CHECK (VALUE < 100);
     CREATE TABLE t (p pair, s small); INSERT INTO t VALUES (ROW(1, 'x'), 50);`,
    async ({ copy, targetUri }) => {
      await execute(
        targetUri,
        `CREATE TYPE pair AS (a int); CREATE DOMAIN small AS int CHECK (VALUE < 10); CREATE DOMAIN busy AS int CHECK (VALUE < 10);
         CREATE TABLE t (p pair, s small); CREATE TABLE theirs (b busy);`,
      );
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.equal(await scalar(targetUri, "SELECT (p).b || s FROM t"), "x50");
      assert.equal(job.leftOut?.length, 1, String(job.leftOut));
      assert.match(job.leftOut?.[0] ?? "", /^type busy: .*column b of table theirs$/);
    },
  ));

test("a dotted table name is not mistaken for a table in another schema", () =>
  withDatabasePair(
    `CREATE SCHEMA a; CREATE TABLE a.b (id int); CREATE TABLE "a.b" (id int);
     INSERT INTO a.b VALUES (1); INSERT INTO "a.b" VALUES (2);`,
    async ({ copy, targetUri }) => {
      const job = await copy(['public."a.b"']);
      assert.equal(job.status, "completed", job.error);
      assert.equal(await scalar(targetUri, 'SELECT id FROM public."a.b"'), 2);
      assert.equal(await scalar(targetUri, "SELECT to_regclass('a.b')::text"), null);
    },
  ));

test("does not open rows hidden by policies to roles that only the target has", () =>
  withDatabasePair(
    `CREATE TABLE t (id int); ALTER TABLE t ENABLE ROW LEVEL SECURITY;
     CREATE VIEW v AS SELECT * FROM t;
     CREATE FUNCTION peek() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT count(*) FROM t';
     ALTER FUNCTION peek() OWNER TO pg_monitor;`,
    async ({ copy, targetUri }) => {
      const role = `dbmover_anon_${process.pid}`;
      await execute(targetUri, `CREATE ROLE ${role}; ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${role};`);
      try {
        const job = await copy();
        assert.equal(job.status, "completed", job.error);
        assert.equal(await scalar(targetUri, `SELECT has_table_privilege('${role}', 'v', 'SELECT')`), false);
        const left = (job.leftOut ?? []).join("\n");
        assert.match(left, new RegExp(`access to TABLE public.v for ${role}`));
        assert.match(left, /the owner of function peek\(\) /);
      } finally {
        await execute(targetUri, `DROP OWNED BY ${role}; DROP ROLE ${role}`);
      }
    },
  ));

test("replaces a changed type that functions and other types are built on", () =>
  withDatabasePair(
    `CREATE DOMAIN d AS int CHECK (VALUE > 0); CREATE TYPE pair AS (a d, b text); CREATE DOMAIN deep AS d;
     CREATE FUNCTION mk(int) RETURNS pair LANGUAGE sql AS 'SELECT ROW($1, $1::text)::pair';
     CREATE FUNCTION ok(d) RETURNS d LANGUAGE sql AS 'SELECT $1';
     CREATE TABLE t (p pair, e deep); INSERT INTO t VALUES (mk(5), 6); CREATE VIEW v AS SELECT ok((p).a) AS a FROM t;`,
    async ({ copy, targetUri }) => {
      await execute(
        targetUri,
        `CREATE DOMAIN d AS int CHECK (VALUE > 10); CREATE TYPE pair AS (a d, b text); CREATE DOMAIN deep AS d;
         CREATE FUNCTION mk(int) RETURNS pair LANGUAGE sql AS 'SELECT NULL::pair';
         CREATE FUNCTION ok(d) RETURNS d LANGUAGE sql AS 'SELECT $1';
         CREATE TABLE t (p pair, e deep); CREATE VIEW v AS SELECT ok((p).a) AS a FROM t; CREATE TABLE other (id int);`,
      );
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.deepEqual(job.leftOut, []);
      assert.equal(await scalar(targetUri, "SELECT v.a + t.e FROM v, t"), 11);
    },
  ));

test("deletes nothing when a changed type cannot be replaced", () =>
  withDatabasePair(
    "CREATE DOMAIN d AS int CHECK (VALUE > 0); CREATE TABLE a (id d); CREATE TABLE b (id d);",
    async ({ sourceUri, targetUri }) => {
      const role = `dbmover_owner_${process.pid}`;
      await execute(
        targetUri,
        `CREATE ROLE ${role} LOGIN PASSWORD 'pw'; GRANT ALL ON SCHEMA public TO ${role};
         CREATE DOMAIN d AS int CHECK (VALUE > 10); ALTER DOMAIN d OWNER TO ${role};
         CREATE TABLE a (id d); INSERT INTO a VALUES (50); ALTER TABLE a OWNER TO ${role}; CREATE TABLE b (id d);`,
      );
      try {
        const uri = new URL(targetUri);
        uri.username = role;
        uri.password = "pw";
        const job = createJob("copy", "postgres");
        await runCopyMigration(job.id, sourceUri, uri.toString());
        assert.equal(job.status, "failed");
        assert.match(job.error ?? "", /^PostgreSQL migration completed with 1 .*b: must be owner of table b/);
        assert.ok(job.logs.some((line) => /Left out: type d: the target keeps its own version/.test(line)), job.logs.join("\n"));
      } finally {
        await execute(targetUri, `REASSIGN OWNED BY ${role} TO CURRENT_USER; DROP OWNED BY ${role}; DROP ROLE ${role}`);
      }
    },
  ));

test("replaces an enum whose values changed order", () =>
  withDatabasePair(
    "CREATE TYPE level AS ENUM ('low', 'high'); CREATE TABLE t (l level); INSERT INTO t VALUES ('low'), ('high');",
    async ({ copy, targetUri }) => {
      await execute(targetUri, "CREATE TYPE level AS ENUM ('high', 'low'); CREATE TABLE t (l level);");
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.equal(await scalar(targetUri, "SELECT max(l)::text FROM t"), "high");
    },
  ));

test("restores a target foreign key to the table a copied partition belongs to", () => {
  const table = `CREATE TABLE m (id int, at int, PRIMARY KEY (id, at)) PARTITION BY RANGE (at);
    CREATE TABLE m_a PARTITION OF m FOR VALUES FROM (0) TO (10); INSERT INTO m VALUES (1, 1);`;
  return withDatabasePair(table, async ({ copy, targetUri }) => {
    await execute(
      targetUri,
      `${table} CREATE TABLE m_b PARTITION OF m FOR VALUES FROM (10) TO (20); INSERT INTO m VALUES (2, 12);
       CREATE TABLE ref (id int, at int, CONSTRAINT ref_m FOREIGN KEY (id, at) REFERENCES m); INSERT INTO ref VALUES (1, 1);`,
    );
    const job = await copy(["m_a"]);
    assert.equal(job.status, "completed", job.error);
    assert.deepEqual(job.leftOut, []);
    await execute(targetUri, "INSERT INTO ref VALUES (2, 12)");
    await assert.rejects(execute(targetUri, "INSERT INTO ref VALUES (3, 3)"), /ref_m/);
  });
});

test("does not warn about a counter that the copy keeps", () =>
  withDatabasePair("CREATE TABLE t (id serial);", async ({ sourceUri, targetUri }) => {
    await execute(targetUri, "CREATE TABLE t (id serial); CREATE TABLE other (id int DEFAULT nextval('t_id_seq'));");
    assert.deepEqual((await findReplacedObjects(sourceUri, targetUri)).lost, []);
  }));
