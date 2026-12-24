import { Client } from "pg";
import { addLog, updateJob } from "../../lib/jobManager";
import { connectToPostgres, createPostgresClient, quoteIdentifier } from "./connection";
import { copyTableRows } from "./copyTable";
import { readRowSecurity } from "./rowSecurity";

const getDbName = (uri: string): string => {
  try {
    const url = new URL(uri);
    return url.pathname.replace(/^\//, "").split("?")[0];
  } catch (e) {
    // Fallback parsing
    const match = uri.match(/\/\/(?:[^@]+@)?[^\/]+\/([^?]+)/);
    return match ? match[1] : "";
  }
};

const buildUriWithoutDb = (
  uri: string,
  defaultDb: string = "postgres"
): string => {
  try {
    const url = new URL(uri);
    url.pathname = `/${defaultDb}`;
    return url.toString();
  } catch (e) {
    // Fallback: replace database name in URI
    return uri.replace(/\/[^\/\?]+(\?|$)/, `/${defaultDb}$1`);
  }
};

const createDatabaseIfNotExists = async (
  adminClient: Client,
  dbName: string,
  jobId: string
): Promise<void> => {
  try {
    // Check if database exists
    const result = await adminClient.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`,
      [dbName]
    );

    if (result.rows.length === 0) {
      addLog(jobId, `Creating target database: ${dbName}`);
      // Create database (cannot use parameterized query for database name)
      // Escape the database name properly - PostgreSQL identifiers need double quotes
      const escapedDbName = `"${dbName.replace(/"/g, '""')}"`;
      await adminClient.query(`CREATE DATABASE ${escapedDbName}`);
      addLog(jobId, `Database created successfully: ${dbName}`);
    } else {
      addLog(jobId, `Target database already exists: ${dbName}`);
    }
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // If database already exists, that's fine
    if (errorMessage.includes("already exists")) {
      addLog(jobId, `Database already exists: ${dbName}`);
    } else {
      throw error;
    }
  }
};

const extractSequenceRegclass = (columnDefault: string): string | null => {
  const match = columnDefault.match(/nextval\('([^']+)'::regclass\)/);
  return match ? match[1] : null;
};

interface ISequence {
  identifier: string;
  schemaName: string;
  options: string;
}

const readSequence = async (
  client: Client,
  sequenceRegclass: string
): Promise<ISequence | null> => {
  const result = await client.query(
    `
      SELECT
        n.nspname AS schema_name,
        c.relname AS sequence_name,
        s.seqstart AS start_value,
        s.seqincrement AS increment_by,
        s.seqmin AS min_value,
        s.seqmax AS max_value,
        s.seqcache AS cache_size,
        s.seqcycle AS cycle
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_sequence s ON s.seqrelid = c.oid
      WHERE c.oid = to_regclass($1)
    `,
    [sequenceRegclass]
  );
  if (result.rows.length === 0) return null;

  const row = result.rows[0];
  return {
    identifier: `${quoteIdentifier(row.schema_name)}.${quoteIdentifier(row.sequence_name)}`,
    schemaName: row.schema_name,
    options: [
      `INCREMENT BY ${row.increment_by}`,
      `MINVALUE ${row.min_value}`,
      `MAXVALUE ${row.max_value}`,
      `START WITH ${row.start_value}`,
      `CACHE ${row.cache_size}`,
      row.cycle ? "CYCLE" : "NO CYCLE",
    ].join(" "),
  };
};

interface ISequenceState {
  lastValue: unknown;
  isCalled: boolean;
}

const readSequenceState = async (
  client: Client,
  sequenceIdentifier: string
): Promise<ISequenceState> => {
  const result = await client.query(
    `SELECT last_value, is_called FROM ${sequenceIdentifier}`
  );
  return {
    lastValue: result.rows[0].last_value,
    isCalled: Boolean(result.rows[0].is_called),
  };
};

