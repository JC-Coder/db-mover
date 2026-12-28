import { ServiceAccount } from "firebase-admin/app";
import { CollectionReference } from "firebase-admin/firestore";
import archiver from "archiver";
import { unlessAborted } from "../../lib/abort";
import { assertDatabaseAccess } from "./connection";
import { finalizeArchive } from "../../lib/archive";
import { readCollection, selectRootCollections } from "./firestore";
import { FirebaseMode, IInitializeApp, initializer } from "./helper";
import { logError } from "../../lib/logError";

export const runDownload = async (
  sourceUri: string,
  credent: ServiceAccount,
  type: string,
  archive: archiver.Archiver,
  selectedObjects?: string[],
  signal?: AbortSignal,
) => {
  // An unrecognised mode used to initialise neither client, and the download then
  // returned without finalising the archive, leaving the job running forever.
  if (type !== "rtdb" && type !== "firestore") {
    throw new Error(`Unsupported Firebase mode "${type}". Expected "rtdb" or "firestore".`);
  }

  if (type === "rtdb") await assertDatabaseAccess(sourceUri, credent);

  const client = initializer({
    url: sourceUri,
    credential: credent,
    type: type as FirebaseMode,
    name: `firebaseDefault${Date.now()}`,
  });

  try {
    if (type === "rtdb") {
      await downloadRealTimeDatabase(client, archive, selectedObjects, signal);
    } else {
      await downloadFirestore(client, archive, selectedObjects, signal);
    }
  } catch (error) {
    logError("Error during download", error);
    throw error;
  } finally {
    if (type === "rtdb") {
      await client.database?.app.delete();
    } else {
      await client.firestore?.terminate();
    }
  }
};

const downloadRealTimeDatabase = async (
  client: IInitializeApp,
  archive: archiver.Archiver,
  selectedObjects?: string[],
  signal?: AbortSignal,
) => {
  if (!client || !client.database) {
    throw new Error("Realtime Database client was not initialised.");
  }
  const dataBase = client.database;
  const rootRef = dataBase.ref("/");
  const selectedSet = selectedObjects && selectedObjects.length > 0 ? new Set(selectedObjects) : null;

  let lastKey: string | null = null;
  let exported = 0;
  const BATCH_SIZE = 500;

  while (true) {
    let query = rootRef.orderByKey().limitToFirst(BATCH_SIZE);
    if (lastKey) {
      query = query.startAfter(lastKey);
    }

    const snapshot = await unlessAborted(query.once("value"), signal);
    if (!snapshot.exists()) break;

    snapshot.forEach((child) => {
      const key = child.key;
      const data = child.val();
      if (key) {
        // Only advance the cursor on a real key; a null one would restart paging.
        lastKey = key;
        if (selectedSet && !selectedSet.has(key)) return;
        archive.append(JSON.stringify({ [key]: data }), {
          name: `${key}.json`,
        });
        exported++;
      }
    });

    if (snapshot.numChildren() < BATCH_SIZE) break;
  }

  if (selectedSet && exported === 0) {
    throw new Error(
      "None of the selected paths exist in the source database. Re-open the selection and choose paths from this source.",
    );
  }

  await finalizeArchive(archive);
};

const downloadFirestore = async (
  client: IInitializeApp,
  archive: archiver.Archiver,
  selectedObjects?: string[],
  signal?: AbortSignal,
) => {
  const firestore = client.firestore;
  if (!firestore) {
    throw new Error("Firestore client was not initialised.");
  }

  const downloadCollection = async (collection: CollectionReference): Promise<void> => {
    const rows: Array<{ id: string; data: unknown }> = [];
    for await (const { documents, subcollections } of readCollection(collection, signal)) {
      rows.push(...documents.map((document) => ({ id: document.id, data: document.data() })));
      for (const subcollection of subcollections) await downloadCollection(subcollection);
    }
    if (rows.length > 0) {
      archive.append(JSON.stringify(rows), { name: `${collection.path.replace(/\//g, "_")}.json` });
    }
  };

  for (const collection of await unlessAborted(selectRootCollections(firestore, selectedObjects), signal)) {
    await downloadCollection(collection);
  }

  await finalizeArchive(archive);
};
