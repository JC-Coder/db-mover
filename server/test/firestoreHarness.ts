import "./env";
import { generateKeyPairSync, randomUUID } from "crypto";
import { BulkWriter, DocumentReference, Firestore } from "firebase-admin/firestore";
import { deleteApp, ServiceAccount } from "firebase-admin/app";
import { initializer } from "../src/databases/firebase/helper";
import { runCopyMigration } from "../src/databases/firebase/migration";
import { createJob, Job } from "../src/lib/jobManager";

/** The Firestore emulator, for example "localhost:8088". Its tests are skipped without one. */
export const FIRESTORE_HOST = process.env.TEST_FIRESTORE_HOST;
// Always set, so that a test can never reach a real project.
process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST || "127.0.0.1:1";

export interface IFirestorePair {
  source: Firestore;
  target: Firestore;
  sourceCredential: ServiceAccount;
  copy: (selectedObjects?: string[], onStart?: (job: Job) => void) => Promise<Job>;
  /** Makes the target refuse one document while `run` is going. */
  refuseWrites: <T>(path: string, run: () => Promise<T>) => Promise<T>;
}

/** Runs `use` against two emulator projects that nothing else has written to. */
export const withFirestorePair = async (use: (pair: IFirestorePair) => Promise<void>): Promise<void> => {
  // The emulator ignores credentials, but the SDK still parses the key.
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const open = (side: string) => {
    const projectId = `${side}-${randomUUID().slice(0, 18)}`;
    const credential: ServiceAccount = {
      projectId,
      clientEmail: `test@${projectId}.iam.gserviceaccount.com`,
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    const { app, firestore } = initializer({ type: "firestore", credential, name: projectId });
    return { app, credential, firestore: firestore as Firestore };
  };
  const source = open("source");
  const target = open("target");

  const refuseWrites = async <T>(path: string, run: () => Promise<T>): Promise<T> => {
    await target.firestore.doc(path).set({ existing: true });
    const set = BulkWriter.prototype.set;
    BulkWriter.prototype.set = function (this: BulkWriter, ref: DocumentReference, data: object) {
      // The document is already there, so the server itself rejects creating it.
      return ref.path === path ? this.create(ref, data) : set.call(this, ref, data);
    } as typeof set;
    try {
      return await run();
    } finally {
      BulkWriter.prototype.set = set;
    }
  };

  try {
    await use({
      source: source.firestore,
      target: target.firestore,
      sourceCredential: source.credential,
      refuseWrites,
      copy: async (selectedObjects, onStart) => {
        const job = createJob("copy", "firebase");
        onStart?.(job);
        await runCopyMigration(job.id, "", "", source.credential, target.credential, "firestore", selectedObjects);
        return job;
      },
    });
  } finally {
    await deleteApp(source.app);
    await deleteApp(target.app);
  }
};
