import { Client } from "pg";
import { quoteIdentifier } from "./connection";
import { displayName, IRelationName, qualify } from "./names";

export interface IDefinition {
  oid: string;
  schema: string;
  // Kind and name, such as "view recent" or "function add_tax(integer)".
  label: string;
  sql: string;
}

export interface IRoutine extends IDefinition {
  name: string;
  body: string;
  // Kind, name and argument types, which is what DROP, GRANT and REVOKE take.
  identity: string;
  owner: string;
  runsAsOwner: boolean;
}

export interface IView extends IDefinition, IRelationName {
  display: string;
  identity: string;
  isMaterialized: boolean;
  owner: string;
  runsAsOwner: boolean;
}

export interface IType extends IDefinition, IRelationName {
  // The values of an enum, in order.
  values: string[] | null;
}

export interface ITrigger {
  label: string;
  sql: string;
  relationOid: string;
  routineOid: string;
}

export interface ISequence extends IRelationName {
  oid: string;
  options: string;
  lastValue: string;
  isCalled: boolean;
  type: string;
  // The column that the counter belongs to. An identity column creates its own.
  owner: { tableOid: string; column: string } | null;
  isIdentity: boolean;
}

const IN_COPIED_SCHEMA = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND n.nspname <> ALL($1::text[])`;

const notOwned = (catalog: string, oid: string, types: string): string => `NOT EXISTS (
  SELECT 1 FROM pg_depend own
  WHERE own.classid = '${catalog}'::regclass AND own.objid = ${oid} AND own.deptype IN (${types})
)`;

export const ROUTINE_ARGUMENTS = "'(' || pg_get_function_identity_arguments(p.oid) || ')'";

/** One letter: f for a function, p for a procedure, a for an aggregate, w for a window function. */
export const routineKind = (serverVersion: number): string =>
  serverVersion >= 110000
    ? "p.prokind"
    : "CASE WHEN p.proisagg THEN 'a' WHEN p.proiswindow THEN 'w' ELSE 'f' END";

const PUBLIC_FIRST = "n.nspname <> 'public', n.nspname";

export const readRoutines = async (
  client: Client,
  skippedSchemas: string[],
  serverVersion: number
): Promise<IRoutine[]> => {
  const kind = routineKind(serverVersion);
  const result = await client.query<IRoutine & { closed: boolean }>(
    `SELECT p.oid::text, n.nspname::text AS schema, p.proname::text AS name, p.prosrc AS body,
       r.kind || ' ' || p.oid::regprocedure::text AS label,
       upper(r.kind) || ' ' || quote_ident(n.nspname) || '.' || quote_ident(p.proname)
         || ${ROUTINE_ARGUMENTS} AS identity,
       pg_get_functiondef(p.oid) AS sql, pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS "runsAsOwner",
       NOT EXISTS (
         SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0
       ) AS closed
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     CROSS JOIN LATERAL (SELECT CASE WHEN ${kind} = 'p' THEN 'procedure' ELSE 'function' END AS kind) r
     WHERE ${IN_COPIED_SCHEMA} AND ${kind} <> 'a' AND ${notOwned("pg_proc", "p.oid", "'e', 'i'")}
     ORDER BY ${PUBLIC_FIRST}, p.proname, label`,
    [skippedSchemas]
  );
  // Every new function is open to everyone, so a closed one is closed in the same step.
  return result.rows.map(({ closed, ...routine }) => ({
    ...routine,
    sql: closed ? `${routine.sql}; REVOKE ALL ON ${routine.identity} FROM PUBLIC` : routine.sql,
  }));
};

export const readViews = async (client: Client, skippedSchemas: string[]): Promise<IView[]> => {
  const result = await client.query<
    Omit<IView, "sql" | "label" | "runsAsOwner"> & { definition: string; options: string[] | null; isPopulated: boolean }
  >(
    `SELECT c.oid::text, n.nspname::text AS schema, c.relname::text AS name, c.oid::regclass::text AS display,
       'TABLE ' || quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS identity,
       c.relkind = 'm' AS "isMaterialized", c.relispopulated AS "isPopulated",
       pg_get_userbyid(c.relowner)::text AS owner, c.reloptions AS options, pg_get_viewdef(c.oid) AS definition
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('v', 'm') AND c.relpersistence <> 't'
       AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_class", "c.oid", "'e'")}
     ORDER BY ${PUBLIC_FIRST}, c.relname`,
    [skippedSchemas]
  );
  return result.rows.map(({ definition, options, isPopulated, ...view }) => {
    const kind = view.isMaterialized ? "materialized view" : "view";
    const withOptions = options?.length ? ` WITH (${options.join(", ")})` : "";
    const query = definition.trim().replace(/;$/, "");
    const withData = view.isMaterialized ? ` WITH ${isPopulated ? "" : "NO "}DATA` : "";
    return {
      ...view,
      label: `${kind} ${displayName(view)}`,
      runsAsOwner: !options?.some((option) => /^security_invoker=(true|on|yes|1)$/i.test(option)),
      sql: `CREATE ${kind.toUpperCase()} ${qualify(view)}${withOptions} AS ${query}${withData}`,
    };
  });
};

const TRIGGER_STATE: Record<string, string> = { D: "DISABLE", R: "ENABLE REPLICA", A: "ENABLE ALWAYS" };

export const readTriggers = async (client: Client, relationOids: string[]): Promise<ITrigger[]> => {
  const result = await client.query<
    IRelationName & { trigger: string; state: string; isView: boolean; sql: string; relationOid: string; routineOid: string }
  >(
    `SELECT t.tgname::text AS trigger, t.tgenabled AS state, n.nspname::text AS schema, c.relname::text AS name,
       c.relkind = 'v' AS "isView", pg_get_triggerdef(t.oid) AS sql,
       t.tgrelid::text AS "relationOid", t.tgfoid::text AS "routineOid"
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE t.tgrelid = ANY($1::oid[]) AND NOT t.tgisinternal
       -- Triggers that a partition got from its parent come back when it is attached.
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
         WHERE d.classid = 'pg_trigger'::regclass AND d.objid = t.oid AND d.refclassid = 'pg_trigger'::regclass
           AND d.refobjid IN (SELECT oid FROM pg_trigger WHERE tgrelid = ANY($1::oid[]))
       )
     ORDER BY ${PUBLIC_FIRST}, c.relname, t.tgname`,
    [relationOids]
  );
  return result.rows.map((row) => {
    const state = TRIGGER_STATE[row.state];
    return {
      label: `trigger ${row.trigger} on ${displayName(row)}`,
      sql: state
        ? `${row.sql}; ALTER TABLE ${qualify(row)} ${state} TRIGGER ${quoteIdentifier(row.trigger)}`
        : row.sql,
      relationOid: row.relationOid,
      routineOid: row.routineOid,
    };
  });
};

export const quoteText = (value: string): string => `'${value.replace(/'/g, "''")}'`;

