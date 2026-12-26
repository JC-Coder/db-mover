import { Client } from "pg";
import { addLog, failJob, getCancelSignal, updateJob } from "../../lib/jobManager";
import { completeCopy, logLeftOut, SAME_DATABASE_MESSAGE } from "../copyResult";
import { createAll, ICreation } from "../createAll";
import { copyAccess, IAccess, readAccess } from "./access";
import { connectToPostgres, quoteIdentifier } from "./connection";
import { ICopyPlan, readCopyPlan } from "./copyPlan";
import { copyTableRows } from "./copyTable";
import { IRoutine, ISequence, IType, IView, quoteText, readTypes } from "./definitions";
import { IExtension } from "./dependencies";
import { findDeleted, IInheritanceLink, link, readDependents, readOutsideLinks, readReplacedViews, readTypeUsers, unlink } from "./dependents";
import { displayName, qualify } from "./names";
import { IRowSecurity, readRowSecurity } from "./rowSecurity";
import { readSkippedSchemas } from "./skippedSchemas";
import {
  closeQuietly,
  isSameDatabase,
  lockTables,
  openSharedSource,
  openSource,
  readExtensionSchemas,
  toSearchPath,
} from "./source";
import { IForeignKey, IIndex, ITableDefinition, readIndexes, readTableDefinitions } from "./tableDefinitions";
import { readsOwnRowsOnly } from "./tables";
import { ensureTargetDatabase } from "./targetDatabase";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const WRONG_RETURN_TYPE = "42P13";
const STILL_IN_USE = "2BP01";
const ALREADY_EXISTS = "42710";

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

const connectToTarget = async (uri: string): Promise<Client> => {
  const client = await connectToPostgres(uri);
  await client.query("SET search_path TO public");
  await client.query("SET statement_timeout = 0");
  // A function body may name a table that is created later.
  await client.query("SET check_function_bodies = off");
  return client;
};

const createSchemas = async (target: Client, schemas: string[]): Promise<void> => {
  for (const schema of schemas) {
    try {
      await target.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`);
    } catch (error) {
      // Everything that needed this schema reports its own failure.
      console.warn("Could not create a schema:", messageOf(error));
    }
  }
};

const createExtensions = async (
  jobId: string,
  target: Client,
  { extensions, unusedExtensions }: ICopyPlan,
  leftOut: string[]
): Promise<void> => {
  const create = async ({ name, schema }: IExtension) => {
    const hasOwnSchema = schema !== "public" && schema !== "pg_catalog";
    if (hasOwnSchema) await target.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`);
    await target.query(
      `CREATE EXTENSION IF NOT EXISTS ${quoteIdentifier(name)}${
        hasOwnSchema ? ` SCHEMA ${quoteIdentifier(schema)}` : ""
      } CASCADE`
    );
  };
  for (const extension of extensions) {
    try {
      await create(extension);
      addLog(jobId, `Extension ready: ${extension.name}`);
    } catch (error) {
      leftOut.push(`extension ${extension.name}: ${messageOf(error)}`);
    }
  }

  const installed = await target.query<{ name: string }>("SELECT extname::text AS name FROM pg_extension");
  const present = new Set(installed.rows.map((row) => row.name));
  for (const { name } of unusedExtensions) {
    if (!present.has(name)) leftOut.push(`extension ${name} (nothing that was copied uses it)`);
  }
};

const createRoutine = async (target: Client, { sql, identity }: IRoutine): Promise<void> => {
  try {
    await target.query(sql);
  } catch (error) {
    if (codeOf(error) !== WRONG_RETURN_TYPE) throw error;
    await target.query(`DROP ${identity}; ${sql}`);
  }
};

const createSequence = (sequence: ISequence): string =>
  `CREATE SEQUENCE IF NOT EXISTS ${qualify(sequence)} AS ${sequence.type} ${sequence.options}`;

/** Dropping a table drops the counters it owns, even when a table that is already copied uses them. */
const releaseSequences = async (target: Client, sequences: ISequence[]): Promise<void> => {
  for (const sequence of sequences.filter((candidate) => !candidate.isIdentity)) {
    try {
      await target.query(`ALTER SEQUENCE IF EXISTS ${qualify(sequence)} OWNED BY NONE`);
    } catch (error) {
      console.warn("Could not release a sequence:", messageOf(error));
    }
  }
};

