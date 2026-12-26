import { Client } from "pg";
import { ICopyPlan } from "./copyPlan";
import { ROUTINE_ARGUMENTS } from "./definitions";
import { IRelationName, qualify } from "./names";

export interface IDependent {
  classId: string;
  objectId: string;
  columnId: number;
  // As PostgreSQL describes it, such as "view recent" or "column note of table audit".
  label: string;
}

export interface IInheritanceLink {
  parent: IRelationName;
  child: IRelationName;
  // Set when the child is a partition.
  bound: string | null;
}

interface ICascaded extends IDependent {
  schema: string | null;
  name: string | null;
  // r, p, v, m or f for a relation or something on it, c for a type.
  kind: string | null;
  isRecreated: boolean;
}

/**
 * Follows pg_depend to everything that DROP ... CASCADE on some tables, views or types would take
 * away. Foreign keys, partitions and child tables are missing on purpose: a copy saves those.
 */
const readCascade = async (
  target: Client,
  catalog: "pg_class" | "pg_type",
  dropped: IRelationName[],
  { tables, views, routines, sequences }: ICopyPlan,
  types: IRelationName[]
): Promise<ICascaded[]> => {
  const start =
    catalog === "pg_class"
      ? "JOIN pg_class o ON o.relnamespace = n.oid AND o.relname = t.name AND o.relkind IN ('r', 'p', 'v', 'm')"
      : "JOIN pg_type o ON o.typnamespace = n.oid AND o.typname = t.name";
  const relations = [...tables, ...views];
  const kept = sequences.filter((sequence) => !sequence.isIdentity);
  const result = await target.query<ICascaded>(
    `WITH RECURSIVE dropped (class_id, object_id, column_id) AS (
       SELECT '${catalog}'::regclass::oid, o.oid, 0
       FROM unnest($1::text[], $2::text[]) AS t (schema, name)
       JOIN pg_namespace n ON n.nspname = t.schema ${start}
       UNION
       -- A view depends on its tables through its rule.
       SELECT CASE WHEN r.oid IS NULL THEN d.classid ELSE 'pg_class'::regclass::oid END,
         coalesce(r.ev_class, d.objid),
         CASE WHEN r.oid IS NULL THEN d.objsubid ELSE 0 END
       FROM dropped x
       JOIN pg_depend d ON d.refclassid = x.class_id AND d.refobjid = x.object_id
         AND (x.column_id = 0 OR d.refobjsubid = x.column_id) AND d.deptype NOT IN ('e', 'p', 'x', 'P', 'S', 'I')
       LEFT JOIN pg_rewrite r ON d.classid = 'pg_rewrite'::regclass AND r.oid = d.objid AND r.rulename = '_RETURN'
       WHERE NOT (
         d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.objsubid = 0
         AND EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = d.objid AND i.inhparent = d.refobjid)
       )
       -- The counters of a copy are released from their table first.
       AND NOT (
         d.classid = 'pg_class'::regclass AND EXISTS (
           SELECT 1 FROM unnest($6::text[], $7::text[]) AS q (schema, name)
           JOIN pg_namespace qn ON qn.nspname = q.schema
           JOIN pg_class qc ON qc.relnamespace = qn.oid AND qc.relname = q.name AND qc.relkind = 'S'
           WHERE qc.oid = d.objid
         )
       )
     ),
     placed AS (
       SELECT x.*, con.contype AS constraint_type, con.contypid AS domain, tg.tgisinternal AS is_internal,
         coalesce(nullif(con.conrelid, 0), tg.tgrelid, pol.polrelid, def.adrelid, rw.ev_class,
           CASE WHEN x.class_id = 'pg_class'::regclass THEN x.object_id END) AS relation
       FROM dropped x
       LEFT JOIN pg_constraint con ON x.class_id = 'pg_constraint'::regclass AND con.oid = x.object_id
       LEFT JOIN pg_trigger tg ON x.class_id = 'pg_trigger'::regclass AND tg.oid = x.object_id
       LEFT JOIN pg_policy pol ON x.class_id = 'pg_policy'::regclass AND pol.oid = x.object_id
       LEFT JOIN pg_attrdef def ON x.class_id = 'pg_attrdef'::regclass AND def.oid = x.object_id
       LEFT JOIN pg_rewrite rw ON x.class_id = 'pg_rewrite'::regclass AND rw.oid = x.object_id
     )
     SELECT placed.class_id::text AS "classId", placed.object_id::text AS "objectId", placed.column_id AS "columnId",
       pg_describe_object(placed.class_id, placed.object_id, placed.column_id) AS label,
       n.nspname::text AS schema, coalesce(c.relname, t.typname)::text AS name,
       CASE WHEN t.oid IS NULL THEN c.relkind::text ELSE 'c' END AS kind,
       CASE
         WHEN t.oid IS NOT NULL OR c.relkind = 'c'
           THEN (n.nspname::text, coalesce(c.relname, t.typname)::text) IN (SELECT * FROM unnest($8::text[], $9::text[]))
         WHEN c.oid IS NOT NULL
           THEN (n.nspname::text, c.relname::text) IN (SELECT * FROM unnest($3::text[], $4::text[]))
         ELSE EXISTS (
           SELECT 1 FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace
           WHERE placed.class_id = 'pg_proc'::regclass AND p.oid = placed.object_id
             AND quote_ident(pn.nspname) || '.' || quote_ident(p.proname) || ${ROUTINE_ARGUMENTS} = ANY($5::text[])
         )
       END AS "isRecreated"
     FROM placed
     LEFT JOIN pg_class c ON c.oid = placed.relation
     LEFT JOIN pg_type t ON placed.class_id = 'pg_type'::regclass AND t.oid = placed.object_id
     LEFT JOIN pg_namespace n ON n.oid = coalesce(c.relnamespace, t.typnamespace)
     WHERE (c.oid IS NULL OR c.relkind IN ('r', 'p', 'v', 'm', 'f') OR (c.relkind = 'c' AND placed.column_id > 0))
       -- Row types, arrays and the checks of a domain come and go with what they belong to.
       AND coalesce(placed.domain, 0) = 0
       AND (t.oid IS NULL OR (t.typelem = 0 AND NOT EXISTS (
         SELECT 1 FROM pg_class rt WHERE rt.oid = t.typrelid AND rt.relkind <> 'c'
       )))
       AND placed.constraint_type IS DISTINCT FROM 'f' AND placed.is_internal IS NOT TRUE
       AND NOT EXISTS (
         SELECT 1 FROM dropped home
         WHERE home.class_id = 'pg_class'::regclass AND home.column_id = 0 AND home.object_id = placed.relation
           AND (placed.class_id <> 'pg_class'::regclass OR placed.column_id > 0)
       )
     ORDER BY label`,
    [
      dropped.map(({ schema }) => schema),
      dropped.map(({ name }) => name),
      relations.map(({ schema }) => schema),
      relations.map(({ name }) => name),
      routines.map(({ identity }) => identity.slice(identity.indexOf(" ") + 1)),
      kept.map(({ schema }) => schema),
      kept.map(({ name }) => name),
      types.map(({ schema }) => schema),
      types.map(({ name }) => name),
    ]
  );
  return result.rows;
};

