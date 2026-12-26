import { IDatabaseAdapter } from "../types";
import { Writable } from "stream";
import { writeArchive } from "../../lib/archive";
import { getCancelSignal } from "../../lib/jobManager";
import { verifyConnection } from "./connection";
import { runDownload as runFirebaseDownload } from "./download";
import { runCopyMigration } from "./migration";
import {
  listBrowserObjects as listFirebaseBrowserObjects,
  previewBrowserObject as previewFirebaseBrowserObject,
} from "./browser";
import { ServiceAccount } from "firebase-admin";
import {
  IBrowserConnection,
  IBrowserObject,
  IBrowserObjectList,
  IBrowserPreview,
  IBrowserPreviewRequest,
} from "../types";

export class FirebaseAdapter implements IDatabaseAdapter {
  async verifyConnection(uri: string, credential?: ServiceAccount, type = "rtdb"): Promise<void> {
    if (!credential) {
      throw new Error("credentials are needed");
    }
    return verifyConnection(uri, credential, type);
  }

  async listBrowserObjects(connection: IBrowserConnection): Promise<IBrowserObjectList> {
    return { objects: await listFirebaseBrowserObjects(connection) };
  }

  async previewBrowserObject(
    connection: IBrowserConnection,
    request: IBrowserPreviewRequest,
  ): Promise<IBrowserPreview> {
    return previewFirebaseBrowserObject(connection, request);
  }

  async runCopyMigration(
    jobId: string,
    sourceUri: string,
    targetUri: string,
    sourceCredential?: ServiceAccount,
    targetCredential?: ServiceAccount,
    type = "rtdb",
    selectedObjects?: string[],
  ): Promise<void> {
    if (!sourceCredential || !targetCredential) {
      throw new Error("credentials are needed");
    }

    return runCopyMigration(
      jobId,
      sourceUri,
      targetUri,
      sourceCredential,
      targetCredential,
      type,
      selectedObjects,
    );
  }

  async runDownload(
    jobId: string,
    sourceUri: string,
    stream: Writable,
    credential?: ServiceAccount,
    type = "rtdb",
    selectedObjects?: string[],
  ): Promise<void> {
    if (!credential) {
      throw new Error("credentials are needed");
    }
    return writeArchive(stream, (archive) =>
      runFirebaseDownload(sourceUri, credential, type, archive, selectedObjects, getCancelSignal(jobId)),
    );
  }
}

export const firebaseAdapter = new FirebaseAdapter();