/**
 * Adds the values an enum has gained since the last copy. Tables outside this copy may use the
 * type, so it is changed in place, and values that only the target has stay.
 */
const addEnumValues = async (target: Client, type: IType, existing: string[]): Promise<void> => {
  const present = new Set(existing);
  let previous: string | null = null;
  for (const value of type.values ?? []) {
    if (!present.has(value)) {
      const position: string = previous === null ? `BEFORE ${quoteText(existing[0])}` : `AFTER ${quoteText(previous)}`;
      await target.query(
        `ALTER TYPE ${qualify(type)} ADD VALUE ${quoteText(value)}${existing.length > 0 ? ` ${position}` : ""}`
      );
    }
    previous = value;
  }
};

/** Whether an enum can be brought up to date by adding values, which never changes their order. */
const canAddValues = (existing: IType, wanted: IType): boolean => {
  if (!existing.values || !wanted.values) return false;
  const shared = existing.values.filter((value) => wanted.values?.includes(value));
  return wanted.values.filter((value) => shared.includes(value)).every((value, index) => value === shared[index]);
};

/** Brings types that the target already has up to date, and returns the ones to create. */
const prepareTypes = async (target: Client, plan: ICopyPlan, leftOut: string[]): Promise<IType[]> => {
  const existing = new Map((await readTypes(target, [])).map((type) => [qualify(type), type]));
  const missing = new Set(plan.types.map(qualify).filter((name) => !existing.has(name)));

  for (const type of plan.types) {
    const current = existing.get(qualify(type));
    if (!current || current.sql === type.sql || missing.has(qualify(type))) continue;
    try {
      if (current.values && canAddValues(current, type)) {
        await addEnumValues(target, type, current.values);
        continue;
      }
      const { types, tables, usedBy } = await readTypeUsers(target, type, plan);
      if (usedBy.length > 0) {
        leftOut.push(`${type.label}: the target keeps its own version, which is used by ${usedBy.join(", ")}`);
        continue;
      }
      // Sent as one query, so it is one transaction: either all of it goes or nothing does.
      await target.query(
        [
          ...tables.map((table) => `DROP TABLE IF EXISTS ${qualify(table)} CASCADE`),
          ...types.map((used) => `DROP TYPE IF EXISTS ${qualify(used)} CASCADE`),
        ].join("; ")
      );
      for (const dropped of types) missing.add(qualify(dropped));
    } catch (error) {
      leftOut.push(`${type.label}: the target keeps its own version: ${messageOf(error)}`);
    }
  }
  return plan.types.filter((type) => missing.has(qualify(type)));
};

/** Creates types, functions and empty tables. Returns the tables that could not be created. */
const createStructure = async (
  jobId: string,
  target: Client,
  plan: ICopyPlan,
  definitions: ITableDefinition[],
  rowSecurity: IRowSecurity,
  leftOut: string[],
  signal?: AbortSignal
): Promise<Map<ITableDefinition, unknown>> => {
  await releaseSequences(target, plan.sequences);
  const types = (await prepareTypes(target, plan, leftOut)).map((type) => ({
    item: { label: type.label },
    create: async () => {
      await target.query(type.sql);
      addLog(jobId, `Created custom ${type.label}`);
    },
  }));
  const routines = plan.routines.map((routine) => ({
    item: { routine },
    create: () => createRoutine(target, routine),
  }));
  const tables = definitions.map((definition) => ({
    item: { definition },
    create: async () => {
      const table = qualify(definition.table);
      // Sent as one query, so it is one transaction: the old table survives if this fails.
      await target.query(
        [
          `DROP TABLE IF EXISTS ${table} CASCADE`,
          ...definition.sequences.map(createSequence),
          definition.createSql,
          // Before any rows arrive, so a job that stops halfway never leaves them readable.
          ...(rowSecurity.enabled.has(definition.table.oid) ? [`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`] : []),
        ].join("; ")
      );
      addLog(jobId, `Created table structure: ${displayName(definition.table)}`);
    },
  }));

  type Item = { label: string } | { routine: IRoutine } | { definition: ITableDefinition };
  // Once cancelled, everything that is left fails here, so the tables it would replace stay.
  const creations: Array<ICreation<Item>> = [...types, ...routines, ...tables].map(({ item, create }) => ({
    item,
    create: async () => {
      signal?.throwIfAborted();
      await create();
    },
  }));
  let failures = await createAll(creations);
  if (!signal?.aborted && failures.some(({ error }) => codeOf(error) === STILL_IN_USE)) {
    // An old table can hold on to the old version of a function that its new version needs.
    const failed = new Set(failures.map(({ item }) => item));
    for (const item of failed) {
      if (!("definition" in item)) continue;
      try {
        await target.query(`DROP TABLE IF EXISTS ${qualify(item.definition.table)} CASCADE`);
      } catch (error) {
        // Creating the table fails for the same reason, and that gets reported.
        console.warn("Could not drop a table on the target:", messageOf(error));
      }
    }
    failures = await createAll(creations.filter(({ item }) => failed.has(item)));
  }

  const failedTables = new Map<ITableDefinition, unknown>();
  for (const { item, error } of failures) {
    if ("definition" in item) failedTables.set(item.definition, error);
    else if ("label" in item && error !== signal?.reason) leftOut.push(`${item.label}: ${messageOf(error)}`);
    // Routines get another chance once the views exist.
  }
  return failedTables;
};