/** Finds what goes from the target with the tables and views of a plan, and does not come back. */
export const readDependents = async (target: Client, plan: ICopyPlan): Promise<IDependent[]> => {
  const cascaded = await readCascade(target, "pg_class", [...plan.tables, ...plan.views], plan, []);
  return cascaded.filter(({ isRecreated }) => !isRecreated);
};

/** Finds views that go with the tables of a plan and only come back at the end of the copy. */
export const readReplacedViews = async (target: Client, plan: ICopyPlan): Promise<IDependent[]> => {
  const cascaded = await readCascade(target, "pg_class", plan.tables, plan, []);
  return cascaded.filter(({ isRecreated, kind, columnId }) => isRecreated && columnId === 0 && (kind === "v" || kind === "m"));
};

/**
 * Finds what has to be dropped along with a type so that it can be created again: tables of the
 * plan that use it, and other types built on it. `usedBy` names anything outside the plan, which
 * means the type has to stay as it is.
 */
export const readTypeUsers = async (
  target: Client,
  type: IRelationName,
  plan: ICopyPlan
): Promise<{ types: IRelationName[]; tables: IRelationName[]; usedBy: string[] }> => {
  const types = new Map([[qualify(type), type]]);
  for (;;) {
    const before = types.size;
    const cascaded = await readCascade(target, "pg_type", [...types.values()], plan, plan.types);
    const usedBy = cascaded.filter(({ isRecreated }) => !isRecreated).map(({ label }) => label);
    if (usedBy.length > 0) return { types: [], tables: [], usedBy };

    const tables = new Map<string, IRelationName>();
    for (const { schema, name, kind } of cascaded) {
      if (schema === null || name === null) continue;
      const relation = { schema, name };
      if (kind === "c") types.set(qualify(relation), relation);
      if (kind === "r" || kind === "p") tables.set(qualify(relation), relation);
    }
    if (types.size === before) return { types: [...types.values()], tables: [...tables.values()], usedBy };
  }
};

