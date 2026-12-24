import { Client } from "pg";
import { ROUTINE_ARGUMENTS, routineKind } from "./definitions";
import { readServerVersion } from "./source";

const PUBLIC = "PUBLIC";

interface IGrant {
  object: string;
  grantee: string;
  privilege: string;
  grantable: boolean;
}

export interface IAccess {
  roles: Set<string>;
  grants: IGrant[];
}

/** Reads who else may use the given views and routines, named by their `identity`. */
export const readAccess = async (client: Client, objects: string[]): Promise<IAccess> => {
  const serverVersion = await readServerVersion(client);
  const roles = await client.query<{ name: string }>("SELECT quote_ident(rolname) AS name FROM pg_roles");
  const grants = await client.query<IGrant>(
    `SELECT o.object, CASE WHEN a.grantee = 0 THEN '${PUBLIC}' ELSE quote_ident(r.rolname) END AS grantee,
       a.privilege_type AS privilege, a.is_grantable AS grantable
     FROM (
       SELECT 'TABLE ' || quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS object,
         coalesce(c.relacl, acldefault('r', c.relowner)) AS acl, c.relowner AS owner
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('v', 'm')
       UNION ALL
       SELECT CASE WHEN ${routineKind(serverVersion)} = 'p' THEN 'PROCEDURE ' ELSE 'FUNCTION ' END
           || quote_ident(n.nspname) || '.' || quote_ident(p.proname) || ${ROUTINE_ARGUMENTS},
         coalesce(p.proacl, acldefault('f', p.proowner)), p.proowner
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
     ) o
     CROSS JOIN LATERAL aclexplode(o.acl) a
     LEFT JOIN pg_roles r ON r.oid = a.grantee
     WHERE o.object = ANY($1::text[]) AND a.grantee <> o.owner AND (a.grantee = 0 OR r.oid IS NOT NULL)`,
    [objects]
  );
  return { roles: new Set([PUBLIC, ...roles.rows.map((row) => row.name)]), grants: grants.rows };
};

const describe = ({ object, grantee, privilege, grantable }: IGrant): string =>
  [object, grantee, privilege, grantable].join("\n");

/**
 * Gives every role that exists on both servers the access it has in the source. New objects start
 * out open to PUBLIC or to a provider's default roles, which may be more than the source allowed.
 * Roles that only the target has keep that default, except on `guarded` objects, which can show
 * them rows that the policies on the tables hide. Returns what could not be done or was taken away.
 */
export const copyAccess = async (
  target: Client,
  source: IAccess,
  objects: string[],
  guarded: Set<string>
): Promise<string[]> => {
  const leftOut: string[] = [];
  const current = await readAccess(target, objects);
  const wanted = new Set(source.grants.map(describe));
  const present = new Set(current.grants.map(describe));

  for (const object of objects) {
    const excess = current.grants.filter(
      (grant) =>
        grant.object === object &&
        (source.roles.has(grant.grantee) || guarded.has(object)) &&
        !wanted.has(describe(grant))
    );
    const statements = [
      ...excess.map((grant) => `REVOKE ${grant.privilege} ON ${object} FROM ${grant.grantee}`),
      ...source.grants
        .filter((grant) => grant.object === object && current.roles.has(grant.grantee) && !present.has(describe(grant)))
        .map(
          (grant) =>
            `GRANT ${grant.privilege} ON ${object} TO ${grant.grantee}${grant.grantable ? " WITH GRANT OPTION" : ""}`
        ),
    ];
    if (statements.length === 0) continue;
    try {
      await target.query(statements.join("; "));
      const closed = new Set(excess.map(({ grantee }) => grantee).filter((grantee) => !source.roles.has(grantee)));
      if (closed.size > 0) {
        leftOut.push(`access to ${object} for ${[...closed].join(", ")} (it could show them rows that policies hide)`);
      }
    } catch (error) {
      leftOut.push(`permissions on ${object}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return leftOut;
};
