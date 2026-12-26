import { execute, scalar, withDatabasePair } from "./postgresHarness";
import { collectExport } from "./collectExport";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { runDownload } from "../src/databases/postgres/download";
import { runCopyMigration } from "../src/databases/postgres/migration";
import { findReplacedObjects } from "../src/databases/postgres/replacedObjects";
import { createJob, Job } from "../src/lib/jobManager";

const assertCompleted = (job: Job, leftOut: string[] = []) => {
  assert.equal(job.status, "completed", job.error);
  assert.deepEqual(job.leftOut, leftOut);
};

const leftOut = (job: Job) => (job.leftOut ?? []).join("\n");

test("refuses to copy a database onto itself, however the address is written", () =>
  withDatabasePair("CREATE TABLE t (id int); INSERT INTO t VALUES (1), (2); CREATE VIEW v AS SELECT * FROM t;", async ({ sourceUri }) => {
    const job = createJob("copy", "postgres");
    await runCopyMigration(job.id, sourceUri, sourceUri.replace("localhost", "127.0.0.1"));
    assert.equal(job.status, "failed");
    assert.match(job.error ?? "", /same database/);
    assert.equal(await scalar(sourceUri, "SELECT count(*)::int FROM v"), 2);
  }));

test("copies between two databases on one server", () =>
  withDatabasePair("CREATE TABLE t (id int); INSERT INTO t VALUES (1);", async ({ sourceUri }) => {
    const name = `dbmover_test_${randomUUID().replace(/-/g, "")}`;
    const targetUri = sourceUri.replace(/[^/]+$/, name);
    try {
      const job = createJob("copy", "postgres");
      await runCopyMigration(job.id, sourceUri, targetUri);
      assertCompleted(job);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM t"), 1);
    } finally {
      await execute(sourceUri, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  }));

test("copies views in the order they need, with their options", () =>
  withDatabasePair(
    `CREATE TABLE t (id int PRIMARY KEY, v text); INSERT INTO t VALUES (1, 'a'), (2, 'b');
     CREATE VIEW z_base WITH (security_invoker = true) AS SELECT id, v FROM t;
     CREATE VIEW a_top AS SELECT count(*)::int AS n FROM z_base;
     CREATE VIEW keyed AS SELECT id, v FROM t GROUP BY id;
     CREATE MATERIALIZED VIEW totals AS SELECT n FROM a_top; CREATE UNIQUE INDEX totals_n ON totals (n);
     CREATE MATERIALIZED VIEW empty_totals AS SELECT n FROM a_top WITH NO DATA;`,
    async ({ copy, targetUri }) => {
      assertCompleted(await copy());
      const second = await copy();
      assertCompleted(second);
      assert.equal(await scalar(targetUri, "SELECT n FROM a_top"), 2);
      assert.equal(await scalar(targetUri, "SELECT n FROM totals"), 2);
      assert.equal(await scalar(targetUri, "SELECT relispopulated FROM pg_class WHERE relname = 'empty_totals'"), false);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM pg_indexes WHERE indexname = 'totals_n'"), 1);
      assert.equal(
        await scalar(targetUri, "SELECT reloptions::text FROM pg_class WHERE relname = 'z_base'"),
        "{security_invoker=true}",
      );
      assert.ok(!second.logs.some((line) => /Also deleted/.test(line)), second.logs.join("\n"));
    },
  ));

test("copies functions that tables, indexes and views depend on", () =>
  withDatabasePair(
    `CREATE FUNCTION next_code() RETURNS text LANGUAGE sql AS 'SELECT ''c1''';
     CREATE FUNCTION shout(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT upper($1)';
     CREATE TABLE t (id int, code text DEFAULT next_code(), v text CHECK (shout(v) <> 'NO'));
     CREATE INDEX t_shout ON t (shout(v)); INSERT INTO t (id, v) VALUES (1, 'x');
     CREATE FUNCTION all_rows() RETURNS SETOF t LANGUAGE sql BEGIN ATOMIC SELECT * FROM t; END;
     CREATE VIEW loud AS SELECT shout(v) AS v FROM all_rows();
     CREATE FUNCTION from_view() RETURNS SETOF loud LANGUAGE sql AS 'SELECT * FROM loud';
     CREATE PROCEDURE wipe() LANGUAGE plpgsql AS $$ BEGIN DELETE FROM t; END $$;`,
    async ({ copy, targetUri }) => {
      assertCompleted(await copy());
      assertCompleted(await copy());
      assert.equal(await scalar(targetUri, "SELECT v FROM from_view()"), "X");
      assert.equal(await scalar(targetUri, "INSERT INTO t (id) VALUES (2) RETURNING code"), "c1");
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM pg_indexes WHERE indexname = 't_shout'"), 1);
      await execute(targetUri, "CALL wipe()");
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM t"), 0);
    },
  ));

test("replaces a target function whose return type changed", () =>
  withDatabasePair("CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1'; CREATE TABLE t (id int DEFAULT f());", async ({ copy, targetUri }) => {
    await execute(targetUri, "CREATE FUNCTION f() RETURNS text LANGUAGE sql AS 'SELECT ''old'''; CREATE TABLE t (id text DEFAULT f());");
    assertCompleted(await copy());
    assert.equal(await scalar(targetUri, "SELECT f()"), 1);
  }));

test("copies triggers after the rows, in their enabled or disabled state", () =>
  withDatabasePair(
    `CREATE TABLE orders (id int, total int); CREATE TABLE audit_log (id int);
     CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit_log VALUES (NEW.id); RETURN NEW; END $$;
     CREATE TRIGGER orders_note AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION note();
     CREATE TRIGGER orders_off AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION note();
     ALTER TABLE orders DISABLE TRIGGER orders_off;
     CREATE CONSTRAINT TRIGGER orders_late AFTER UPDATE ON orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION note();
     INSERT INTO orders VALUES (1, 5);`,
    async ({ copy, targetUri }) => {
      assertCompleted(await copy());
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM audit_log"), 1);
      await execute(targetUri, "INSERT INTO orders VALUES (2, 6)");
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM audit_log"), 2);
      assert.deepEqual(
        (await execute(targetUri, "SELECT tgname, tgenabled, tgdeferrable FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1")).rows,
        [
          { tgname: "orders_late", tgenabled: "O", tgdeferrable: true },
          { tgname: "orders_note", tgenabled: "O", tgdeferrable: false },
          { tgname: "orders_off", tgenabled: "D", tgdeferrable: false },
        ],
      );
    },
  ));

test("copies tables, types and sequences in every schema under their own names", () =>
  withDatabasePair(
    `CREATE SCHEMA audit; CREATE SCHEMA "Odd ""one";
     CREATE TYPE audit.status AS ENUM ('ok', 'bad'); CREATE TYPE status AS ENUM ('public');
     CREATE DOMAIN positive AS int DEFAULT 1 NOT NULL CHECK (VALUE > 0);
     CREATE TYPE pair AS (a positive, b audit.status[]);
     CREATE TYPE span AS RANGE (subtype = float8, subtype_diff = float8mi);
     CREATE TABLE users (id serial PRIMARY KEY, s status DEFAULT 'public');
     CREATE TABLE audit.users (id serial PRIMARY KEY, s audit.status, p pair, r span, n positive,
       owner int REFERENCES public.users (id));
     CREATE TABLE "Odd ""one"."T" (id int REFERENCES audit.users (id));
     CREATE SEQUENCE audit.tickets START 40; SELECT nextval('audit.tickets'), nextval('audit.tickets');
     INSERT INTO users DEFAULT VALUES;
     INSERT INTO audit.users (s, p, r, owner) VALUES ('bad', ROW(3, '{ok,bad}'), '[1.5,2)', 1);
     INSERT INTO "Odd ""one"."T" VALUES (1);`,
    async ({ copy, sourceUri, targetUri }) => {
      assertCompleted(await copy());
      const again = await copy();
      assertCompleted(again);
      const read = "SELECT row_to_json(u)::text || pg_typeof(s)::text FROM audit.users u";
      assert.equal(await scalar(targetUri, read), await scalar(sourceUri, read));
      assert.equal(await scalar(targetUri, `SELECT count(*)::int FROM "Odd ""one"."T"`), 1);
      assert.equal(await scalar(targetUri, "SELECT nextval('audit.tickets')::int"), 42);
      assert.equal(await scalar(targetUri, "INSERT INTO audit.users DEFAULT VALUES RETURNING id"), 2);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM pg_constraint WHERE contype = 'f'"), 2);
      await assert.rejects(execute(targetUri, "INSERT INTO audit.users (n) VALUES (-1)"), /violates check/);
    },
  ));

test("links a serial counter to its table, also when another table shares it", () =>
  withDatabasePair(
    `CREATE TABLE z_owner (id serial PRIMARY KEY); CREATE TABLE a_shares (id int DEFAULT nextval('z_owner_id_seq'));
     INSERT INTO z_owner DEFAULT VALUES;`,
    async ({ copy, targetUri }) => {
      assertCompleted(await copy());
      assertCompleted(await copy());
      assert.equal(await scalar(targetUri, "SELECT pg_get_serial_sequence('z_owner', 'id')"), "public.z_owner_id_seq");
      assert.equal(await scalar(targetUri, "INSERT INTO a_shares DEFAULT VALUES RETURNING id"), 2);
    },
  ));

const PARTITIONED = `
  CREATE TABLE events (id int GENERATED ALWAYS AS IDENTITY, d date NOT NULL, region text, CHECK (region <> ''),
    PRIMARY KEY (id, d, region)) PARTITION BY RANGE (d);
  CREATE TABLE events_2025 PARTITION OF events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
  CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01') PARTITION BY LIST (region);
  CREATE TABLE a_2026_eu PARTITION OF events_2026 FOR VALUES IN ('eu');
  CREATE TABLE events_2026_rest PARTITION OF events_2026 DEFAULT;
  CREATE INDEX events_region ON events (region);
  CREATE TABLE notes (event int, d date, region text, FOREIGN KEY (event, d, region) REFERENCES events (id, d, region));
  INSERT INTO events (d, region) VALUES ('2025-05-01', 'eu'), ('2026-05-01', 'eu'), ('2026-05-01', 'us');
  INSERT INTO notes VALUES (1, '2025-05-01', 'eu');`;

const PARTITION_TREE = "SELECT string_agg(relid::text || '<' || coalesce(parentrelid::text, ''), ',' ORDER BY relid::text) FROM pg_partition_tree('events')";

test("keeps partitioned tables partitioned, without repeating rows", () =>
  withDatabasePair(
    `${PARTITIONED}
     CREATE FUNCTION keep() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     CREATE TRIGGER events_keep BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION keep();`,
    async ({ copy, sourceUri, targetUri }) => {
      for (let run = 0; run < 2; run++) {
        const job = await copy();
        assertCompleted(job);
        assert.equal(job.stats.documents, 4);
      }
      for (const read of [
        PARTITION_TREE,
        "SELECT string_agg(tableoid::regclass::text || id, ',' ORDER BY id) FROM events",
        "SELECT string_agg(indexrelid::regclass::text || indisvalid, ',' ORDER BY indexrelid::regclass::text) FROM pg_index WHERE indrelid::regclass::text ~ 'events|2026'",
        "SELECT string_agg(conname || conrelid::regclass::text, ',' ORDER BY conname, conrelid::regclass::text) FROM pg_constraint WHERE contype <> 'n' AND conrelid <> 0",
        "SELECT count(*)::int FROM pg_trigger WHERE tgname = 'events_keep'",
      ]) {
        assert.equal(await scalar(targetUri, read), await scalar(sourceUri, read), read);
      }
      assert.equal(await scalar(targetUri, "INSERT INTO events (d, region) VALUES ('2026-06-01', 'eu') RETURNING id"), 4);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM a_2026_eu"), 2);
    },
  ));

test("selecting a partitioned table brings its partitions, and one partition can go alone", () =>
  withDatabasePair(PARTITIONED, async ({ copy, sourceUri, targetUri }) => {
    const job = await copy(["events"]);
    assert.equal(job.status, "completed", job.error);
    assert.equal(await scalar(targetUri, PARTITION_TREE), await scalar(sourceUri, PARTITION_TREE));
    assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM events"), 3);
    await execute(targetUri, "DROP TABLE events");
    assert.equal((await copy(["events_2025"])).status, "completed");
    assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM events_2025"), 1);
  }));

test("keeps inherited tables linked, without repeating their rows in the parent", () =>
  withDatabasePair(
    `CREATE TABLE base (id int PRIMARY KEY); CREATE TABLE child (extra text) INHERITS (base);
     INSERT INTO base VALUES (1); INSERT INTO child VALUES (2, 'x');`,
    async ({ copy, targetUri }) => {
      assertCompleted(await copy());
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM base"), 2);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM ONLY base"), 1);
      assert.equal((await copy(["base"])).status, "completed");
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM ONLY base"), 2);
    },
  ));