/** Of the given objects, those that are gone now. Everything that exists has a row in pg_depend. */
export const findDeleted = async (target: Client, dependents: IDependent[]): Promise<string[]> => {
  const result = await target.query<{ label: string }>(
    `SELECT t.label FROM unnest($1::oid[], $2::oid[], $3::int[], $4::text[]) AS t (class_id, object_id, column_id, label)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_depend d
       WHERE (d.classid = t.class_id AND d.objid = t.object_id AND d.objsubid = t.column_id)
         OR (d.refclassid = t.class_id AND d.refobjid = t.object_id AND d.refobjsubid = t.column_id)
     )`,
    [
      dependents.map(({ classId }) => classId),
      dependents.map(({ objectId }) => objectId),
      dependents.map(({ columnId }) => columnId),
      dependents.map(({ label }) => label),
    ]
  );
  return result.rows.map((row) => row.label);
};

/** Finds partitions and child tables that hang between a table being replaced and one that is not. */
export const readOutsideLinks = async (
  target: Client,
  tables: IRelationName[]
): Promise<{ children: IInheritanceLink[]; parents: IInheritanceLink[] }> => {
  const result = await target.query<{
    parentSchema: string; parentName: string; childSchema: string; childName: string; bound: string | null;
  }>(
    `SELECT pn.nspname::text AS "parentSchema", p.relname::text AS "parentName",
       cn.nspname::text AS "childSchema", c.relname::text AS "childName",
       pg_get_expr(c.relpartbound, c.oid) AS bound
     FROM pg_inherits i
     JOIN pg_class p ON p.oid = i.inhparent AND p.relkind IN ('r', 'p') JOIN pg_namespace pn ON pn.oid = p.relnamespace
     JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace`
  );
  const replaced = new Set(tables.map(qualify));
  const links = result.rows.map((row) => ({
    parent: { schema: row.parentSchema, name: row.parentName },
    child: { schema: row.childSchema, name: row.childName },
    bound: row.bound,
  }));
  return {
    children: links.filter(({ parent, child }) => replaced.has(qualify(parent)) && !replaced.has(qualify(child))),
    parents: links.filter(({ parent, child }) => !replaced.has(qualify(parent)) && replaced.has(qualify(child))),
  };
};

export const unlink = ({ parent, child, bound }: IInheritanceLink): string =>
  bound === null
    ? `ALTER TABLE ${qualify(child)} NO INHERIT ${qualify(parent)}`
    : `ALTER TABLE ${qualify(parent)} DETACH PARTITION ${qualify(child)}`;

export const link = ({ parent, child, bound }: IInheritanceLink): string =>
  bound === null
    ? `ALTER TABLE ${qualify(child)} INHERIT ${qualify(parent)}`
    : `ALTER TABLE ${qualify(parent)} ATTACH PARTITION ${qualify(child)} ${bound}`;