const createIndexes = async (
  jobId: string,
  target: Client,
  relation: string,
  indexes: IIndex[],
  leftOut: string[]
): Promise<void> => {
  for (const index of indexes) {
    try {
      await target.query(index.sql);
      addLog(jobId, `Created index: ${index.name}`);
    } catch (error) {
      leftOut.push(`index ${index.name} on ${relation}: ${messageOf(error)}`);
    }
  }
};

/** Adds keys, checks and indexes, and links each parent to its partitions or child tables. */
const finishTable = async (
  jobId: string,
  target: Client,
  { table, constraints, indexes }: ITableDefinition,
  loadedChildren: ITableDefinition[],
  linkChildren: boolean,
  leftOut: string[]
): Promise<void> => {
  const add = async (isCheck: boolean) => {
    for (const constraint of constraints.filter((candidate) => candidate.isCheck === isCheck)) {
      await target.query(
        `ALTER TABLE ${qualify(table)} ADD CONSTRAINT ${quoteIdentifier(constraint.name)} ${constraint.definition}`
      );
    }
  };
  // A child must already have the checks of its parent. The parent's keys and indexes come last,
  // because PostgreSQL then adopts the matching ones that the children already have.
  await add(true);
  if (linkChildren) {
    for (const child of loadedChildren) {
      await target.query(
        table.isPartitioned
          ? `ALTER TABLE ${qualify(table)} ATTACH PARTITION ${qualify(child.table)} ${child.table.partitionBound}`
          : `ALTER TABLE ${qualify(child.table)} INHERIT ${qualify(table)}`
      );
    }
  }
  await add(false);
  await createIndexes(jobId, target, displayName(table), indexes, leftOut);
};

/** Orders tables so that every partition or child table comes before its parent. */
const childrenFirst = (definitions: ITableDefinition[]): ITableDefinition[] => {
  const byOid = new Map(definitions.map((definition) => [definition.table.oid, definition]));
  const ordered = new Set<ITableDefinition>();
  const visit = (definition: ITableDefinition) => {
    if (ordered.has(definition)) return;
    for (const child of definition.table.children) {
      const childDefinition = byOid.get(child);
      if (childDefinition) visit(childDefinition);
    }
    ordered.add(definition);
  };
  definitions.forEach(visit);
  return [...ordered];
};

/**
 * Tables are recreated with DROP ... CASCADE, which also drops foreign keys owned by target tables
 * outside this copy. They are read up front, so that they can be restored afterwards.
 */
