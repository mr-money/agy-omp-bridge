import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import {
  startOmpJob,
  waitForJob,
  cancelJob,
  shutdownAllJobs,
} from "../src/omp-runner.mjs";
import { isPidAlive, listJobs } from "../src/store.mjs";
import { removeWorktree } from "../src/workspace.mjs";
import { createMcpServer } from "../src/mcp.mjs";
import { TOOL_DEFINITIONS, callTool } from "../src/tools.mjs";

const MOCK_OMP_SOURCE = `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const getFlag = (name) => {
  const idx = args.indexOf(name);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;
};

const scenario = process.env.MOCK_OMP_SCENARIO || "utf8-and-model";
const cwd = getFlag("--cwd") || process.cwd();
const sessionId = getFlag("--session-id") || getFlag("-r") || "mock-session-1";
const model = getFlag("--model") || "default-mock-model";
const promptArg = args.find((a) => a.startsWith("@"));
const promptText = promptArg ? fs.readFileSync(promptArg.slice(1), "utf8") : "";

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

emit({ type: "session", id: sessionId });
emit({
  type: "message_start",
  message: { role: "assistant", model, provider: "mock-provider" },
});

if (scenario === "utf8-and-model") {
  const text = "你好世界：中文分片解码测试🚀 model=" + model;
  const line = Buffer.from(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        model,
        provider: "mock-provider",
        stopReason: "stop",
        content: [{ type: "text", text }],
      },
    }) + "\\n",
    "utf8"
  );
  const split = line.indexOf(Buffer.from("你", "utf8")) + 1;
  process.stdout.write(line.subarray(0, split));
  setTimeout(() => {
    process.stdout.write(line.subarray(split));
    emit({ type: "agent_end" });
    process.exit(0);
  }, 30);
} else if (scenario === "large-log") {
  for (let i = 0; i < 40; i++) {
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "x".repeat(120) },
    });
  }
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      model,
      provider: "mock-provider",
      stopReason: "stop",
      content: [{ type: "text", text: "final-after-log-cap" }],
    },
  });
  emit({ type: "agent_end" });
  process.exit(0);
} else if (scenario === "hang") {
  emit({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "hanging..." },
  });
  setInterval(() => {}, 60_000);
} else if (scenario === "worktree-write") {
  const fileName = promptText.includes("TURN2") ? "turn2.txt" : "turn1.txt";
  fs.writeFileSync(path.join(cwd, fileName), "written:" + fileName + "\\n", "utf8");
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      model,
      provider: "mock-provider",
      stopReason: "stop",
      content: [{ type: "text", text: "wrote " + fileName + " in " + cwd }],
    },
  });
  emit({ type: "agent_end" });
  process.exit(0);
} else {
  process.stderr.write("unknown scenario: " + scenario + "\\n");
  process.exit(2);
}
`;

const ENV_KEYS = [
  "OMP_BIN",
  "OMP_BRIDGE_HOME",
  "OMP_ALLOWED_MODELS",
  "OMP_BRIDGE_MAX_LOG_BYTES",
  "OMP_BRIDGE_TIMEOUT_GRACE_MS",
  "OMP_BRIDGE_AUTO_CLEANUP",
  "MOCK_OMP_SCENARIO",
];

async function withMockOmp(fn) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-e2e-"));
  const bridgeHome = path.join(baseDir, "bridge-home");
  const workDir = path.join(baseDir, "work");
  const mockBin = path.join(baseDir, "mock-omp.mjs");
  fs.mkdirSync(bridgeHome, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(mockBin, MOCK_OMP_SOURCE, "utf8");

  process.env.OMP_BIN = mockBin;
  process.env.OMP_BRIDGE_HOME = bridgeHome;
  process.env.OMP_BRIDGE_AUTO_CLEANUP = "0";
  delete process.env.OMP_ALLOWED_MODELS;
  delete process.env.OMP_BRIDGE_MAX_LOG_BYTES;
  delete process.env.OMP_BRIDGE_TIMEOUT_GRACE_MS;

  try {
    await fn({ baseDir, bridgeHome, workDir, mockBin });
  } finally {
    shutdownAllJobs();
    await new Promise((r) => setTimeout(r, 80));
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    try {
      fs.rmSync(baseDir, { recursive: true, force: true });
    } catch {
      // Ignore transient cleanup race on Windows.
    }
  }
}