test("reads every table from the same moment", () =>
  withDatabasePair(
    `CREATE TABLE a_first (v text); INSERT INTO a_first SELECT repeat('x', 500) FROM generate_series(1, 200000);
     CREATE TABLE b_second (id int); INSERT INTO b_second VALUES (1);`,
    async ({ sourceUri, targetUri }) => {
      const job = createJob("copy", "postgres");
      const migration = runCopyMigration(job.id, sourceUri, targetUri);
      while (!job.logs.some((line) => line.startsWith("Created table structure"))) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      await execute(sourceUri, "INSERT INTO b_second VALUES (2)");
      const wasRunning = !job.logs.some((line) => line.startsWith("Copied"));
      await migration;
      assert.equal(job.status, "completed", job.error);
      assert.ok(wasRunning, "the row must arrive while the first table is being copied");
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM b_second"), 1);
    },
  ));

test("a function that is closed to the public stays closed", () =>
  withDatabasePair(
    `CREATE TABLE t (id int);
     CREATE FUNCTION closed() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
     REVOKE ALL ON FUNCTION closed() FROM PUBLIC; GRANT EXECUTE ON FUNCTION closed() TO pg_monitor;
     CREATE FUNCTION open_to_all() RETURNS int LANGUAGE sql AS 'SELECT 1';
     CREATE VIEW shared AS SELECT * FROM t; GRANT SELECT ON shared TO pg_monitor; CREATE VIEW hidden AS SELECT * FROM t;`,
    async ({ copy, targetUri }) => {
      await execute(targetUri, `ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO pg_read_all_settings;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO pg_read_all_settings;`);
      assertCompleted(await copy());
      const allowed = async (role: string, check: string) => scalar(targetUri, `SELECT has_${check.replace("ROLE", `'${role}'`)}`);
      assert.equal(await allowed("pg_read_all_stats", "function_privilege(ROLE, 'closed()', 'EXECUTE')"), false);
      assert.equal(await allowed("pg_read_all_settings", "function_privilege(ROLE, 'closed()', 'EXECUTE')"), false);
      assert.equal(await allowed("pg_monitor", "function_privilege(ROLE, 'closed()', 'EXECUTE')"), true);
      assert.equal(await allowed("pg_read_all_stats", "function_privilege(ROLE, 'open_to_all()', 'EXECUTE')"), true);
      assert.equal(await allowed("pg_monitor", "table_privilege(ROLE, 'shared', 'SELECT')"), true);
      assert.equal(await allowed("pg_read_all_settings", "table_privilege(ROLE, 'hidden', 'SELECT')"), false);
    },
  ));

