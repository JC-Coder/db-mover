import {
  CollectionReference,
  DocumentData,
  DocumentSnapshot,
  Firestore,
  GrpcStatus,
} from "firebase-admin/firestore";
import { unlessAborted } from "../../lib/abort";
import { addLog, failJob, getCancelSignal, updateJob } from "../../lib/jobManager";
import { assertDatabaseAccess } from "./connection";
import { readCollection, retargetReferences, selectRootCollections } from "./firestore";
import { FirebaseMode, IInitializeApp, initializer } from "./helper";
import { Database } from "firebase-admin/database";
import { ServiceAccount } from "firebase-admin";

async function migrateDatabase(
  sourceDb: Database,
  targetDb: Database,
  jobId: string,
  selectedObjects?: string[],
) {
  const selectedSet = selectedObjects && selectedObjects.length > 0 ? new Set(selectedObjects) : null;
  if (selectedSet) {
    addLog(jobId, `Selective RTDB migration enabled (${selectedSet.size} paths selected)`);
  }

  const signal = getCancelSignal(jobId);
  const BATCH_SIZE = 100;
  let lastKey: string | null = null;
  let total = 0;

  while (true) {
    let query = sourceDb.ref("/").orderByKey().limitToFirst(BATCH_SIZE);

    if (lastKey) {
      query = sourceDb
        .ref("/")
        .orderByKey()
        .startAfter(lastKey)
        .limitToFirst(BATCH_SIZE);
    }

    const snap = await unlessAborted(query.once("value"), signal);
    if (!snap.exists()) break;

    const updates: Record<string, any> = {};
    let count = 0;

    snap.forEach((child: any) => {
      // Only advance the cursor on a real key; a null one would restart paging.
      if (child.key) lastKey = child.key;
      if (selectedSet && !selectedSet.has(child.key)) {
        return;
      }
      updates[`/${child.key}`] = child.val();
      count++;
      addLog(
        jobId,
        `Processing [${sourceDb.app.name}.${child.key}] -> [${targetDb.app.name}.${child.key}]`,
      );
    });

    if (Object.keys(updates).length > 0) {
      await unlessAborted(targetDb.ref("/").update(updates), signal);
    }

    total += count;
    addLog(jobId, `Migrated batch of ${count} nodes (total: ${total})`);
    updateJob(jobId, {
      stats: {
        collections: 1,
        documents: total,
      },
    });

    if (snap.numChildren() < BATCH_SIZE) break;
  }

  if (selectedSet && total === 0) {
    throw new Error(
      "None of the selected paths exist in the source database. Re-open the selection and choose paths from this source.",
    );
  }
}

const MAX_WRITE_ATTEMPTS = 5;
const MAX_LOGGED_FAILURES = 10;
const TEMPORARY_ERRORS = [
  GrpcStatus.ABORTED,
  GrpcStatus.DEADLINE_EXCEEDED,
  GrpcStatus.INTERNAL,
  GrpcStatus.RESOURCE_EXHAUSTED,
  GrpcStatus.UNAVAILABLE,
];

async function migrateFirestore(
  sourceFirestore: Firestore,
  targetFirestore: Firestore,
  jobId: string,
  selectedObjects?: string[],
) {
  const signal = getCancelSignal(jobId);
  const collections = await unlessAborted(selectRootCollections(sourceFirestore, selectedObjects), signal);
  if (selectedObjects?.length) {
    addLog(jobId, `Selective Firestore migration enabled (${collections.length} collections selected)`);
  }

  const writer = targetFirestore.bulkWriter();
  writer.onWriteError(
    (error) => TEMPORARY_ERRORS.includes(error.code) && error.failedAttempts < MAX_WRITE_ATTEMPTS,
  );

  let collectionsCopied = 0;
  let documentsCopied = 0;
  let documentsFailed = 0;
  let firstFailure = "";

  const copyDocument = async (document: DocumentSnapshot): Promise<void> => {
    try {
      const data = retargetReferences(document.data(), targetFirestore) as DocumentData;
      await writer.set(targetFirestore.doc(document.ref.path), data);
      documentsCopied += 1;
    } catch (error) {
      const failure = `${document.ref.path}: ${error instanceof Error ? error.message : String(error)}`;
      if (documentsFailed === 0) firstFailure = failure;
      if (documentsFailed < MAX_LOGGED_FAILURES) addLog(jobId, `Error writing document ${failure}`);
      documentsFailed += 1;
    }
  };

  const copyCollection = async (collection: CollectionReference): Promise<void> => {
    for await (const { documents, subcollections } of readCollection(collection, signal)) {
      const writes = documents.map(copyDocument);
      await writer.flush();
      await Promise.all(writes);
      updateJob(jobId, { stats: { collections: collectionsCopied, documents: documentsCopied } });
      for (const subcollection of subcollections) await copyCollection(subcollection);
    }
  };

  try {
    for (const collection of collections) {
      addLog(
        jobId,
        `Processing [${sourceFirestore.databaseId}.${collection.id}] -> [${targetFirestore.databaseId}.${collection.id}]`,
      );
      await copyCollection(collection);
      collectionsCopied += 1;
      updateJob(jobId, {
        progress: (collectionsCopied / collections.length) * 100,
        stats: { collections: collectionsCopied, documents: documentsCopied },
      });
      addLog(jobId, `Finished ${collection.id} (${collectionsCopied}/${collections.length})`);
    }
  } finally {
    await writer.close();
  }

  addLog(jobId, `Copied ${documentsCopied} documents.`);
  if (documentsFailed > 0) {
    throw new Error(`${documentsFailed} documents could not be written. First failure: ${firstFailure}`);
  }
}