async function waitUntilDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

test("E2E: mock omp decodes split UTF-8 Chinese chunks, forwards allowed model, and rejects disallowed model", async () => {
  await withMockOmp(async ({ workDir }) => {
    process.env.MOCK_OMP_SCENARIO = "utf8-and-model";
    process.env.OMP_ALLOWED_MODELS = "deepseek/deepseek-chat";

    assert.throws(
      () =>
        startOmpJob({
          mode: "discuss",
          cwd: workDir,
          message: "check",
          model: "openai/gpt-5",
        }),
      (err) => err?.code === "model_not_allowed"
    );

    const job = startOmpJob({
      mode: "discuss",
      cwd: workDir,
      message: "你好",
      model: "deepseek/deepseek-chat",
      maxTime: "30s",
    });
    const res = await waitForJob(job.jobId, { waitSec: 10 });
    assert.equal(res.status, "done");
    assert.equal(res.model, "deepseek/deepseek-chat");
    assert.equal(res.reply, "你好世界：中文分片解码测试🚀 model=deepseek/deepseek-chat");
    assert.equal(res.reply.includes("\uFFFD"), false);
  });
});

test("E2E: mock omp caps log file size while still parsing final reply", async () => {
  await withMockOmp(async ({ workDir }) => {
    process.env.MOCK_OMP_SCENARIO = "large-log";
    process.env.OMP_BRIDGE_MAX_LOG_BYTES = "512";

    const job = startOmpJob({
      mode: "discuss",
      cwd: workDir,
      message: "big log",
      maxTime: "30s",
    });
    const res = await waitForJob(job.jobId, { waitSec: 10 });
    assert.equal(res.status, "done");
    assert.equal(res.reply, "final-after-log-cap");
    assert.equal(res.log_truncated, true);

    const logText = fs.readFileSync(res.log_path, "utf8");
    assert.match(logText, /Log truncated after reaching 512 bytes limit/);
    assert.ok(Buffer.byteLength(logText, "utf8") < 700);
  });
});

test("E2E: bridge hard timeout kills hanging mock omp process", async () => {
  await withMockOmp(async ({ workDir }) => {
    process.env.MOCK_OMP_SCENARIO = "hang";
    process.env.OMP_BRIDGE_TIMEOUT_GRACE_MS = "150";

    const job = startOmpJob({
      mode: "discuss",
      cwd: workDir,
      message: "hang forever",
      maxTime: "1s",
    });
    const res = await waitForJob(job.jobId, { waitSec: 10 });
    assert.equal(res.status, "error");
    assert.equal(res.exit_code !== 0 || res.error?.includes("Timed out"), true);
    assert.match(res.error || "", /Timed out after 1s/);
    const jobs = listJobs({ limit: 10 });
    const saved = jobs.find((j) => j.jobId === job.jobId);
    assert.equal(saved.phase, "timeout");
    assert.equal(saved.interrupted, true);
    assert.equal(await waitUntilDead(job.pid), true);
  });
});

