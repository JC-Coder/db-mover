import { Client } from "pg";
import {
  IRoutine,
  ISequence,
  ITrigger,
  IType,
  IView,
  readRoutines,
  readSequences,
  readTriggers,
  readTypes,
  readUnsupported,
  readViews,
} from "./definitions";
import { findRequiredExtensions, findTableDependencies, IExtension, readExtensions } from "./dependencies";
import { readServerVersion } from "./source";
import { ITable, readTables, selectTables } from "./tables";

export interface ICopyPlan {
  serverVersion: number;
  schemas: string[];
  extensions: IExtension[];
  unusedExtensions: IExtension[];
  types: IType[];
  routines: IRoutine[];
  sequences: ISequence[];
  tables: ITable[];
  views: IView[];
  triggers: ITrigger[];
  leftOut: string[];
}

const NEEDED_BY_ALL = "plpgsql";

/** Decides what a copy carries over, and names everything in the source that it does not. */
export const readCopyPlan = async (
  client: Client,
  skippedSchemas: Map<string, string>,
  selectedObjects?: string[]
): Promise<ICopyPlan> => {
  const isSelective = Boolean(selectedObjects && selectedObjects.length > 0);
  const skipped = [...skippedSchemas.keys()];
  const serverVersion = await readServerVersion(client);

  const allTables = await readTables(client, skipped);
  const allViews = await readViews(client, skipped);
  const allRoutines = await readRoutines(client, skipped, serverVersion);
  const allTypes = await readTypes(client, skipped);
  const allSequences = await readSequences(client, skipped);

  const tables = selectTables(allTables, selectedObjects);
  const tableOids = tables.map((table) => table.oid);

  let views = allViews;
  let routines = allRoutines;
  let types = allTypes;
  let sequences = allSequences;
  const leftOut: string[] = [];

  if (isSelective) {
    const needed = await findTableDependencies(client, tableOids, allRoutines);
    const tableSchemas = new Set(tables.map((table) => table.schema));
    views = [];
    routines = needed.routines;
    types = allTypes.filter((type) => needed.oids.has(type.oid) || tableSchemas.has(type.schema));
    sequences = allSequences.filter(
      (sequence) =>
        needed.oids.has(sequence.oid) ||
        (sequence.owner !== null && tableOids.includes(sequence.owner.tableOid))
    );
    const omitted = [...allViews, ...allRoutines.filter((routine) => !routines.includes(routine))];
    if (omitted.length > 0) {
      leftOut.push(`not selected: ${omitted.map((definition) => definition.label).join(", ")}`);
    }
  } else {
    const existing = await client.query<{ name: string }>(
      "SELECT nspname::text AS name FROM pg_namespace WHERE nspname = ANY($1::text[]) ORDER BY nspname",
      [skipped]
    );
    for (const { name } of existing.rows) leftOut.push(`schema ${name} (${skippedSchemas.get(name)})`);
    leftOut.push(...(await readUnsupported(client, skipped, serverVersion)));
  }

  const extensions = await findRequiredExtensions(
    client,
    [...tableOids, ...views.map((view) => view.oid)],
    types.map((type) => type.oid),
    routines
  );
  const required = new Set([NEEDED_BY_ALL, ...extensions.map((extension) => extension.name)]);
  const unusedExtensions = isSelective
    ? []
    : (await readExtensions(client)).filter((extension) => !required.has(extension.name));

  const schemas = isSelective
    ? new Set([...tables, ...routines, ...types, ...sequences].map((object) => object.schema))
    : new Set(
        (
          await client.query<{ name: string }>(
            `SELECT nspname::text AS name FROM pg_namespace
             WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' AND nspname <> ALL($1::text[])
             ORDER BY nspname`,
            [skipped]
          )
        ).rows.map((row) => row.name)
      );

  return {
    serverVersion,
    schemas: [...schemas],
    extensions,
    unusedExtensions,
    types,
    routines,
    sequences,
    tables,
    views,
    triggers: await readTriggers(client, [...tableOids, ...views.map((view) => view.oid)]),
    leftOut,
  };
};
