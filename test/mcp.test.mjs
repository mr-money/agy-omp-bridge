import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createMcpServer } from "../src/mcp.mjs";
import { TOOL_DEFINITIONS, callTool } from "../src/tools.mjs";

function collectResponses(stdout) {
  const messages = [];
  let buf = "";
  stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  return messages;
}

test("MCP server handles initialize, tools/list, ping, and unknown methods", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const messages = collectResponses(stdout);

  const server = createMcpServer({
    tools: TOOL_DEFINITIONS,
    callTool,
    stdin,
    stdout,
    stderr,
  });
  server.start();

  stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }) + "\n"
  );
  stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }) + "\n");
  stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "nope/method" }) + "\n");

  await new Promise((r) => setTimeout(r, 50));

  assert.equal(messages.length, 4);
  const initRes = messages.find((m) => m.id === 1);
  assert.equal(initRes.result.serverInfo.name, "agy-omp-bridge");
  assert.equal(initRes.result.protocolVersion, "2025-06-18");

  const listRes = messages.find((m) => m.id === 2);
  const names = listRes.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["omp_discuss", "omp_execute", "omp_wait", "omp_cancel", "omp_sessions"]);
  const discussTool = listRes.result.tools.find((t) => t.name === "omp_discuss");
  assert.equal(discussTool.annotations.readOnlyHint, true);

  const pingRes = messages.find((m) => m.id === 3);
  assert.deepEqual(pingRes.result, {});

  const errRes = messages.find((m) => m.id === 4);
  assert.equal(errRes.error.code, -32601);
});
