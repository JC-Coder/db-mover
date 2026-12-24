import { IMongoDatabasePair, readRaw, withMongoDatabasePair } from "./mongoHarness";
import { everyType } from "./mongoValues";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Db, Document } from "mongodb";
import { Job } from "../src/lib/jobManager";

const numbered = (count: number, from = 0): Document[] =>
  Array.from({ length: count }, (_, i) => ({ _id: (from + i) as never, n: from + i }));

const assertCompleted = (job: Job) =>
  assert.equal(job.status, "completed", job.error ?? job.logs.join("\n"));

const optionsOf = async (db: Db, name: string): Promise<Document> => {
  const [info] = await db.listCollections({ name }, { nameOnly: false }).toArray();
  return { type: info?.type, options: (info as { options?: Document } | undefined)?.options };
};

const indexesOf = async (db: Db, name: string): Promise<Document[]> => {
  const indexes = await db.collection(name).listIndexes().toArray();
  return indexes.sort((a, b) => a.name.localeCompare(b.name));
};

test("mongodb: copies every value exactly as stored", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("t").insertOne(everyType());
    assertCompleted(await copy());
    assert.deepEqual(await readRaw(target, "t"), await readRaw(source, "t"));
  }));

test("mongodb: copies more documents than fit in one batch", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("t").insertMany(numbered(3500));
    const job = await copy();
    assertCompleted(job);
    assert.equal(await target.collection("t").countDocuments(), 3500);
    assert.equal(job.stats.documents, 3500);
  }));

test("mongodb: fails the job when the target rejects documents, and copies the rest", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("a_bad").insertMany(numbered(1200));
    await source.collection("b_good").insertMany(numbered(3));
    await target.createCollection("a_bad", { validator: { n: { $lt: 10 } } });
    const job = await copy();
    assert.equal(job.status, "failed");
    assert.match(job.error ?? "", /a_bad: 1190 documents/);
    assert.equal(job.stats.documents, 13);
    assert.equal(await target.collection("b_good").countDocuments(), 3);
  }));

test("mongodb: a document already on the target does not hide other rejected ones", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("t").insertMany([{ _id: 1 as never, n: 1 }, { _id: 2 as never, n: 2 }]);
    await target.createCollection("t", { validator: { n: 1 } });
    await target.collection("t").insertOne({ _id: 1 as never, n: 1 });
    assert.equal((await copy()).status, "failed");
  }));

test("mongodb: fails the job when a unique index on the target rejects a document", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("t").insertOne({ _id: 1 as never, email: "a" });
    await target.collection("t").createIndex({ email: 1 }, { unique: true });
    await target.collection("t").insertOne({ _id: 2 as never, email: "a" });
    const job = await copy();
    assert.equal(job.status, "failed");
    assert.match(job.error ?? "", /email_1/);
  }));

test("mongodb: leaves documents that already exist on the target and says so", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("t").insertMany(numbered(5));
    await target.collection("t").insertOne({ _id: 0 as never, n: "target" });
    const job = await copy();
    assertCompleted(job);
    assert.equal(job.stats.documents, 4);
    assert.equal((await target.collection("t").findOne({ _id: 0 as never }))?.n, "target");
    assert.ok(job.logs.some((log) => /^Warning: 1 document.* t /.test(log)), job.logs.join("\n"));
  }));

test("mongodb: copies indexes", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    const t = source.collection("t");
    await t.insertOne({ email: "a", at: new Date(), body: "hello", place: { type: "Point", coordinates: [1, 2] } });
    await t.createIndex({ email: 1, at: -1 }, { unique: true, name: "custom" });
    await t.createIndex({ at: 1 }, { expireAfterSeconds: 31536000 });
    await t.createIndex({ n: 1 }, { partialFilterExpression: { n: { $gt: 5 } } });
    await t.createIndex({ s: 1 }, { sparse: true, collation: { locale: "fr", strength: 2 } });
    await t.createIndex({ title: "text", body: "text" }, { weights: { title: 3 }, default_language: "french" });
    await t.createIndex({ place: "2dsphere" });
    await t.createIndex({ "meta.$**": 1 });
    await t.createIndex({ h: "hashed" }, { hidden: true });
    assertCompleted(await copy());
    assert.deepEqual(await indexesOf(target, "t"), await indexesOf(source, "t"));
  }));

