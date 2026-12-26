import assert from "node:assert/strict";
import { test } from "node:test";
import { findReplacedObjects } from "../src/databases/mysql/replacedObjects";
import { SOURCE_SERVER, TARGET_SERVER, withMysqlDatabasePair } from "./mysqlHarness";
import { execute } from "./mysqlHarness";

const SOURCE = `
  CREATE TABLE users (id int); CREATE TABLE posts (id int); CREATE TABLE fresh (id int);
  CREATE FUNCTION add_tax(x int) RETURNS int DETERMINISTIC RETURN x;
  CREATE FUNCTION new_fn() RETURNS int DETERMINISTIC RETURN 1;
  CREATE PROCEDURE close_month() SELECT 1;
  CREATE VIEW recent AS SELECT * FROM users;
  CREATE VIEW onlysource AS SELECT * FROM users;
  CREATE VIEW blocked AS SELECT * FROM users;
  CREATE TRIGGER users_ins BEFORE INSERT ON users FOR EACH ROW SET @a = 1;`;

const TARGET = `
  CREATE TABLE Users (id int); CREATE TABLE posts (id int); CREATE TABLE unrelated (id int);
  CREATE TABLE blocked (id int);
  CREATE FUNCTION ADD_TAX(x int) RETURNS int DETERMINISTIC RETURN x;
  CREATE FUNCTION unrelated_fn() RETURNS int DETERMINISTIC RETURN 1;
  CREATE PROCEDURE close_month() SELECT 1;
  CREATE VIEW recent AS SELECT * FROM unrelated;
  CREATE VIEW old_view AS SELECT * FROM unrelated;
  CREATE TRIGGER users_ins BEFORE INSERT ON Users FOR EACH ROW SET @a = 1;`;

test("mysql: names the tables and definitions a copy would replace", () =>
  withMysqlDatabasePair(SOURCE, async ({ sourceUri, targetUri }) => {
    await execute(targetUri, TARGET);
    const all = await findReplacedObjects(sourceUri, targetUri);
    assert.deepEqual([...all.tables].sort(), ["Users", "posts"]);
    assert.deepEqual(all.definitions, ["view recent", "function ADD_TAX", "procedure close_month"]);

    const selected = await findReplacedObjects(sourceUri, targetUri, ["posts", "fresh"]);
    assert.deepEqual(selected, { tables: ["posts"], definitions: [], lost: [] });

    const withTrigger = await findReplacedObjects(sourceUri, targetUri, ["users"]);
    assert.deepEqual(withTrigger, { tables: ["Users"], definitions: [], lost: [] });
  }));

test("mysql: a target database that does not exist replaces nothing", () =>
  withMysqlDatabasePair("CREATE TABLE t (id int);", async ({ sourceUri }) => {
    const missing = `${TARGET_SERVER}/dbmover_test_missing_target`;
    assert.deepEqual(await findReplacedObjects(sourceUri, missing), { tables: [], definitions: [], lost: [] });
  }));

test("mysql: a source database that does not exist is an error", () =>
  withMysqlDatabasePair("CREATE TABLE t (id int);", async ({ targetUri }) => {
    await assert.rejects(findReplacedObjects(`${SOURCE_SERVER}/dbmover_test_missing_source`, targetUri));
  }));