export const readTypes = async (client: Client, skippedSchemas: string[]): Promise<IType[]> => {
  const enums = await client.query<IRelationName & { oid: string; labels: string[] }>(
    `SELECT t.oid::text, n.nspname::text AS schema, t.typname::text AS name,
       ARRAY(SELECT enumlabel::text FROM pg_enum WHERE enumtypid = t.oid ORDER BY enumsortorder) AS labels
     FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype = 'e' AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_type", "t.oid", "'e'")}
     ORDER BY ${PUBLIC_FIRST}, t.typname`,
    [skippedSchemas]
  );
  const domains = await client.query<IRelationName & { oid: string; base: string; default: string | null; notNull: boolean; checks: string[] }>(
    `SELECT t.oid::text, n.nspname::text AS schema, t.typname::text AS name,
       format_type(t.typbasetype, t.typtypmod) AS base, t.typdefault AS default, t.typnotnull AS "notNull",
       ARRAY(
         SELECT 'CONSTRAINT ' || quote_ident(conname) || ' ' || pg_get_constraintdef(oid)
         FROM pg_constraint WHERE contypid = t.oid AND contype = 'c' ORDER BY conname
       ) AS checks
     FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype = 'd' AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_type", "t.oid", "'e'")}
     ORDER BY ${PUBLIC_FIRST}, t.typname`,
    [skippedSchemas]
  );
  const composites = await client.query<IRelationName & { oid: string; fields: string[] }>(
    `SELECT t.oid::text, n.nspname::text AS schema, t.typname::text AS name,
       ARRAY(
         SELECT quote_ident(attname) || ' ' || format_type(atttypid, atttypmod)
         FROM pg_attribute WHERE attrelid = t.typrelid AND attnum > 0 AND NOT attisdropped ORDER BY attnum
       ) AS fields
     FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_class c ON c.oid = t.typrelid
     WHERE c.relkind = 'c' AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_type", "t.oid", "'e'")}
     ORDER BY ${PUBLIC_FIRST}, t.typname`,
    [skippedSchemas]
  );
  const ranges = await client.query<IRelationName & { oid: string; subtype: string; diff: string | null }>(
    `SELECT t.oid::text, n.nspname::text AS schema, t.typname::text AS name,
       format_type(r.rngsubtype, NULL) AS subtype,
       CASE WHEN r.rngsubdiff <> 0 THEN r.rngsubdiff::regproc::text END AS diff
     FROM pg_range r JOIN pg_type t ON t.oid = r.rngtypid JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE ${IN_COPIED_SCHEMA} AND ${notOwned("pg_type", "t.oid", "'e'")}
     ORDER BY ${PUBLIC_FIRST}, t.typname`,
    [skippedSchemas]
  );

  const define = (
    type: IRelationName & { oid: string },
    kind: "TYPE" | "DOMAIN",
    body: string,
    values: string[] | null = null
  ): IType => ({
    oid: type.oid,
    schema: type.schema,
    name: type.name,
    values,
    label: `type ${displayName(type)}`,
    sql: `CREATE ${kind} ${qualify(type)} AS ${body}`,
  });
  return [
    ...enums.rows.map((type) =>
      define(type, "TYPE", `ENUM (${type.labels.map(quoteText).join(", ")})`, type.labels)
    ),
    ...domains.rows.map((type) =>
      define(type, "DOMAIN", [
        type.base,
        type.default === null ? "" : `DEFAULT ${type.default}`,
        type.notNull ? "NOT NULL" : "",
        ...type.checks,
      ].join(" "))
    ),
    ...composites.rows.map((type) => define(type, "TYPE", `(${type.fields.join(", ")})`)),
    ...ranges.rows.map((type) =>
      define(type, "TYPE", `RANGE (SUBTYPE = ${type.subtype}${type.diff ? `, SUBTYPE_DIFF = ${type.diff}` : ""})`)
    ),
  ];
};

