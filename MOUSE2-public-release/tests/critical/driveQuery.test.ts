import test from "node:test";
import assert from "node:assert/strict";
import { driveQueryString } from "../../server/googleDrive";

test("Drive query values: quotes and backslashes are escaped so a session name cannot change the query", () => {
  assert.equal(driveQueryString("Survey 1"), "Survey 1");
  assert.equal(driveQueryString("x' or name contains '"), "x\\' or name contains \\'");
  assert.equal(driveQueryString("a\\'b"), "a\\\\\\'b");
});