test("mongodb: warns about an index that the target cannot build, and creates the others", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("t").insertOne({ _id: 1 as never, a: 1, b: 1 });
    await source.collection("t").createIndex({ a: 1 }, { unique: true });
    await source.collection("t").createIndex({ b: 1 });
    await target.collection("t").insertMany([{ a: 7 }, { a: 7 }]);
    const job = await copy();
    assertCompleted(job);
    assert.ok(job.logs.some((log) => /^Warning: .*a_1/.test(log)), job.logs.join("\n"));
    assert.deepEqual((await indexesOf(target, "t")).map(({ name }) => name), ["_id_", "b_1"]);
  }));

test("mongodb: keeps collection settings", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.createCollection("capped", { capped: true, size: 8192, max: 50 });
    await source.createCollection("collated", { collation: { locale: "en", strength: 2 } });
    await source.createCollection("clustered", { clusteredIndex: { key: { _id: 1 }, unique: true } });
    await source.createCollection("series", { timeseries: { timeField: "at", metaField: "m", granularity: "minutes" }, expireAfterSeconds: 31536000 });
    await source.createCollection("empty");
    await source.collection("capped").insertMany(numbered(60));
    await source.collection("collated").createIndex({ name: 1 });
    await source.collection("series").insertMany([{ at: new Date(), m: 1, v: 1 }, { at: new Date(), m: 1, v: 2 }]);
    const job = await copy();
    assertCompleted(job);
    assert.ok(!job.logs.some((log) => log.startsWith("Warning")), job.logs.join("\n"));
    for (const name of ["capped", "collated", "clustered", "series", "empty"]) {
      assert.deepEqual(await optionsOf(target, name), await optionsOf(source, name), name);
      assert.deepEqual(await indexesOf(target, name), await indexesOf(source, name), name);
    }
    assert.deepEqual(await readRaw(target, "capped"), await readRaw(source, "capped"));
    // MongoDB itself returns time-series fields in no fixed order, so raw bytes would differ.
    const readSeries = (db: Db) => db.collection("series").find().sort({ v: 1 }).toArray();
    assert.deepEqual(await readSeries(target), await readSeries(source));
  }));

test("mongodb: copies documents that are older than their collection's validation rule", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("t").insertOne({ old: true });
    await source.command({ collMod: "t", validator: { n: { $exists: true } } });
    assertCompleted(await copy());
    assert.deepEqual(await optionsOf(target, "t"), await optionsOf(source, "t"));
    assert.equal(await target.collection("t").countDocuments(), 1);
  }));

test("mongodb: copies views as views", () =>
  withMongoDatabasePair(async ({ source, target, copy }) => {
    await source.collection("people").insertMany(numbered(5));
    await source.createCollection("a_view", { viewOn: "people", pipeline: [{ $match: { n: { $lt: 2 } } }] });
    const job = await copy();
    assertCompleted(job);
    assert.equal(job.stats.documents, 5);
    assert.deepEqual(await optionsOf(target, "a_view"), await optionsOf(source, "a_view"));
    assert.equal(await target.collection("a_view").countDocuments(), 2);
  }));

test("mongodb: copies only the selected collections", () =>
  withMongoDatabasePair(async ({ source, target, copy }: IMongoDatabasePair) => {
    await source.collection("wanted").insertMany(numbered(2));
    await source.collection("other").insertMany(numbered(2));
    assertCompleted(await copy([`${source.databaseName}.wanted`]));
    assert.deepEqual((await target.listCollections().toArray()).map(({ name }) => name), ["wanted"]);
    assert.equal((await copy(["missing"])).status, "failed");
  }));