test("names what could not be copied", () =>
  withDatabasePair(
    `CREATE TABLE t (id int); INSERT INTO t VALUES (1);
     CREATE AGGREGATE total(int) (SFUNC = int4pl, STYPE = int, INITCOND = '0');
     CREATE RULE quiet AS ON DELETE TO t DO INSTEAD NOTHING;
     CREATE TABLE sorted (v text COLLATE "C");
     CREATE VIEW totals AS SELECT total(id) AS n FROM t;`,
    async ({ copy, targetUri }) => {
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.match(leftOut(job), /aggregate total\(integer\)/);
      assert.match(leftOut(job), /rule quiet on t/);
      assert.match(leftOut(job), /collation "C" of column sorted\.v/);
      assert.match(leftOut(job), /view totals: .*total/);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM t"), 1);
      assert.ok(!job.logs.some((line) => /success/i.test(line)));
    },
  ));

test("a selective copy brings triggers and the functions they call, and names the rest", () =>
  withDatabasePair(
    `CREATE TABLE orders (id int); CREATE TABLE other (id int); CREATE SCHEMA audit; CREATE TABLE audit.log (id int);
     CREATE FUNCTION helper(int) RETURNS int LANGUAGE sql AS 'SELECT $1';
     CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM helper(NEW.id); RETURN NEW; END';
     CREATE FUNCTION unrelated() RETURNS int LANGUAGE sql AS 'SELECT 1';
     CREATE TRIGGER orders_note BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION note();
     CREATE TRIGGER other_note BEFORE INSERT ON other FOR EACH ROW EXECUTE FUNCTION note();
     CREATE VIEW all_orders AS SELECT * FROM orders;`,
    async ({ copy, targetUri }) => {
      const job = await copy(["orders", "audit.log"]);
      assertCompleted(job, ["not selected: view all_orders, function unrelated()"]);
      await execute(targetUri, "INSERT INTO orders VALUES (1)");
      assert.equal(
        await scalar(targetUri, "SELECT string_agg(oid::regclass::text, ',' ORDER BY oid::regclass::text) FROM pg_class WHERE relkind = 'r' AND relnamespace::regnamespace::text IN ('public', 'audit')"),
        "audit.log,orders",
      );
    },
  ));

