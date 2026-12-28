import "./env";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout } from "timers/promises";
import { PassThrough } from "stream";
import Redis from "ioredis";
import { redisAdapter } from "../src/databases/redis";
import { verifyConnection } from "../src/databases/redis/connection";
import { runCopyMigration } from "../src/databases/redis/migration";
import { cancelJob, createJob, Job } from "../src/lib/jobManager";
import { startProxy } from "./proxy";

const SOURCE_SERVER = process.env.TEST_REDIS_SOURCE_URL || "redis://127.0.0.1:6389";
const TARGET_SERVER = process.env.TEST_REDIS_TARGET_URL || "redis://127.0.0.1:6390";
// Redis has no named databases. The seeded fixtures live in database 0.
const DATABASE = 15;
const sourceUri = `${SOURCE_SERVER}/${DATABASE}`;
const targetUri = `${TARGET_SERVER}/${DATABASE}`;

const copy = async (from: string, to: string, selectedObjects?: string[]): Promise<Job> => {
  const job = createJob("copy", "redis");
  await runCopyMigration(job.id, from, to, selectedObjects);
  return job;
};

const withRedisPair = async (use: (source: Redis, target: Redis) => Promise<void>) => {
  const source = new Redis(sourceUri);
  const target = new Redis(targetUri);
  try {
    await source.flushdb();
    await target.flushdb();
    await use(source, target);
  } finally {
    await source.flushdb();
    await target.flushdb();
    source.disconnect();
    target.disconnect();
  }
};

const fill = async (redis: Redis, count: number, size: number) => {
  const pipeline = redis.pipeline();
  for (let i = 0; i < count; i += 1) pipeline.set(`big:${i}`, randomBytes(size));
  await pipeline.exec();
};

test("redis: copies every type, expiry and binary name", () =>
  withRedisPair(async (source, target) => {
    const binaryKey = Buffer.from([0xff, 0xfe, 0x01]);
    await source.set(binaryKey, Buffer.from([0, 0xff]));
    await source.set("string", "é");
    await source.set("expiring", "v", "PX", 500000);
    await source.hset("hash", { a: "1" });
    await source.rpush("list", "a", "b");
    await source.sadd("set", "a");
    await source.zadd("zset", 1.5, "a");
    await source.xadd("stream", "1-1", "a", "b");
    const job = await copy(sourceUri, targetUri);
    assert.equal(job.status, "completed", job.error);
    assert.equal(job.stats.keys, 8);
    assert.equal(await target.dbsize(), 8);
    for (const key of ["string", "expiring", "hash", "list", "set", "zset", "stream", binaryKey]) {
      assert.deepEqual(await target.dumpBuffer(key), await source.dumpBuffer(key), String(key));
    }
    assert.ok((await target.pttl("expiring")) > 400000);
    assert.equal(await target.pttl("string"), -1);
  }));

test("redis: fails the job when the target refuses keys, and copies the rest", () =>
  withRedisPair(async (source, target) => {
    await source.mset("ok:1", "a", "ok:2", "b", "no:1", "c");
    await target.call("ACL", "SETUSER", "dbmover_limited", "on", ">pw", "~ok:*", "+@all");
    try {
      const job = await copy(sourceUri, targetUri.replace("redis://", "redis://dbmover_limited:pw@"));
      assert.equal(job.status, "failed");
      assert.match(job.error ?? "", /1 .*NOPERM/);
      assert.equal(job.stats.keys, 2);
      assert.equal(await target.get("ok:2"), "b");
    } finally {
      await target.call("ACL", "DELUSER", "dbmover_limited");
    }
  }));

test("redis: copies only the selected key groups", () =>
  withRedisPair(async (source, target) => {
    await source.mset("a:1", "1", "b:1", "1", "plain", "1");
    assert.equal((await copy(sourceUri, targetUri, ["a", "ungrouped"])).status, "completed");
    assert.deepEqual((await target.keys("*")).sort(), ["a:1", "plain"]);
    assert.equal((await copy(sourceUri, targetUri, ["missing"])).status, "failed");
  }));

test("redis: fails with the reason when a server cannot be reached or refuses the password", async () => {
  const unreachable = await copy("redis://127.0.0.1:1", targetUri);
  assert.equal(unreachable.status, "failed");
  assert.match(unreachable.error ?? "", /ECONNREFUSED/);
  const refused = await copy(sourceUri.replace("redis://", "redis://nobody:wrong@"), targetUri);
  assert.equal(refused.status, "failed");
  assert.match(refused.error ?? "", /WRONGPASS/);
});

test("redis: fails the copy when the source goes away for good", { timeout: 30000 }, () =>
  withRedisPair(async (source) => {
    await fill(source, 5000, 1000);
    const proxy = await startProxy(Number(new URL(sourceUri).port), 1_000_000);
    try {
      const job = await copy(`redis://127.0.0.1:${proxy.port}/${DATABASE}`, targetUri);
      assert.equal(job.status, "failed");
    } finally {
      proxy.close();
    }
  }));

test("redis: fails the export when the source goes away for good", { timeout: 30000 }, () =>
  withRedisPair(async (source) => {
    await fill(source, 5000, 1000);
    const proxy = await startProxy(Number(new URL(sourceUri).port), 1_000_000);
    const sink = new PassThrough().resume();
    try {
      const uri = `redis://127.0.0.1:${proxy.port}/${DATABASE}`;
      await assert.rejects(redisAdapter.runDownload(createJob("download", "redis").id, uri, sink));
    } finally {
      proxy.close();
    }
  }));

test("redis: exports every key and finishes", () =>
  withRedisPair(async (source) => {
    await fill(source, 300, 10);
    const sink = new PassThrough().resume();
    const job = createJob("download", "redis");
    const finished = once(sink, "end");
    await redisAdapter.runDownload(job.id, sourceUri, sink);
    await finished;
    assert.equal(job.stats.keys, 300);
  }));

test("redis: a failed connection check does not keep reconnecting", async () => {
  const proxy = await startProxy(1, 0);
  try {
    await assert.rejects(verifyConnection(`redis://127.0.0.1:${proxy.port}`));
    const attempts = proxy.connections();
    await setTimeout(1500);
    assert.equal(proxy.connections(), attempts);
  } finally {
    proxy.close();
  }
});

test("redis: a cancelled copy stops before the end", () =>
  withRedisPair(async (source, target) => {
    await fill(source, 2000, 10);
    const job = createJob("copy", "redis");
    job.emitter.on("update", () => {
      if (job.stats.keys) cancelJob(job);
    });
    await runCopyMigration(job.id, sourceUri, targetUri);
    assert.equal(job.status, "cancelled", job.logs.join("\n"));
    assert.ok((await target.dbsize()) < 2000);
  }));
