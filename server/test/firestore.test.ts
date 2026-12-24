import { collectExport } from "./collectExport";
import { FIRESTORE_HOST, withFirestorePair } from "./firestoreHarness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runDownload } from "../src/databases/firebase/download";

const options = { skip: FIRESTORE_HOST ? false : "set TEST_FIRESTORE_HOST to run" };

test("firestore: copies subcollections whose parent document does not exist", options, () =>
  withFirestorePair(async ({ source, target, copy }) => {
    await source.doc("users/ghost/orders/1").set({ total: 5 });
    await source.doc("users/ghost/orders/gone/items/1").set({ n: 1 });
    await source.doc("users/real").set({ name: "a" });
    await source.doc("users/real/orders/1").set({ total: 6 });
    const job = await copy();
    assert.equal(job.status, "completed", job.error);
    assert.equal((await target.doc("users/ghost/orders/1").get()).get("total"), 5);
    assert.equal((await target.doc("users/ghost/orders/gone/items/1").get()).get("n"), 1);
    assert.equal((await target.doc("users/ghost").get()).exists, false);
    assert.equal(job.stats.documents, 4);
  }));

test("firestore: copies more documents than fit in one page", options, () =>
  withFirestorePair(async ({ source, target, copy }) => {
    const writer = source.bulkWriter();
    for (let i = 0; i < 250; i += 1) void writer.set(source.doc(`t/${i}`), { i });
    await writer.close();
    const job = await copy();
    assert.equal(job.stats.documents, 250);
    assert.equal((await target.collection("t").count().get()).data().count, 250);
  }));

test("firestore: points document references at the target project", options, () =>
  withFirestorePair(async ({ source, target, copy }) => {
    await source.doc("posts/1").set({ author: source.doc("users/1"), more: [{ by: source.doc("users/2") }] });
    const job = await copy();
    assert.equal(job.status, "completed", job.error ?? job.logs.join("\n"));
    // Reading a reference drops its project, so only a query shows where it points.
    const posts = target.collection("posts");
    const byAuthor = await posts.where("author", "==", target.doc("users/1")).get();
    const byNested = await posts.where("more", "array-contains", { by: target.doc("users/2") }).get();
    assert.deepEqual([byAuthor.size, byNested.size], [1, 1]);
  }));

test("firestore: fails the job when documents cannot be written, and copies the rest", options, () =>
  withFirestorePair(async ({ source, target, copy, refuseWrites }) => {
    await source.doc("a/1").set({ v: 1 });
    await source.doc("a/2").set({ v: 2 });
    const job = await refuseWrites("a/2", () => copy());
    assert.equal(job.status, "failed");
    assert.match(job.error ?? "", /1 .*a\/2/);
    assert.equal(job.stats.documents, 1);
    assert.equal((await target.doc("a/1").get()).get("v"), 1);
  }));

test("firestore export includes subcollections whose parent document does not exist", options, () =>
  withFirestorePair(async ({ source, sourceCredential }) => {
    await source.doc("users/ghost/orders/1").set({ total: 5 });
    const files = await collectExport((archive) => runDownload("", sourceCredential, "firestore", archive));
    assert.deepEqual(files["users_ghost_orders.json"], [{ id: "1", data: { total: 5 } }]);
  }));
