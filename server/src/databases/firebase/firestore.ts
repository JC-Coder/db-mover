import {
  CollectionReference,
  DocumentReference,
  DocumentSnapshot,
  Firestore,
} from "firebase-admin/firestore";
import { unlessAborted } from "../../lib/abort";

const PAGE_SIZE = 100;

export interface IFirestorePage {
  documents: DocumentSnapshot[];
  subcollections: CollectionReference[];
}

/**
 * Reads a collection page by page. A document that was deleted, or never created, can still have
 * subcollections. Queries leave it out, so the pages follow the listing instead.
 */
export async function* readCollection(
  collection: CollectionReference,
  signal?: AbortSignal,
): AsyncGenerator<IFirestorePage> {
  const references = await unlessAborted(collection.listDocuments(), signal);
  for (let start = 0; start < references.length; start += PAGE_SIZE) {
    signal?.throwIfAborted();
    const page = references.slice(start, start + PAGE_SIZE);
    const [snapshots, subcollections] = await unlessAborted(
      Promise.all([
        collection.firestore.getAll(...page),
        Promise.all(page.map((reference) => reference.listCollections())),
      ]),
      signal,
    );
    yield {
      documents: snapshots.filter((snapshot) => snapshot.exists),
      subcollections: subcollections.flat(),
    };
  }
}

/** Points document references at the target, as they would otherwise keep naming the source project. */
export const retargetReferences = (value: unknown, target: Firestore): unknown => {
  if (value instanceof DocumentReference) return target.doc(value.path);
  if (Array.isArray(value)) return value.map((item) => retargetReferences(item, target));
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, retargetReferences(item, target)]),
    );
  }
  return value;
};

export const selectRootCollections = async (
  firestore: Firestore,
  selectedObjects?: string[],
): Promise<CollectionReference[]> => {
  const collections = await firestore.listCollections();
  if (!selectedObjects?.length) return collections;
  const selected = collections.filter((collection) => selectedObjects.includes(collection.id));
  if (selected.length === 0) {
    throw new Error(
      "None of the selected collections exist in the source database. Re-open the selection and choose collections from this source.",
    );
  }
  return selected;
};