test("E2E: cancelJob and MCP notifications/cancelled kill running mock omp process", async () => {
  await withMockOmp(async ({ workDir }) => {
    process.env.MOCK_OMP_SCENARIO = "hang";

    // (a) Direct waitForJob -> cancelJob flow.
    const job = startOmpJob({
      mode: "discuss",
      cwd: workDir,
      message: "hang then cancel",
      maxTime: "30s",
    });
    const running = await waitForJob(job.jobId, { waitSec: 1 });
    assert.equal(running.status, "running");
    const cancelled = cancelJob(job.jobId);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(await waitUntilDead(job.pid), true);

    // (b) MCP notifications/cancelled flow.
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const responses = [];
    let buf = "";
    stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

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
        id: 99,
        method: "tools/call",
        params: {
          name: "omp_discuss",
          arguments: { cwd: workDir, message: "hang via mcp", wait_sec: 15, max_time: "30s" },
        },
      }) + "\n"
    );

    let mcpJob = null;
    const findDeadline = Date.now() + 2000;
    while (Date.now() < findDeadline) {
      mcpJob = listJobs({ limit: 10 }).find((j) => j.jobId !== job.jobId);
      if (mcpJob?.pid) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(mcpJob?.pid, "Expected MCP call to spawn a tracked mock omp job");

    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 99, reason: "abort from client" },
      }) + "\n"
    );

    assert.equal(await waitUntilDead(mcpJob.pid), true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(responses.length, 0);
    const afterJob = listJobs({ limit: 10 }).find((j) => j.jobId === mcpJob.jobId);
    assert.equal(afterJob.status, "cancelled");
  });
});

test("E2E: execute with use_worktree isolates edits and reuses the same worktree on resume", async () => {
  await withMockOmp(async ({ workDir }) => {
    process.env.MOCK_OMP_SCENARIO = "worktree-write";

    const git = (...args) =>
      spawnSync("git", ["-C", workDir, ...args], { encoding: "utf8", windowsHide: true });
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test User");
    fs.writeFileSync(path.join(workDir, "README.md"), "init\n", "utf8");
    git("add", "README.md");
    git("commit", "-m", "init");

    const job1 = startOmpJob({
      mode: "execute",
      cwd: workDir,
      message: "TURN1 create file",
      useWorktree: true,
      maxTime: "30s",
    });
    const res1 = await waitForJob(job1.jobId, { waitSec: 10 });
    assert.equal(res1.status, "done");
    assert.equal(res1.use_worktree, true);
    assert.ok(res1.worktree_path);
    assert.equal(fs.existsSync(path.join(workDir, "turn1.txt")), false);
    assert.equal(fs.existsSync(path.join(res1.worktree_path, "turn1.txt")), true);
    assert.deepEqual(res1.changed_files, ["turn1.txt"]);
    assert.deepEqual(res1.untracked_files, ["turn1.txt"]);

    const job2 = startOmpJob({
      mode: "execute",
      cwd: workDir,
      sessionId: res1.session_id,
      message: "TURN2 create second file",
      maxTime: "30s",
    });
    const res2 = await waitForJob(job2.jobId, { waitSec: 10 });
    assert.equal(res2.status, "done");
    assert.equal(res2.use_worktree, true);
    assert.equal(res2.worktree_path, res1.worktree_path);
    assert.equal(fs.existsSync(path.join(workDir, "turn2.txt")), false);
    assert.equal(fs.existsSync(path.join(res2.worktree_path, "turn2.txt")), true);
    assert.deepEqual(res2.changed_files, ["turn2.txt"]);
    assert.deepEqual(res2.untracked_files, ["turn2.txt"]);

    const expectedGitRoot = path.resolve(git("rev-parse", "--show-toplevel").stdout.trim());
    const savedJobs = listJobs({ limit: 10 });
    const savedJob1 = savedJobs.find((j) => j.jobId === job1.jobId);
    const savedJob2 = savedJobs.find((j) => j.jobId === job2.jobId);
    assert.equal(savedJob1.gitRoot, expectedGitRoot);
    assert.equal(savedJob2.gitRoot, expectedGitRoot);
    assert.notEqual(savedJob2.gitRoot, res1.worktree_path);

    removeWorktree(savedJob2.gitRoot, savedJob2.worktreePath);
    assert.equal(fs.existsSync(res1.worktree_path), false);
  });
});
