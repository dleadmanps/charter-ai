import assert from "node:assert/strict";
import { test } from "node:test";
import { quote } from "./server.js";

test("commands for agents are quoted for the agent's shell (REQ-026-5j2)", () => {
  assert.equal(quote("/home/a b/it's/cli.js", "linux"), `'/home/a b/it'\\''s/cli.js'`);
  assert.equal(quote("C:\\Users\\Ann Lee\\it's\\cli.js", "win32"), `'C:\\Users\\Ann Lee\\it''s\\cli.js'`);
});