test("leaves schemas that Supabase manages alone on both sides", () => {
  const role = "CREATE ROLE supabase_admin";
  return withDatabasePair(
    `CREATE SCHEMA auth; CREATE TABLE auth.users (id int); INSERT INTO auth.users VALUES (1);
     CREATE FUNCTION auth.uid() RETURNS int LANGUAGE sql AS 'SELECT 1';
     CREATE TABLE t (id int DEFAULT auth.uid()); INSERT INTO t VALUES (1);`,
    async ({ copy, targetUri }) => {
      await execute(targetUri, `${role}; CREATE SCHEMA auth; CREATE TABLE auth.users (id int); INSERT INTO auth.users VALUES (7), (8);
        CREATE FUNCTION auth.uid() RETURNS int LANGUAGE sql AS 'SELECT 2';`);
      try {
        assertCompleted(await copy(), ["schema auth (managed by Supabase)"]);
        assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM auth.users"), 2);
        assert.equal(await scalar(targetUri, "INSERT INTO t DEFAULT VALUES RETURNING id"), 2);
      } finally {
        await execute(targetUri, "DROP ROLE supabase_admin");
      }
    },
  );
});

test("says when a trigger, policy or foreign key is lost with a Supabase schema", () =>
  withDatabasePair(
    `CREATE SCHEMA auth; CREATE TABLE auth.users (id int PRIMARY KEY);
     CREATE TABLE profiles (id int REFERENCES auth.users (id));
     CREATE FUNCTION add_profile() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN INSERT INTO profiles VALUES (NEW.id); RETURN NEW; END';
     CREATE TRIGGER on_signup AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION add_profile();
     CREATE POLICY own ON auth.users USING (true);`,
    async ({ copy, targetUri }) => {
      await execute(targetUri, "CREATE ROLE supabase_admin; CREATE SCHEMA auth; CREATE TABLE auth.users (id int PRIMARY KEY);");
      try {
        assertCompleted(await copy(), [
          "schema auth (managed by Supabase)",
          "trigger on_signup on auth.users (its table is not copied)",
          "policy own on auth.users (its table is not copied)",
          "foreign key profiles_id_fkey on profiles (auth.users is not copied)",
        ]);
      } finally {
        await execute(targetUri, "DROP ROLE supabase_admin");
      }
    },
  ));