export const readSequences = async (client: Client, skippedSchemas: string[]): Promise<ISequence[]> => {
  const result = await client.query<
    IRelationName & {
      oid: string; start: string; increment: string; min: string; max: string; cache: string; cycle: boolean;
      type: string; canRead: boolean; tableOid: string | null; column: string | null; isIdentity: boolean;
    }
  >(
    `SELECT c.oid::text, n.nspname::text AS schema, c.relname::text AS name,
       s.seqstart AS start, s.seqincrement AS increment, s.seqmin AS min, s.seqmax AS max,
       s.seqcache AS cache, s.seqcycle AS cycle, format_type(s.seqtypid, NULL) AS type, has_sequence_privilege(c.oid, 'SELECT') AS "canRead",
       d.refobjid::text AS "tableOid", a.attname::text AS column, coalesce(d.deptype = 'i', false) AS "isIdentity"
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_sequence s ON s.seqrelid = c.oid
     LEFT JOIN pg_depend d
       ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i')
       AND d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0
     LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
     WHERE c.relpersistence <> 't' AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_class", "c.oid", "'e'")}
     ORDER BY ${PUBLIC_FIRST}, c.relname`,
    [skippedSchemas]
  );

  const sequences: ISequence[] = [];
  for (const row of result.rows) {
    const state = row.canRead
      ? await client.query<{ last: string; called: boolean }>(
          `SELECT last_value AS last, is_called AS called FROM ${qualify(row)}`
        )
      : null;
    sequences.push({
      oid: row.oid,
      schema: row.schema,
      name: row.name,
      options: [
        `INCREMENT BY ${row.increment}`,
        `MINVALUE ${row.min}`,
        `MAXVALUE ${row.max}`,
        `START WITH ${row.start}`,
        `CACHE ${row.cache}`,
        row.cycle ? "CYCLE" : "NO CYCLE",
      ].join(" "),
      lastValue: state?.rows[0].last ?? row.start,
      isCalled: state?.rows[0].called ?? false,
      type: row.type,
      isIdentity: row.isIdentity,
      owner: row.tableOid && row.column ? { tableOid: row.tableOid, column: row.column } : null,
    });
  }
  return sequences;
};