const findOwnedSequence = async (
  client: Client,
  tableRef: string,
  columnName: string
): Promise<string | null> => {
  const result = await client.query(
    "SELECT pg_get_serial_sequence($1, $2) AS sequence",
    [tableRef, columnName]
  );
  return result.rows[0].sequence;
};

const ensureSequenceExists = async (
  sourceClient: Client,
  targetClient: Client,
  sequenceRegclass: string,
  jobId: string,
  migratedSequences: Set<string>
): Promise<void> => {
  const sequence = await readSequence(sourceClient, sequenceRegclass);
  if (!sequence) {
    addLog(
      jobId,
      `Warning: could not find sequence metadata for ${sequenceRegclass}`
    );
    return;
  }
  if (migratedSequences.has(sequence.identifier)) return;

  await targetClient.query(
    `CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(sequence.schemaName)}`
  );
  await targetClient.query(
    `CREATE SEQUENCE IF NOT EXISTS ${sequence.identifier} ${sequence.options}`
  );
  addLog(jobId, `Ensured sequence exists: ${sequence.identifier}`);
  migratedSequences.add(sequence.identifier);
};

const connectToSource = async (uri: string): Promise<Client> => {
  const client = await connectToPostgres(uri);
  try {
    // Same session settings as pg_dump: full float precision on old servers, and no
    // role-level timeout cutting off a long table read.
    await client.query("SET extra_float_digits = 3");
    await client.query("SET statement_timeout = 0");
    // Also like pg_dump: fail when policies hide rows from this user, instead of copying the rest.
    await client.query("SET row_security = off");

    // format_type and friends omit the schema of anything on the search_path. public
    // must come first so a same-named object in another schema cannot shadow it.
    const schemas = await client.query(`
      SELECT nspname FROM pg_namespace
      WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'public')
        AND nspname !~ '^pg_(toast|temp)'
      ORDER BY nspname
    `);
    const searchPath = ["public", ...schemas.rows.map((row) => row.nspname as string)];
    await client.query(
      `SET search_path TO ${searchPath.map(quoteIdentifier).join(", ")}`
    );
  } catch (error) {
    console.warn("Could not apply source session settings:", error);
  }
  return client;
};

const closeQuietly = async (client: Client | null): Promise<void> => {
  try {
    await client?.end();
  } catch (error) {
    console.error("Error closing PostgreSQL client:", error);
  }
};

/** Extensions that provide a type, function or operator class used by the given tables. */
const findRequiredExtensions = async (
  client: Client,
  tables: string[]
): Promise<string[]> => {
  const result = await client.query(
    `
      WITH tables AS (
        SELECT c.oid
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname::text = ANY($1::text[])
      ),
      owned AS (
        SELECT 'pg_class'::regclass::oid AS classid, indexrelid AS objid
        FROM pg_index WHERE indrelid IN (SELECT oid FROM tables)
        UNION ALL
        SELECT 'pg_attrdef'::regclass::oid, oid
        FROM pg_attrdef WHERE adrelid IN (SELECT oid FROM tables)
        UNION ALL
        SELECT 'pg_constraint'::regclass::oid, oid
        FROM pg_constraint WHERE conrelid IN (SELECT oid FROM tables)
      ),
      used AS (
        SELECT d.refclassid AS classid, d.refobjid AS objid
        FROM owned
        JOIN pg_depend d ON d.classid = owned.classid AND d.objid = owned.objid
        UNION
        SELECT 'pg_type'::regclass::oid, unnest(ARRAY[t.oid, t.typelem])
        FROM pg_attribute a
        JOIN pg_type t ON t.oid = a.atttypid
        WHERE a.attrelid IN (SELECT oid FROM tables)
          AND a.attnum > 0
          AND NOT a.attisdropped
      )
      SELECT DISTINCT e.extname::text AS name
      FROM used
      JOIN pg_depend m
        ON m.classid = used.classid
        AND m.objid = used.objid
        AND m.refclassid = 'pg_extension'::regclass
        AND m.deptype = 'e'
      JOIN pg_extension e ON e.oid = m.refobjid
      ORDER BY name
    `,
    [tables]
  );
  return result.rows.map((row) => row.name);
};