const readInboundForeignKeys = async (target: Client, { tables }: ICopyPlan): Promise<IForeignKey[]> => {
  const result = await target.query<{
    schema: string; table: string; name: string; definition: string; referencedSchema: string; referencedName: string;
  }>(
    `WITH RECURSIVE copied AS (SELECT * FROM unnest($1::text[], $2::text[]) AS t (schema, name)),
     -- Dropping a partition also drops the keys that point at the table it is part of.
     referenced (oid) AS (
       SELECT c.oid FROM copied JOIN pg_namespace n ON n.nspname = copied.schema
       JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = copied.name
       UNION
       SELECT i.inhparent FROM referenced JOIN pg_inherits i ON i.inhrelid = referenced.oid
       JOIN pg_class p ON p.oid = i.inhparent AND p.relkind = 'p'
     )
     SELECT n.nspname::text AS schema, c.relname::text AS table, con.conname::text AS name,
       pg_get_constraintdef(con.oid) AS definition,
       rn.nspname::text AS "referencedSchema", r.relname::text AS "referencedName"
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class r ON r.oid = con.confrelid JOIN pg_namespace rn ON rn.oid = r.relnamespace
     WHERE con.contype = 'f'
       AND con.confrelid IN (SELECT oid FROM referenced)
       -- PostgreSQL makes one more key for each partition by itself.
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
         WHERE d.classid = 'pg_constraint'::regclass AND d.objid = con.oid AND d.refclassid = 'pg_constraint'::regclass
       )
       AND (n.nspname::text, c.relname::text) NOT IN (SELECT schema, name FROM copied)`,
    [tables.map((table) => table.schema), tables.map((table) => table.name)]
  );
  return result.rows.map((row) => ({
    table: { schema: row.schema, name: row.table },
    name: row.name,
    definition: row.definition,
    references: { schema: row.referencedSchema, name: row.referencedName },
  }));
};

const addForeignKey = (target: Client, { table, name, definition }: IForeignKey) =>
  target.query(`ALTER TABLE ${qualify(table)} ADD CONSTRAINT ${quoteIdentifier(name)} ${definition}`);

const addForeignKeys = async (
  jobId: string,
  target: Client,
  foreignKeys: IForeignKey[],
  plan: ICopyPlan,
  isSelective: boolean,
  leftOut: string[],
  tableErrors: string[]
): Promise<void> => {
  const copied = new Set(plan.tables.map(qualify));
  for (const foreignKey of foreignKeys) {
    const { table, name, references } = foreignKey;
    if (!copied.has(qualify(references))) {
      if (isSelective) {
        addLog(
          jobId,
          `Notice: Skipping foreign key ${name} on ${displayName(table)} because referenced table '${displayName(references)}' was excluded.`
        );
      } else {
        leftOut.push(`foreign key ${name} on ${displayName(table)} (${displayName(references)} is not copied)`);
      }
      continue;
    }
    try {
      await addForeignKey(target, foreignKey);
    } catch (error) {
      addLog(jobId, `Error adding foreign key ${name} on ${displayName(table)}: ${messageOf(error)}`);
      tableErrors.push(`${displayName(table)} (FK ${name}): ${messageOf(error)}`);
    }
  }
};

const dropExistingView = async (target: Client, view: IView): Promise<boolean> => {
  const result = await target.query<{ kind: string }>(
    "SELECT relkind::text AS kind FROM pg_class WHERE oid = to_regclass($1)",
    [qualify(view)]
  );
  const kind = result.rows[0]?.kind;
  if (kind !== "v" && kind !== "m") return false;
  await target.query(`DROP ${kind === "m" ? "MATERIALIZED VIEW" : "VIEW"} ${qualify(view)} CASCADE`);
  return true;
};

const createViewsAndRoutines = async (
  jobId: string,
  source: Client,
  target: Client,
  { views, routines }: ICopyPlan,
  leftOut: string[]
): Promise<Set<string>> => {
  const replaced = new Set<string>();
  for (const view of views) {
    try {
      if (await dropExistingView(target, view)) replaced.add(view.oid);
    } catch (error) {
      console.warn("Could not drop a view on the target:", messageOf(error));
    }
  }

  // Replacing a table or view also drops the functions that use its row type, so every function is
  // created once more here.
  const definitions = [...views, ...routines];
  const failures = await createAll(
    definitions.map((definition) => ({
      item: definition,
      create: async () => {
        if ("identity" in definition && "body" in definition) await createRoutine(target, definition);
        else await target.query(definition.sql);
      },
    }))
  );
  const failed = new Set(failures.map(({ item }) => item.oid));
  for (const { item, error } of failures) {
    const loss = replaced.has(item.oid) ? " (the version that the target had is deleted)" : "";
    leftOut.push(`${item.label}: ${messageOf(error)}${loss}`);
  }
  for (const definition of definitions) {
    if (!failed.has(definition.oid)) addLog(jobId, `Created ${definition.label}`);
  }

  const materialized = views.filter((view) => view.isMaterialized && !failed.has(view.oid));
  const indexes = await readIndexes(source, materialized.map((view) => view.oid));
  for (const view of materialized) {
    await createIndexes(jobId, target, displayName(view), indexes.get(view.oid) ?? [], leftOut);
  }
  return failed;
};