test("does not touch tables that belong to an extension", () =>
  withDatabasePair(
    "CREATE EXTENSION pg_stat_statements; CREATE TABLE t (id int);",
    async ({ copy, targetUri }) => {
      const job = await copy();
      assert.equal(job.status, "completed", job.error);
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM pg_class WHERE relname = 'pg_stat_statements'"), 0);
      assert.match(leftOut(job), /extension pg_stat_statements/);
    },
  ));

test("installs an extension that only a function body uses", () =>
  withDatabasePair(
    `CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto SCHEMA extensions; CREATE TABLE t (id int);
     CREATE FUNCTION hashed(text) RETURNS text LANGUAGE sql AS $$ SELECT encode(extensions.digest($1, 'sha256'), 'hex') $$;`,
    async ({ copy, targetUri }) => {
      assertCompleted(await copy());
      assert.match(String(await scalar(targetUri, "SELECT hashed('a')")), /^ca978112/);
    },
  ));

test("finds an extension that the target keeps in another schema", () =>
  withDatabasePair(
    `CREATE EXTENSION "uuid-ossp"; CREATE EXTENSION citext;
     CREATE TABLE t (id uuid DEFAULT uuid_generate_v4(), e citext); INSERT INTO t (e) VALUES ('A');
     CREATE VIEW v AS SELECT e, uuid_generate_v4() AS fresh FROM t WHERE e = 'a';`,
    async ({ copy, targetUri }) => {
      await execute(targetUri, `CREATE SCHEMA extensions; CREATE EXTENSION "uuid-ossp" SCHEMA extensions; CREATE EXTENSION citext SCHEMA extensions;`);
      assertCompleted(await copy());
      assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM v"), 1);
    },
  ));