const ensureExtensions = async (
  targetClient: Client,
  extensions: string[],
  jobId: string
): Promise<void> => {
  for (const extension of extensions) {
    try {
      await targetClient.query(
        `CREATE EXTENSION IF NOT EXISTS ${quoteIdentifier(extension)} CASCADE`
      );
      addLog(jobId, `Extension ready: ${extension}`);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      addLog(
        jobId,
        `Warning: could not enable extension ${extension} on the target: ${errorMessage}`
      );
    }
  }

  // Some providers keep extensions outside public (Supabase uses "extensions").
  const schemas = await targetClient.query(
    `
      SELECT DISTINCT n.nspname::text AS name
      FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname::text = ANY($1::text[]) AND n.nspname NOT IN ('public', 'pg_catalog')
    `,
    [extensions]
  );
  if (schemas.rows.length > 0) {
    const searchPath = ["public", ...schemas.rows.map((row) => row.name as string)];
    await targetClient.query(
      `SET search_path TO ${searchPath.map(quoteIdentifier).join(", ")}`
    );
  }
};

export const runCopyMigration = async (
  jobId: string,
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[]
) => {
  let sourceClient: Client | null = null;
  let targetClient: Client | null = null;

  try {
    updateJob(jobId, { status: "running", progress: 0 });
    addLog(jobId, "Starting PostgreSQL migration...");

    // Connect to source
    addLog(jobId, "Connecting to source database...");
    sourceClient = await connectToSource(sourceUri);
    addLog(jobId, "Connected to source.");

    const targetDbName = getDbName(targetUri);

    // Create target database if it doesn't exist
    if (targetDbName) {
      addLog(jobId, `Checking if target database exists: ${targetDbName}`);

      // Try connecting to target DB first to see if it already exists
      let targetExists = false;
      const checkClient = createPostgresClient(targetUri);
      try {
        await checkClient.connect();
        targetExists = true;
        addLog(jobId, `Target database ${targetDbName} already exists.`);
      } catch (e: unknown) {
        // Database does not exist (code 3D000)
        const error = e as { code?: string; message?: string };
        if (error.code === "3D000") {
          addLog(
            jobId,
            `Target database ${targetDbName} does not exist. Attempting to create...`
          );
        } else {
          addLog(
            jobId,
            `Warning: Could not connect to target database to check existence: ${error.message}`
          );
          // We'll still try to create it via admin connection just in case
        }
      } finally {
        try {
          await checkClient.end();
        } catch (err) { }
      }

      if (!targetExists) {
        // Attempt to connect to a default database to create the target
        // We try 'postgres' first, then 'template1'
        const defaultDbs = ["postgres", "template1"];
        let connected = false;

        for (const db of defaultDbs) {
          const adminUri = buildUriWithoutDb(targetUri, db);
          const adminClient = createPostgresClient(adminUri);
          try {
            addLog(
              jobId,
              `Connecting to admin database '${db}' to create target...`
            );
            await adminClient.connect();
            await createDatabaseIfNotExists(adminClient, targetDbName, jobId);
            await adminClient.end();
            connected = true;
            break;
          } catch (e: unknown) {
            const error = e as { message?: string };
            addLog(
              jobId,
              `Failed to connect to admin database '${db}': ${error.message}`
            );
            try {
              await adminClient.end();
            } catch (err) { }
          }
        }

        if (!connected) {
          addLog(
            jobId,
            "Warning: Could not connect to any default database to create target. Migration might fail if database doesn't exist."
          );
        }
      }
    }

    // Connect to target
    addLog(jobId, "Connecting to target database...");
    targetClient = await connectToPostgres(targetUri);

    // Only public is migrated, and pg_get_constraintdef renders references unqualified
    // whenever the source search_path covers their schema. Pinning the target's
    // search_path keeps such a reference from binding to a same-named table in
    // another schema here.
    try {
      await targetClient.query("SET search_path TO public");
    } catch (e) {
      console.warn("Could not set search_path on target:", e);
    }
    try {
      await targetClient.query("SET statement_timeout = 0");
    } catch (e) {
      console.warn("Could not disable statement_timeout on target:", e);
    }
    addLog(jobId, "Connected to target.");

    // Migrate custom types (ENUMs) before creating tables
    addLog(jobId, "Checking for custom types (ENUMs)...");
    const customTypesResult = await sourceClient.query(`
      SELECT 
        t.typname as type_name,
        array_agg(e.enumlabel::text ORDER BY e.enumsortorder) as enum_values
      FROM pg_type t
      JOIN pg_enum e ON t.oid = e.enumtypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      GROUP BY t.typname
    `);

    if (customTypesResult.rows.length > 0) {
      addLog(
        jobId,
        `Found ${customTypesResult.rows.length} custom types to migrate`
      );

      for (const typeRow of customTypesResult.rows) {
        const typeName = typeRow.type_name;
        const enumValues = typeRow.enum_values as string[];

        try {
          // Check if type already exists in target (in any non-system schema)
          const typeExists = await targetClient.query(
            `SELECT 1 FROM pg_type t
             JOIN pg_namespace n ON n.oid = t.typnamespace
             WHERE t.typname = $1 AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
            [typeName]
          );

          if (typeExists.rows.length === 0) {
            addLog(jobId, `Creating custom type: ${typeName}`);
            // Create ENUM type - always quote the type name for consistency
            const enumValuesStr = enumValues
              .map((val) => `'${val.replace(/'/g, "''")}'`)
              .join(", ");
            await targetClient.query(
              `CREATE TYPE "${typeName}" AS ENUM (${enumValuesStr})`
            );
            addLog(jobId, `Created custom type: ${typeName}`);
          } else {
            addLog(jobId, `Custom type already exists: ${typeName}`);
          }
        } catch (error: unknown) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          // If type already exists, that's fine
          if (errorMessage.includes("already exists")) {
            addLog(jobId, `Custom type already exists: ${typeName}`);
          } else {
            addLog(
              jobId,
              `Warning: Could not create custom type ${typeName}: ${errorMessage}`
            );
            // Continue - might still work if type exists
          }
        }
      }
    } else {
      addLog(jobId, "No custom types found.");
    }

    // Get list of tables from source
    const tablesResult = await sourceClient.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
      AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `);

    let tables = tablesResult.rows.map((row) => row.table_name as string);

    if (selectedObjects && selectedObjects.length > 0) {
      const selectedSet = new Set(selectedObjects);
      tables = tables.filter((t) => selectedSet.has(t));
      addLog(
        jobId,
        `Selective migration enabled (${tables.length} of ${tablesResult.rows.length} tables selected)`
      );
    }

    if (tables.length === 0) {
      // An explicit selection that matches nothing means the selection is stale
      // (usually saved against a different source). Completing here would report
      // success for a migration that moved no data at all.
      if (selectedObjects && selectedObjects.length > 0) {
        throw new Error(
          "None of the selected tables exist in the source database. Re-open the selection and choose tables from this source."
        );
      }
      addLog(jobId, "No tables found in source database.");
      updateJob(jobId, { status: "completed", progress: 100 });
      return;
    }

    addLog(
      jobId,
      `Found ${tables.length} tables to migrate: ${tables.join(", ")}`
    );

    const replaced = await targetClient.query(
      `
        SELECT table_name::text AS name
        FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name::text = ANY($1::text[])
        ORDER BY table_name
      `,
      [tables]
    );
    if (replaced.rows.length > 0) {
      addLog(
        jobId,
        `Notice: Replacing tables that already exist in the target: ${replaced.rows
          .map((row) => row.name)
          .join(", ")}`
      );
    }

    const partitioned = await sourceClient.query(
      `
        SELECT c.relname::text AS name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'p' AND c.relname::text = ANY($1::text[])
        ORDER BY name
      `,
      [tables]
    );
    if (partitioned.rows.length > 0) {
      addLog(
        jobId,
        `Warning: partitioning is not carried over for ${partitioned.rows
          .map((row) => row.name)
          .join(", ")}. The parent and each partition become separate regular tables, so their rows are stored twice.`
      );
    }

    const extensions = await findRequiredExtensions(sourceClient, tables);
    if (extensions.length > 0) {
      await ensureExtensions(targetClient, extensions, jobId);
    }

    const rowSecurity = await readRowSecurity(sourceClient, tables);

    const versionResult = await sourceClient.query("SHOW server_version_num");
    const generatedType =
      Number(versionResult.rows[0].server_version_num) >= 120000 ? "a.attgenerated" : "''";

    let totalRowsCopied = 0;
    const totalTables = tables.length;
    let tablesProcessed = 0;
    const tableErrors: string[] = [];
    const deferredForeignKeys: Array<{
      tableName: string;
      constraintName: string;
      constraintDef: string;
      // Identity of the referenced table, read from pg_constraint.confrelid. The
      // rendered definition omits the schema whenever search_path covers it, so it
      // cannot be parsed to decide whether the reference is inside this migration.
      referencedSchema: string | null;
      referencedTable: string | null;
      // Owned by a target table outside this migration, so a restore failure is
      // reported but must not fail the migration itself.
      preserved?: boolean;
    }> = [];
    const migratedSequences = new Set<string>();
    const sequenceStates = new Map<string, ISequenceState>();

    // Each table is recreated with DROP ... CASCADE, which also drops foreign keys
    // owned by target tables outside this migration. Capture them up front so they
    // can be restored afterwards instead of silently disappearing.
    const inboundForeignKeys = await targetClient.query(
      `
      SELECT
        con.conname AS constraint_name,
        rel.relname AS table_name,
        pg_get_constraintdef(con.oid, true) AS constraint_def,
        refnsp.nspname AS referenced_schema,
        ref.relname AS referenced_table
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
      JOIN pg_class ref ON ref.oid = con.confrelid
      JOIN pg_namespace refnsp ON refnsp.oid = ref.relnamespace
      WHERE con.contype = 'f'
        AND nsp.nspname = 'public'
        AND refnsp.nspname = 'public'
        AND ref.relname::text = ANY($1::text[])
        AND rel.relname::text <> ALL($1::text[])
    `,
      [tables]
    );

    for (const row of inboundForeignKeys.rows) {
      deferredForeignKeys.push({
        tableName: row.table_name as string,
        constraintName: row.constraint_name as string,
        constraintDef: row.constraint_def as string,
        referencedSchema: row.referenced_schema as string,
        referencedTable: row.referenced_table as string,
        preserved: true,
      });
    }

    if (inboundForeignKeys.rows.length > 0) {
      addLog(
        jobId,
        `Preserving ${inboundForeignKeys.rows.length} foreign key(s) on target tables outside this migration.`
      );
    }

    // Migrate each table
    for (const tableName of tables) {
      addLog(jobId, `Processing table: ${tableName}`);

      try {
        // Get column information using pg_catalog for better accuracy with custom types
        const tableRef = `public.${quoteIdentifier(tableName)}`;
        const columnInfo = await sourceClient.query(
          `
          SELECT 
            a.attname AS column_name,
            format_type(a.atttypid, a.atttypmod) AS full_type,
            a.attnotnull AS is_not_null,
            pg_get_expr(d.adbin, d.adrelid) AS column_default,
            a.attidentity AS identity_type,
            ${generatedType} AS generated_type,
            t.typname AS udt_name,
            n.nspname AS udt_schema
          FROM pg_attribute a
          JOIN pg_type t ON a.atttypid = t.oid
          JOIN pg_namespace n ON t.typnamespace = n.oid
          LEFT JOIN pg_attrdef d ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          WHERE a.attrelid = $1::regclass
          AND a.attnum > 0
          AND NOT a.attisdropped
          ORDER BY a.attnum
        `,
          [tableRef]
        );

        const constraintsInfo = await sourceClient.query(
          `
          SELECT
            con.conname AS constraint_name,
            con.contype AS constraint_type,
            pg_get_constraintdef(con.oid, true) AS constraint_def,
            refnsp.nspname AS referenced_schema,
            refcls.relname AS referenced_table
          FROM pg_constraint con
          LEFT JOIN pg_class refcls ON refcls.oid = con.confrelid
          LEFT JOIN pg_namespace refnsp ON refnsp.oid = refcls.relnamespace
          WHERE con.conrelid = $1::regclass
          ORDER BY con.conname
        `,
          [tableRef]
        );

        // Drop table if exists on target (for clean migration)
        await targetClient.query(`DROP TABLE IF EXISTS ${tableRef} CASCADE`);

        const identityOptions = new Map<string, string>();
        for (const col of columnInfo.rows) {
          const columnDefault = col.column_default as string | null;
          if (col.identity_type) {
            const owned = await findOwnedSequence(sourceClient, tableRef, col.column_name);
            const sequence = owned && (await readSequence(sourceClient, owned));
            if (sequence) identityOptions.set(col.column_name, sequence.options);
            continue;
          }
          if (!columnDefault || col.generated_type) {
            continue;
          }

          const sequenceRegclass = extractSequenceRegclass(columnDefault);
          if (sequenceRegclass) {
            await ensureSequenceExists(
              sourceClient,
              targetClient,
              sequenceRegclass,
              jobId,
              migratedSequences
            );
          }
        }

        // Build CREATE TABLE statement
        const columns = columnInfo.rows.map((col) => {
          const columnName = col.column_name;
          let typeDef = col.full_type;
          const isNotNull = col.is_not_null;
          const columnDefault = col.column_default as string | null;
          const identityType = col.identity_type as string;

          // Double quote the type name if it looks like a custom type (no parentheses, potentially mixed case)
          // format_type() usually returns mixed case types without quotes if they are in the search_path.
          // We want to ensure they are quoted in the CREATE TABLE statement to match how we created them.
          if (
            !typeDef.startsWith('"') &&
            !typeDef.includes("(") &&
            !typeDef.includes(" ") &&
            typeDef !== typeDef.toLowerCase()
          ) {
            // It's likely a custom type like UserRole
            typeDef = `"${typeDef}"`;
          } else if (typeDef.includes("[]")) {
            // Handle arrays of custom types, e.g., UserRole[] -> "UserRole"[]
            const baseType = typeDef.replace("[]", "");
            if (
              !baseType.startsWith('"') &&
              !baseType.includes(" ") &&
              baseType !== baseType.toLowerCase()
            ) {
              typeDef = `"${baseType}"[]`;
            }
          }

          let colDef = `${quoteIdentifier(columnName)} ${typeDef}`;

          if (identityType) {
            const mode = identityType === "a" ? "ALWAYS" : "BY DEFAULT";
            const options = identityOptions.get(columnName);
            colDef += ` GENERATED ${mode} AS IDENTITY${options ? ` (${options})` : ""}`;
          } else if (col.generated_type) {
            const storage = col.generated_type === "v" ? "VIRTUAL" : "STORED";
            colDef += ` GENERATED ALWAYS AS (${columnDefault}) ${storage}`;
          }

          if (isNotNull) {
            colDef += " NOT NULL";
          }

          if (columnDefault && !identityType && !col.generated_type) {
            colDef += ` DEFAULT ${columnDefault}`;
          }

          return colDef;
        });

        const createTableSQL = `CREATE TABLE ${tableRef} (${columns.join(
          ", "
        )});`;

        await targetClient.query(createTableSQL);
        if (rowSecurity.enabled.has(tableName)) {
          // Before any rows arrive, so a job that stops halfway never leaves them readable.
          await targetClient.query(`ALTER TABLE ${tableRef} ENABLE ROW LEVEL SECURITY`);
        }
        addLog(jobId, `Created table structure: ${tableName}`);

        const columnList = columnInfo.rows
          .filter((col) => !col.generated_type)
          .map((col) => quoteIdentifier(col.column_name as string))
          .join(", ");

        const reportRows = (tableRows: number) =>
          updateJob(jobId, {
            stats: {
              tables: tablesProcessed,
              documents: totalRowsCopied + tableRows,
            },
          });

        let copiedRows = 0;
        if (columnList) {
          try {
            copiedRows = await copyTableRows(
              sourceClient,
              targetClient,
              tableRef,
              columnList,
              reportRows
            );
          } catch (error) {
            // The abandoned COPY leaves the source connection unusable for the next table.
            await closeQuietly(sourceClient);
            sourceClient = await connectToSource(sourceUri);
            throw error;
          }
        }
        totalRowsCopied += copiedRows;
        reportRows(0);

        addLog(jobId, `Copied ${copiedRows} rows from table: ${tableName}`);

        for (const columnName of identityOptions.keys()) {
          const sourceSequence = await findOwnedSequence(sourceClient, tableRef, columnName);
          const targetSequence = await findOwnedSequence(targetClient, tableRef, columnName);
          if (sourceSequence && targetSequence) {
            sequenceStates.set(
              targetSequence,
              await readSequenceState(sourceClient, sourceSequence)
            );
          }
        }

        // Apply non-foreign-key constraints on the table.
        for (const constraint of constraintsInfo.rows) {
          const constraintName = constraint.constraint_name as string;
          const constraintType = constraint.constraint_type as string;
          const constraintDef = constraint.constraint_def as string;
          const escapedConstraintName = quoteIdentifier(constraintName);

          if (constraintType === "f") {
            deferredForeignKeys.push({
              tableName,
              constraintName,
              constraintDef,
              referencedSchema: (constraint.referenced_schema as string) ?? null,
              referencedTable: (constraint.referenced_table as string) ?? null,
            });
            continue;
          }

          // PostgreSQL 18+ records NOT NULL constraints as rows in pg_constraint
          // (contype 'n'), whose definition is `NOT NULL <column>`. That is not
          // valid `ALTER TABLE ... ADD CONSTRAINT` syntax on PostgreSQL < 18
          // (e.g. Neon), producing "syntax error at or near NOT", and it is
          // redundant anyway: NOT NULL is already emitted inline in the
          // CREATE TABLE column definitions from pg_attribute.attnotnull. Skip.
          if (constraintType === "n") {
            continue;
          }

          await targetClient.query(
            `ALTER TABLE ${tableRef} ADD CONSTRAINT ${escapedConstraintName} ${constraintDef}`
          );
        }

        // Copy only non-constraint-backed indexes.
        const indexesResult = await sourceClient.query(
          `
          SELECT
            idx.relname AS indexname,
            pg_get_indexdef(i.indexrelid) AS indexdef
          FROM pg_index i
          JOIN pg_class tbl ON tbl.oid = i.indrelid
          JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
          JOIN pg_class idx ON idx.oid = i.indexrelid
          LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
          WHERE ns.nspname = 'public'
            AND tbl.relname = $1
            AND con.oid IS NULL
        `,
          [tableName]
        );

        if (indexesResult.rows.length > 0) {
          for (const idx of indexesResult.rows) {
            try {
              await targetClient.query(idx.indexdef);
              addLog(jobId, `Created index: ${idx.indexname}`);
            } catch (err) {
              const errorMessage = err instanceof Error ? err.message : String(err);
              addLog(
                jobId,
                `Warning: could not create index ${idx.indexname} on ${tableName}: ${errorMessage}`
              );
            }
          }
        }

        tablesProcessed++;
        const progress = (tablesProcessed / totalTables) * 100;
        updateJob(jobId, {
          progress,
          stats: {
            tables: tablesProcessed,
            documents: totalRowsCopied,
          },
        });

        addLog(jobId, `Finished table: ${tableName}`);
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        addLog(jobId, `Error processing table ${tableName}: ${errorMessage}`);
        tableErrors.push(`${tableName}: ${errorMessage}`);
        // Continue with next table
      }
    }

    // Apply foreign keys only after all tables are present.
    const migratedTableSet = new Set(tables);
    for (const fk of deferredForeignKeys) {
      const isMigratable =
        fk.referencedSchema === "public" &&
        fk.referencedTable !== null &&
        migratedTableSet.has(fk.referencedTable);

      if (!isMigratable) {
        const reference = fk.referencedTable
          ? `${fk.referencedSchema ?? "?"}.${fk.referencedTable}`
          : "unknown";
        addLog(
          jobId,
          `Notice: Skipping foreign key ${fk.constraintName} on ${fk.tableName} because referenced table '${reference}' was excluded.`
        );
        continue;
      }

      try {
        await targetClient.query(
          `ALTER TABLE public.${quoteIdentifier(fk.tableName)} ADD CONSTRAINT ${quoteIdentifier(
            fk.constraintName
          )} ${fk.constraintDef}`
        );
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        if (fk.preserved) {
          addLog(
            jobId,
            `Warning: could not restore pre-existing foreign key ${fk.constraintName} on ${fk.tableName}: ${errorMessage}`
          );
          continue;
        }
        addLog(
          jobId,
          `Error adding foreign key ${fk.constraintName} on ${fk.tableName}: ${errorMessage}`
        );
        tableErrors.push(
          `${fk.tableName} (FK ${fk.constraintName}): ${errorMessage}`
        );
      }
    }

    // Policies can refer to other tables, so they also wait until every table is present.
    for (const policy of rowSecurity.policies) {
      try {
        await targetClient.query(policy.sql);
        addLog(jobId, `Created security policy: ${policy.name} on ${policy.table}`);
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const effect = rowSecurity.enabled.has(policy.table)
          ? " Row-level security is on, so the rows it would allow stay hidden until you add it."
          : "";
        addLog(
          jobId,
          `Warning: could not create security policy ${policy.name} on ${policy.table}: ${errorMessage}.${effect}`
        );
      }
    }
    for (const tableName of rowSecurity.forced) {
      try {
        await targetClient.query(
          `ALTER TABLE public.${quoteIdentifier(tableName)} FORCE ROW LEVEL SECURITY`
        );
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        addLog(jobId, `Error forcing row-level security on ${tableName}: ${errorMessage}`);
        tableErrors.push(`${tableName} (row-level security): ${errorMessage}`);
      }
    }

    // Restore sequence positions after data copy.
    for (const sequence of migratedSequences) {
      sequenceStates.set(sequence, await readSequenceState(sourceClient, sequence));
    }
    for (const [sequenceName, sequenceState] of sequenceStates.entries()) {
      try {
        await targetClient.query(`SELECT setval($1::regclass, $2, $3)`, [
          sequenceName,
          sequenceState.lastValue,
          sequenceState.isCalled,
        ]);
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        addLog(
          jobId,
          `Warning: failed to update sequence value for ${sequenceName}: ${errorMessage}`
        );
      }
    }

    if (tableErrors.length > 0) {
      throw new Error(
        `PostgreSQL migration completed with ${tableErrors.length} table metadata/data errors: ${tableErrors.join(
          " | "
        )}`
      );
    }

    addLog(jobId, "Migration completed successfully!");
    updateJob(jobId, { status: "completed", progress: 100 });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("Migration failed:", error);
    addLog(jobId, `Error: ${errorMessage}`);
    updateJob(jobId, { status: "failed", error: errorMessage });
  } finally {
    await closeQuietly(sourceClient);
    await closeQuietly(targetClient);
  }
};