const setSequences = async (target: Client, plan: ICopyPlan, leftOut: string[]): Promise<void> => {
  const tablesByOid = new Map(plan.tables.map((table) => [table.oid, table]));
  for (const sequence of plan.sequences) {
    const table = sequence.owner && tablesByOid.get(sequence.owner.tableOid);
    if (sequence.isIdentity && !table) continue;
    try {
      let name = qualify(sequence);
      if (sequence.isIdentity && table && sequence.owner) {
        const result = await target.query<{ name: string }>("SELECT pg_get_serial_sequence($1, $2) AS name", [
          qualify(table),
          sequence.owner.column,
        ]);
        name = result.rows[0].name;
      } else {
        await target.query(createSequence(sequence));
        if (table && sequence.owner) {
          await target.query(
            `ALTER SEQUENCE ${name} OWNED BY ${qualify(table)}.${quoteIdentifier(sequence.owner.column)}`
          );
        }
      }
      await target.query("SELECT setval($1::regclass, $2, $3)", [name, sequence.lastValue, sequence.isCalled]);
    } catch (error) {
      leftOut.push(`position of sequence ${displayName(sequence)}: ${messageOf(error)}`);
    }
  }
};

/** Detaches partitions and child tables that only the target has, so that their rows survive. */
const keepOutsideChildren = async (
  target: Client,
  links: IInheritanceLink[],
  leftOut: string[]
): Promise<void> => {
  if (links.length === 0) return;
  try {
    await target.query(links.map(unlink).join("; "));
  } catch (error) {
    throw new Error(
      `The target has partitions or child tables that the source does not, and they could not be kept: ${messageOf(error)}. No table was changed.`
    );
  }
  leftOut.push(
    ...links.map(
      ({ child, parent }) =>
        `${displayName(child)}: only the target has it, so it stays there as a separate table, no longer part of ${displayName(parent)}`
    )
  );
};

const relinkToOutsideParents = async (
  target: Client,
  links: IInheritanceLink[],
  leftOut: string[]
): Promise<void> => {
  for (const outside of links) {
    try {
      await target.query(link(outside));
    } catch (error) {
      leftOut.push(
        `${displayName(outside.child)} is no longer part of the target table ${displayName(outside.parent)}: ${messageOf(error)}`
      );
    }
  }
};

/** Names the views and functions that act with the rights of an owner other than before. */
const describeNewOwners = async (
  source: Client,
  target: Client,
  guarded: Array<IView | IRoutine>
): Promise<string[]> => {
  const currentUser = async (client: Client) =>
    (await client.query<{ name: string }>("SELECT current_user::text AS name")).rows[0].name;
  const [before, after] = [await currentUser(source), await currentUser(target)];
  const moved = guarded.filter(({ owner }) => owner !== before && owner !== after);
  if (moved.length === 0) return [];
  return [
    `the owner of ${moved.map(({ label }) => label).join(", ")} (they now act with the rights of ${after}, so check who may use them)`,
  ];
};

const createTriggers = async (
  jobId: string,
  target: Client,
  { triggers }: ICopyPlan,
  leftOut: string[]
): Promise<void> => {
  for (const trigger of triggers) {
    try {
      await target.query(trigger.sql);
      addLog(jobId, `Created ${trigger.label}`);
    } catch (error) {
      leftOut.push(`${trigger.label}: ${messageOf(error)}`);
    }
  }
};

const createPolicies = async (
  jobId: string,
  target: Client,
  rowSecurity: IRowSecurity,
  definitions: ITableDefinition[],
  leftOut: string[],
  tableErrors: string[]
): Promise<void> => {
  for (const policy of rowSecurity.policies) {
    try {
      await target.query(policy.sql);
      addLog(jobId, `Created security policy: ${policy.name}`);
    } catch (error) {
      leftOut.push(
        `policy ${policy.name}: ${messageOf(error)}. If row-level security is on, the rows it would allow stay hidden until you add it.`
      );
    }
  }
  for (const { table } of definitions.filter((definition) => rowSecurity.forced.has(definition.table.oid))) {
    try {
      await target.query(`ALTER TABLE ${qualify(table)} FORCE ROW LEVEL SECURITY`);
    } catch (error) {
      tableErrors.push(`${displayName(table)} (row-level security): ${messageOf(error)}`);
    }
  }
};

