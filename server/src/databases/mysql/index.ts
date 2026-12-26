import { IDatabaseAdapter } from "../types";
import { verifyConnection } from "./connection";
import { runCopyMigration } from "./migration";
import { runDownload as runMysqlDownload } from "./download";
import {
  listBrowserObjects as listMysqlBrowserObjects,
  previewBrowserObject as previewMysqlBrowserObject,
} from "./browser";
import { Writable } from "stream";
import { writeArchive } from "../../lib/archive";
import {
  IBrowserConnection,
  IBrowserObject,
  IBrowserObjectList,
  IBrowserPreview,
  IBrowserPreviewRequest,
} from "../types";

export class MysqlAdapter implements IDatabaseAdapter {
  async verifyConnection(uri: string): Promise<void> {
    return verifyConnection(uri);
  }

  async listBrowserObjects(connection: IBrowserConnection): Promise<IBrowserObjectList> {
    return { objects: await listMysqlBrowserObjects(connection) };
  }

  async previewBrowserObject(
    connection: IBrowserConnection,
    request: IBrowserPreviewRequest,
  ): Promise<IBrowserPreview> {
    return previewMysqlBrowserObject(connection, request);
  }

  async runCopyMigration(
    jobId: string,
    sourceUri: string,
    targetUri: string,
    _sourceCredent?: unknown,
    _targetCredent?: unknown,
    _type?: string,
    selectedObjects?: string[],
  ): Promise<void> {
    return runCopyMigration(jobId, sourceUri, targetUri, selectedObjects);
  }

  async runDownload(
    jobId: string,
    sourceUri: string,
    stream: Writable,
    _credent?: unknown,
    _type?: string,
    selectedObjects?: string[],
  ): Promise<void> {
    return writeArchive(stream, (archive) =>
      runMysqlDownload(sourceUri, archive, selectedObjects),
    );
  }
}

export const mysqlAdapter = new MysqlAdapter();
