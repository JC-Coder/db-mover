import { execute as executePostgres, withDatabasePair } from "./postgresHarness";
import { dropConnections, withMysqlDatabasePair } from "./mysqlHarness";
import { killCursors, readRaw, withMongoDatabasePair } from "./mongoHarness";
import { everyType } from "./mongoValues";
import { collectExport } from "./collectExport";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "crypto";
import { BSON, Document } from "mongodb";
import { Writable } from "stream";
import { setTimeout } from "timers/promises";
import { mongoAdapter } from "../src/databases/mongo";
import { mysqlAdapter } from "../src/databases/mysql";
import { postgresAdapter } from "../src/databases/postgres";
import { runDownload as exportMongo } from "../src/databases/mongo/download";
import { runDownload as exportMysql } from "../src/databases/mysql/download";
import { runDownload as exportPostgres } from "../src/databases/postgres/download";

test("postgres export keeps full date and time values", () =>
  withDatabasePair(
    `CREATE TABLE t (tz timestamptz, plain timestamp, day date, forever timestamptz, many timestamptz[], days date[], nothing timestamp);
     INSERT INTO t VALUES ('2026-01-01 02:00:00.123456+02', '2026-01-01 00:00:00.654321', '2026-03-04', 'infinity',
       ARRAY['2026-01-01 00:00:00.000001+00'::timestamptz, NULL], ARRAY['2026-03-04'::date], NULL);`,
    async ({ sourceUri }) => {
      const files = await collectExport((archive) => exportPostgres(sourceUri, archive));
      assert.deepEqual(files["t.json"], [{
        tz: "2026-01-01T00:00:00.123456+00:00",
        plain: "2026-01-01T00:00:00.654321",
        day: "2026-03-04",
        forever: "infinity",
        many: ["2026-01-01T00:00:00.000001+00:00", null],
        days: ["2026-03-04"],
        nothing: null,
      }]);
    },
  ));

test("mysql export keeps full dates, times and large integers", () =>
  withMysqlDatabasePair(
    `SET SESSION sql_mode = ''; SET time_zone = '+00:00';
     CREATE TABLE t (ts timestamp(6) NULL, dt datetime(6), day date, zero date, big bigint, small bigint, nothing datetime);
     INSERT INTO t VALUES ('2026-01-01 00:00:00.123456', '2026-01-01 00:00:00.654321', '2026-03-04', '0000-00-00', 9223372036854775807, 5, NULL);`,
    async ({ sourceUri }) => {
      const files = await collectExport((archive) => exportMysql(sourceUri, archive));
      assert.deepEqual(files["t.json"], [{
        ts: "2026-01-01T00:00:00.123456+00:00",
        dt: "2026-01-01T00:00:00.654321",
        day: "2026-03-04",
        zero: "0000-00-00",
        big: "9223372036854775807",
        small: 5,
        nothing: null,
      }]);
    },
  ));

/** A sink that pauses on its first write until `interrupt` has run, so the export is mid-table. */
const interruptedSink = (interrupt: () => Promise<unknown>): Writable => {
  let interrupted = false;
  return new Writable({
    write(_chunk, _encoding, callback) {
      if (interrupted) return callback();
      interrupted = true;
      interrupt().then(() => callback(), callback);
    },
  });
};

test("mysql export fails when the database drops the connection", () =>
  withMysqlDatabasePair(
    `CREATE TABLE t (id int, v mediumblob);
     INSERT INTO t WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 40)
       SELECT n, RANDOM_BYTES(1000) FROM seq;
     INSERT INTO t SELECT id, REPEAT(v, 700) FROM t;`,
    async ({ sourceUri }) => {
      const sink = interruptedSink(() => dropConnections(sourceUri));
      await assert.rejects(mysqlAdapter.runDownload("export", sourceUri, sink));
    },
  ));

test("postgres export fails when the database drops the connection", () =>
  withDatabasePair(
    "CREATE TABLE t (v text); INSERT INTO t SELECT repeat(md5(g::text), 300) FROM generate_series(1, 8000) g;",
    async ({ sourceUri }) => {
      const sink = interruptedSink(() =>
        executePostgres(
          sourceUri,
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
        ),
      );
      await assert.rejects(postgresAdapter.runDownload("export", sourceUri, sink));
    },
  ));

test("mongodb export can be read back without changing any value", () =>
  withMongoDatabasePair(async ({ source, target, sourceUri }) => {
    await source.collection("t").insertOne(everyType());
    const files = await collectExport((archive) => exportMongo(sourceUri, archive));
    const documents = files[`${source.databaseName}/t.json`] as Document[];
    await target.collection("t").insertMany(BSON.EJSON.deserialize(documents, { relaxed: false }) as Document[]);
    assert.deepEqual(await readRaw(target, "t"), await readRaw(source, "t"));
  }));

test("mongodb export fails when the database drops its cursor", () =>
  withMongoDatabasePair(async ({ source, sourceUri }) => {
    await source.collection("t").insertMany(Array.from({ length: 1500 }, () => ({ v: randomBytes(30000) })));
    const sink = interruptedSink(async () => {
      // The archive writes a file's header before it starts reading the collection.
      while ((await killCursors(source)) === 0) await setTimeout(20);
    });
    await assert.rejects(mongoAdapter.runDownload("export", sourceUri, sink));
  }));