export const runCopyMigration = async (
  jobId: string,
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[]
) => {
  // One session holds the snapshot, the locks and the definitions. The other reads rows, and can
  // be replaced without losing the snapshot when a table fails halfway.
  let source: Client | null = null;
  let reader: Client | null = null;
  let target: Client | null = null;
  const signal = getCancelSignal(jobId);

  try {
    updateJob(jobId, { status: "running", progress: 0 });
    addLog(jobId, "Starting PostgreSQL migration...");

    addLog(jobId, "Connecting to source database...");
    const shared = await openSharedSource(sourceUri);
    source = shared.client;
    addLog(jobId, "Connected to source.");

    await ensureTargetDatabase(targetUri, jobId);
    addLog(jobId, "Connecting to target database...");
    target = await connectToTarget(targetUri);
    addLog(jobId, "Connected to target.");

    if (await isSameDatabase(sourceUri, source, target)) throw new Error(SAME_DATABASE_MESSAGE);

    const isSelective = Boolean(selectedObjects && selectedObjects.length > 0);
    const skippedSchemas = new Map([
      ...(await readSkippedSchemas(target)),
      ...(await readSkippedSchemas(source)),
    ]);
    const plan = await readCopyPlan(source, skippedSchemas, selectedObjects);
    const { tables } = plan;
    addLog(
      jobId,
      tables.length === 0
        ? "No tables found in source database."
        : `Found ${tables.length} tables to migrate${isSelective ? " (selective)" : ""}: ${tables.map(displayName).join(", ")}`
    );

    await lockTables(source, tables.map(qualify));
    const definitions = await readTableDefinitions(source, plan);
    const rowSecurity = await readRowSecurity(source, tables);
    const guarded = [...plan.routines, ...(rowSecurity.enabled.size > 0 ? plan.views : [])].filter(
      ({ runsAsOwner }) => runsAsOwner
    );
    const access: IAccess = await readAccess(
      source,
      [...plan.views, ...plan.routines].map(({ identity }) => identity)
    );

    const leftOut = [...plan.leftOut];
    const tableErrors: string[] = [];
    const reportTableError = (definition: ITableDefinition, error: unknown) => {
      const name = displayName(definition.table);
      addLog(jobId, `Error processing table ${name}: ${messageOf(error)}`);
      tableErrors.push(`${name}: ${messageOf(error)}`);
    };

    const replaced = await target.query<{ name: string }>(
      `SELECT t.name FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS t (name, relation, position)
       JOIN pg_class c ON c.oid = to_regclass(t.relation) AND c.relkind IN ('r', 'p')
       ORDER BY t.position`,
      [tables.map(displayName), tables.map(qualify)]
    );
    if (replaced.rows.length > 0) {
      addLog(
        jobId,
        `Notice: Replacing tables that already exist in the target: ${replaced.rows.map((row) => row.name).join(", ")}`
      );
    }
    const inboundForeignKeys = await readInboundForeignKeys(target, plan);
    if (inboundForeignKeys.length > 0) {
      addLog(
        jobId,
        `Preserving ${inboundForeignKeys.length} foreign key(s) on target tables outside this migration.`
      );
    }

    const dependents = await readDependents(target, plan);
    const outsideLinks = await readOutsideLinks(target, tables);
    const replacedViews = await readReplacedViews(target, plan);

    signal?.throwIfAborted();
    await createSchemas(target, plan.schemas);
    await createExtensions(jobId, target, plan, leftOut);
    const searchPath = new Set([
      ...(await readExtensionSchemas(source)),
      ...(await readExtensionSchemas(target)),
    ]);
    await target.query(`SET search_path TO ${toSearchPath([...searchPath])}`);

    await keepOutsideChildren(target, outsideLinks.children, leftOut);
    const failed = await createStructure(jobId, target, plan, definitions, rowSecurity, leftOut, signal);
    failed.forEach((error, definition) => {
      if (error !== signal?.reason) reportTableError(definition, error);
    });

    const openReader = async (): Promise<Client> => {
      if (shared.snapshotId) {
        try {
          return await openSource(sourceUri, shared.snapshotId);
        } catch (error) {
          console.warn("Could not share the snapshot:", messageOf(error));
        }
      }
      addLog(
        jobId,
        "Warning: the source does not share snapshots, so tables may be from slightly different moments."
      );
      return openSource(sourceUri);
    };
    if (!signal?.aborted) reader = await openReader();

    const copied = new Set(tables.map((table) => table.oid));
    const loaded = new Map<string, ITableDefinition>();
    let totalRowsCopied = 0;
    let tablesProcessed = 0;

    for (const definition of childrenFirst(definitions.filter((candidate) => !failed.has(candidate)))) {
      if (!reader || signal?.aborted) break;
      const { table, columnList } = definition;
      const name = displayName(table);
      addLog(jobId, `Processing table: ${name}`);
      const reportRows = (tableRows: number) =>
        updateJob(jobId, { stats: { tables: tablesProcessed, documents: totalRowsCopied + tableRows } });

      try {
        const ownRowsOnly = readsOwnRowsOnly(table, copied);
        // Rows of a partitioned table live in its partitions, which are copied as tables themselves.
        if (columnList && !table.isPartitioned) {
          let rows: number;
          try {
            rows = await copyTableRows(reader, target, qualify(table), columnList, ownRowsOnly, reportRows, signal);
          } catch (error) {
            // The abandoned COPY leaves this session unusable for the next table.
            await closeQuietly(reader);
            reader = null;
            signal?.throwIfAborted();
            reader = await openReader();
            throw error;
          }
          totalRowsCopied += rows;
          addLog(jobId, `Copied ${rows} rows from table: ${name}`);
        }

        const children = table.children.flatMap((child) => loaded.get(child) ?? []);
        await finishTable(jobId, target, definition, children, table.isPartitioned || ownRowsOnly, leftOut);
        loaded.set(table.oid, definition);

        tablesProcessed++;
        updateJob(jobId, {
          progress: (tablesProcessed / tables.length) * 100,
          stats: { tables: tablesProcessed, documents: totalRowsCopied },
        });
        addLog(jobId, `Finished table: ${name}`);
      } catch (error) {
        if (signal?.aborted) break;
        reportTableError(definition, error);
      }
    }

    // After a cancel, tables that were never replaced still have their links and keys.
    const kept = new Set(signal?.aborted ? [...failed.keys()].map(({ table }) => qualify(table)) : []);
    await relinkToOutsideParents(target, outsideLinks.parents.filter(({ child }) => !kept.has(qualify(child))), leftOut);
    if (!signal?.aborted) await addForeignKeys(
      jobId,
      target,
      definitions.filter(({ table }) => loaded.has(table.oid)).flatMap(({ foreignKeys }) => foreignKeys),
      plan,
      isSelective,
      leftOut,
      tableErrors
    );
    for (const foreignKey of inboundForeignKeys) {
      try {
        await addForeignKey(target, foreignKey);
      } catch (error) {
        if (signal?.aborted && codeOf(error) === ALREADY_EXISTS) continue;
        leftOut.push(
          `foreign key ${foreignKey.name} on the target table ${displayName(foreignKey.table)}, which had to be removed: ${messageOf(error)}`
        );
      }
    }

    if (signal?.aborted) {
      const deleted = await findDeleted(target, [...dependents, ...replacedViews]);
      logLeftOut(jobId, [
        ...leftOut,
        ...deleted.map((label) => `${label}: deleted from the target, because it used a table that was replaced`),
      ]);
      signal.throwIfAborted();
    }

    const missing = await createViewsAndRoutines(jobId, source, target, plan, leftOut);
    await setSequences(target, plan, leftOut);
    await createTriggers(jobId, target, plan, leftOut);
    await createPolicies(jobId, target, rowSecurity, definitions, leftOut, tableErrors);
    const created = [...plan.views, ...plan.routines].filter(({ oid }) => !missing.has(oid));
    leftOut.push(
      ...(await copyAccess(
        target,
        access,
        created.map(({ identity }) => identity),
        new Set(guarded.map(({ identity }) => identity))
      )),
      ...(await describeNewOwners(source, target, guarded)),
      ...(await findDeleted(target, dependents)).map(
        (label) => `${label}: deleted from the target, because it used something that was replaced`
      )
    );

    if (tableErrors.length > 0) {
      logLeftOut(jobId, leftOut);
      throw new Error(
        `PostgreSQL migration completed with ${tableErrors.length} table metadata/data errors: ${tableErrors.join(" | ")}`
      );
    }
    completeCopy(jobId, leftOut);
  } catch (error: unknown) {
    failJob(jobId, error);
  } finally {
    await closeQuietly(reader);
    await closeQuietly(source);
    await closeQuietly(target);
  }
};
