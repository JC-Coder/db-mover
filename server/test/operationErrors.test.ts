import "./env";
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeConnectionFailure } from "../src/lib/operationErrors";

const CASES: Array<[string, string]> = [
  ["getaddrinfo ENOTFOUND auth-db.example.com", "host_not_found"],
  ['database "auth_service" does not exist', "database_not_found"],
  ['role "app" does not exist', "auth_failed"],
  ['password authentication failed for user "app"', "auth_failed"],
  ["Access denied for user 'app'@'10.0.0.1' (using password: YES)", "auth_failed"],
  ["WRONGPASS invalid username-password pair", "auth_failed"],
  ["invalid_grant: Invalid grant: account not found", "auth_failed"],
  ["not authorized on admin to execute command", "permission_denied"],
  ["Host '1.2.3.4' is not allowed to connect to this MySQL server", "connection_refused"],
  ['no pg_hba.conf entry for host "1.2.3.4", user "app", no encryption', "connection_refused"],
  ['Realtime Database not found at "auth.firebaseio.com"', "database_not_found"],
];

test("connection failures: the reason is not confused by names in the message", () => {
  for (const [message, errorCode] of CASES) {
    assert.equal(describeConnectionFailure(new Error(message)).errorCode, errorCode, message);
  }
});

test("connection failures: credentials in an address are hidden", () => {
  const { detail } = describeConnectionFailure(new Error("cannot use mysql://root:p/a@ss@host/db"));
  assert.equal(detail, "cannot use mysql://***@host/db");
});