export const runCopyMigration = async (
  jobId: string,
  sourceUri: string,
  targetUri: string,
  sourceCredent: ServiceAccount,
  targetCredent: ServiceAccount,
  type: string,
  selectedObjects?: string[],
) => {
  let sourceClient: IInitializeApp | null = null;
  let targetClient: IInitializeApp | null = null;

  try {
    updateJob(jobId, { status: "running", progress: 0 });
    addLog(jobId, "Starting migration...");

    // 1. Connect
    if (type === "rtdb") {
      addLog(jobId, "Connecting to source database...");
      await assertDatabaseAccess(sourceUri, sourceCredent);
      sourceClient = initializer({
        url: sourceUri,
        type: type as FirebaseMode,
        credential: sourceCredent,
        name: `source_app-${Date.now()}`,
      });
      sourceClient.database?.goOnline();
      const sourceDb = sourceClient.database;
      if (!sourceDb) throw new Error("DB not initialized");
      addLog(jobId, "Connected to source.");
      addLog(jobId, "Connecting to target database...");
      await assertDatabaseAccess(targetUri, targetCredent);
      targetClient = initializer({
        url: targetUri,
        type: type as FirebaseMode,
        credential: targetCredent,
        name: `target_app-${Date.now()}`,
      });
      targetClient.database?.goOnline();
      const targetDb = targetClient.database;
      if (!targetDb) throw new Error("DB not initialized");
      addLog(jobId, "Connected to target.");
      await migrateDatabase(sourceDb, targetDb, jobId, selectedObjects);
      addLog(jobId, "Migration completed successfully!");
      updateJob(jobId, { status: "completed", progress: 100 });
    } else {
      addLog(jobId, "Connecting to source database...");
      sourceClient = initializer({
        url: sourceUri,
        type: type as FirebaseMode,
        credential: sourceCredent,
        name: `source_app-${Date.now()}`,
      });
      const sourceFirestore = sourceClient.firestore;
      if (!sourceFirestore) throw new Error("DB not initialized");
      addLog(jobId, "Connected to source.");
      addLog(jobId, "Connecting to target database...");
      targetClient = initializer({
        url: targetUri,
        type: type as FirebaseMode,
        credential: targetCredent,
        name: `target_app-${Date.now()}`,
      });
      const targetFirestore = targetClient.firestore;
      if (!targetFirestore) throw new Error("DB not initialized");
      addLog(jobId, "Connected to target.");
      await migrateFirestore(sourceFirestore, targetFirestore, jobId, selectedObjects);
      addLog(jobId, "Migration completed successfully!");
      updateJob(jobId, { status: "completed", progress: 100 });
    }
  } catch (error: unknown) {
    failJob(jobId, error);
  } finally {
    if (sourceClient) {
      if (sourceClient.database) sourceClient.database.goOffline();
      else if (sourceClient.firestore) sourceClient.firestore.terminate();
    }
    if (targetClient) {
      if (targetClient.database) targetClient.database.goOffline();
      else if (targetClient.firestore) targetClient.firestore.terminate();
    }
  }
};