/** Things a copy knows about but does not recreate, such as "aggregate total(integer)". */
export const readUnsupported = async (
  client: Client,
  skippedSchemas: string[],
  serverVersion: number
): Promise<string[]> => {
  const result = await client.query<{ label: string }>(
    `SELECT 'aggregate ' || p.oid::regprocedure AS label
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE ${routineKind(serverVersion)} = 'a' AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_proc", "p.oid", "'e'")}
     UNION ALL
     SELECT 'foreign table ' || c.oid::regclass
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'f' AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_class", "c.oid", "'e'")}
     UNION ALL
     SELECT 'rule ' || r.rulename || ' on ' || c.oid::regclass
     FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE r.rulename <> '_RETURN' AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_rewrite", "r.oid", "'e'")}
       AND ${notOwned("pg_class", "c.oid", "'e'")}
     UNION ALL
     SELECT 'statistics ' || s.stxname || ' on ' || s.stxrelid::regclass
     FROM pg_statistic_ext s JOIN pg_namespace n ON n.oid = s.stxnamespace
     WHERE ${IN_COPIED_SCHEMA}
     UNION ALL
     SELECT 'operator ' || o.oid::regoperator
     FROM pg_operator o JOIN pg_namespace n ON n.oid = o.oprnamespace
     WHERE ${IN_COPIED_SCHEMA} AND ${notOwned("pg_operator", "o.oid", "'e'")}
     UNION ALL
     SELECT 'collation ' || quote_ident(n.nspname) || '.' || quote_ident(c.collname)
     FROM pg_collation c JOIN pg_namespace n ON n.oid = c.collnamespace
     WHERE ${IN_COPIED_SCHEMA} AND ${notOwned("pg_collation", "c.oid", "'e'")}
     UNION ALL
     SELECT 'collation ' || (SELECT quote_ident(collname) FROM pg_collation WHERE oid = a.attcollation) || ' of column ' || c.oid::regclass || '.' || quote_ident(a.attname)
     FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
     JOIN pg_class c ON c.oid = a.attrelid AND c.relkind IN ('r', 'p') JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attcollation <> t.typcollation
       AND ${IN_COPIED_SCHEMA} AND ${notOwned("pg_class", "c.oid", "'e'")}
     UNION ALL
     SELECT 'event trigger ' || e.evtname
     FROM pg_event_trigger e JOIN pg_proc p ON p.oid = e.evtfoid JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE ${IN_COPIED_SCHEMA} AND ${notOwned("pg_event_trigger", "e.oid", "'e'")}
     UNION ALL
     SELECT 'publication ' || pubname FROM pg_publication WHERE pubname NOT LIKE 'supabase%'
     UNION ALL
     SELECT 'trigger ' || t.tgname || ' on ' || t.tgrelid::regclass || ' (its table is not copied)'
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace skipped ON skipped.oid = c.relnamespace AND skipped.nspname = ANY($1::text[])
     JOIN pg_proc p ON p.oid = t.tgfoid
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE NOT t.tgisinternal AND ${IN_COPIED_SCHEMA}
       AND ${notOwned("pg_proc", "p.oid", "'e'")}
     UNION ALL
     SELECT 'policy ' || quote_ident(p.polname) || ' on ' || p.polrelid::regclass || ' (its table is not copied)'
     FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($1::text[]) AND ${notOwned("pg_class", "c.oid", "'e'")}`,
    [skippedSchemas]
  );
  return result.rows.map((row) => row.label);
};