test("never drops a target table to make room for a view", () =>
  withDatabasePair("CREATE TABLE t (id int); CREATE VIEW v AS SELECT * FROM t;", async ({ copy, targetUri }) => {
    await execute(targetUri, "CREATE TABLE v (id int); INSERT INTO v VALUES (1)");
    const job = await copy();
    assert.equal(job.status, "completed", job.error);
    assert.match(leftOut(job), /view v: /);
    assert.equal(await scalar(targetUri, "SELECT count(*)::int FROM v"), 1);
  }));

test("lists the views and functions a copy would replace", () =>
  withDatabasePair(
    `CREATE SCHEMA audit; CREATE TABLE audit.log (id int); CREATE TABLE t (id int);
     CREATE VIEW v AS SELECT * FROM t; CREATE FUNCTION f(int) RETURNS int LANGUAGE sql AS 'SELECT 1';`,
    async ({ sourceUri, targetUri, copy }) => {
      assert.deepEqual(await findReplacedObjects(sourceUri, targetUri), { tables: [], definitions: [], lost: [] });
      await copy();
      await execute(targetUri, "CREATE FUNCTION f(text) RETURNS int LANGUAGE sql AS 'SELECT 1'; CREATE VIEW kept AS SELECT 1;");
      assert.deepEqual(await findReplacedObjects(sourceUri, targetUri), {
        tables: ["t", "audit.log"],
        definitions: ["view v", "function f(integer)"],
        lost: [],
      });
      assert.deepEqual(await findReplacedObjects(sourceUri, targetUri, ["audit.log"]), { tables: ["audit.log"], definitions: [], lost: [] });
    },
  ));

test("exports every schema, and a partitioned table as one file", () =>
  withDatabasePair(`${PARTITIONED} CREATE SCHEMA audit; CREATE TABLE audit.log (id int); INSERT INTO audit.log VALUES (1);`, async ({ sourceUri }) => {
    const files = await collectExport((archive) => runDownload(sourceUri, archive));
    assert.deepEqual(Object.keys(files).sort(), ["audit.log.json", "events.json", "notes.json"]);
    assert.equal((files["events.json"] as unknown[]).length, 3);
    const some = await collectExport((archive) => runDownload(sourceUri, archive, ["events_2025", "audit.log"]));
    assert.deepEqual(Object.keys(some).sort(), ["audit.log.json", "events_2025.json"]);
  }));
