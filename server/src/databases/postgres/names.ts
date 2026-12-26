import { quoteIdentifier } from "./connection";

export interface IRelationName {
  schema: string;
  name: string;
}

export const qualify = ({ schema, name }: IRelationName): string =>
  `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;

/**
 * The name used in logs, file names and selections. Only tables outside public carry a schema, and
 * ones with a dot in their name, which is quoted so that a."b.c" is not taken for "a.b".c.
 */
export const displayName = ({ schema, name }: IRelationName): string =>
  schema === "public" && !name.includes(".")
    ? name
    : [schema, name].map((part) => (part.includes(".") ? quoteIdentifier(part) : part)).join(".");
