import { Client } from "pg";
import { findMentionedRoutines } from "../mentions";
import { IRoutine } from "./definitions";

/** Everything inside the given relations that can refer to other objects. $1 is their oids. */
const RELATION_PARTS = `
  SELECT 'pg_class'::regclass::oid AS classid, unnest($1::oid[]) AS objid
  UNION ALL SELECT 'pg_class'::regclass::oid, indexrelid FROM pg_index WHERE indrelid = ANY($1::oid[])
  UNION ALL SELECT 'pg_attrdef'::regclass::oid, oid FROM pg_attrdef WHERE adrelid = ANY($1::oid[])
  UNION ALL SELECT 'pg_constraint'::regclass::oid, oid FROM pg_constraint WHERE conrelid = ANY($1::oid[])
  UNION ALL SELECT 'pg_trigger'::regclass::oid, oid FROM pg_trigger WHERE tgrelid = ANY($1::oid[]) AND NOT tgisinternal
  UNION ALL SELECT 'pg_policy'::regclass::oid, oid FROM pg_policy WHERE polrelid = ANY($1::oid[])
  UNION ALL SELECT 'pg_rewrite'::regclass::oid, oid FROM pg_rewrite WHERE ev_class = ANY($1::oid[])`;

/** The functions, types and sequences that the given tables cannot work without. */
export const findTableDependencies = async (
  client: Client,
  tableOids: string[],
  routines: IRoutine[]
): Promise<{ oids: Set<string>; routines: IRoutine[] }> => {
  const result = await client.query<{ oid: string }>(
    `WITH RECURSIVE needed AS (
       SELECT parts.classid, parts.objid FROM (${RELATION_PARTS}) parts
       UNION
       SELECT d.refclassid, d.refobjid
       FROM needed
       JOIN pg_depend d ON d.classid = needed.classid AND d.objid = needed.objid
       WHERE d.refclassid IN ('pg_proc'::regclass, 'pg_type'::regclass)
         OR (d.refclassid = 'pg_class'::regclass AND EXISTS (
           SELECT 1 FROM pg_class c WHERE c.oid = d.refobjid AND c.relkind = 'S'
         ))
     )
     SELECT DISTINCT objid::text AS oid FROM needed WHERE classid <> 'pg_trigger'::regclass`,
    [tableOids]
  );
  const oids = new Set(result.rows.map((row) => row.oid));
  const direct = routines.filter((routine) => oids.has(routine.oid));
  const called = new Set(findMentionedRoutines(direct.map((routine) => routine.body), routines));
  return { oids, routines: routines.filter((routine) => oids.has(routine.oid) || called.has(routine)) };
};

export interface IExtension {
  name: string;
  schema: string;
}

/** Extensions that provide something the given objects use, including inside function bodies. */
export const findRequiredExtensions = async (
  client: Client,
  relationOids: string[],
  typeOids: string[],
  routines: IRoutine[]
): Promise<IExtension[]> => {
  const recorded = await client.query<{ name: string }>(
    `WITH parts AS (
       ${RELATION_PARTS}
       UNION ALL SELECT 'pg_type'::regclass::oid, unnest($2::oid[])
       UNION ALL SELECT 'pg_class'::regclass::oid, typrelid FROM pg_type WHERE oid = ANY($2::oid[]) AND typrelid <> 0
       UNION ALL SELECT 'pg_proc'::regclass::oid, unnest($3::oid[])
     ),
     used AS (
       SELECT d.refclassid AS classid, d.refobjid AS objid
       FROM parts JOIN pg_depend d ON d.classid = parts.classid AND d.objid = parts.objid
     ),
     with_elements AS (
       SELECT classid, objid FROM used
       UNION
       SELECT used.classid, t.typelem FROM used JOIN pg_type t ON t.oid = used.objid
       WHERE used.classid = 'pg_type'::regclass AND t.typelem <> 0
     )
     SELECT DISTINCT e.extname::text AS name
     FROM with_elements u
     JOIN pg_depend m
       ON m.classid = u.classid AND m.objid = u.objid
       AND m.refclassid = 'pg_extension'::regclass AND m.deptype = 'e'
     JOIN pg_extension e ON e.oid = m.refobjid`,
    [relationOids, typeOids, routines.map((routine) => routine.oid)]
  );

  const provided = await client.query<{ extension: string; name: string }>(`
    SELECT DISTINCT e.extname::text AS extension, p.proname::text AS name
    FROM pg_extension e
    JOIN pg_depend m ON m.refclassid = 'pg_extension'::regclass AND m.refobjid = e.oid AND m.deptype = 'e'
    JOIN pg_proc p ON m.classid = 'pg_proc'::regclass AND p.oid = m.objid
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_proc builtin
      WHERE builtin.proname = p.proname AND builtin.pronamespace = 'pg_catalog'::regnamespace
    )
  `);
  const mentioned = findMentionedRoutines(
    routines.map((routine) => routine.body),
    provided.rows.map((row) => ({ ...row, body: "" }))
  );

  const required = new Set([
    ...recorded.rows.map((row) => row.name),
    ...mentioned.map((row) => row.extension),
  ]);
  return (await readExtensions(client)).filter((extension) => required.has(extension.name));
};

export const readExtensions = async (client: Client): Promise<IExtension[]> => {
  const result = await client.query<IExtension>(`
    SELECT e.extname::text AS name, n.nspname::text AS schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    ORDER BY e.extname
  `);
  return result.rows;
};
