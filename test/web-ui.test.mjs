import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJobLog, buildSessionSummaries, buildSessionDetail } from "../src/log-parser.mjs";
import { createUiServer, startUiServer, getUiUrl } from "../src/web-ui.mjs";
import { PassThrough } from "node:stream";
import { saveJob, jobPaths } from "../src/store.mjs";

async function withTempBridgeHome(fn) {
  const prev = process.env.OMP_BRIDGE_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ui-test-"));
  process.env.OMP_BRIDGE_HOME = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.OMP_BRIDGE_HOME;
    else process.env.OMP_BRIDGE_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("parseJobLog parses thinking, tool calls, replies, and ignores partial trailing JSON", () => {
  const log = [
    JSON.stringify({
      type: "message_start",
      message: { role: "assistant", model: "demo-model", provider: "demo-provider" },
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        model: "demo-model",
        provider: "demo-provider",
        content: [
          { type: "thinking", thinking: "Need to inspect note.txt first.", duration: 1200 },
        ],
      },
    }),
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "read",
      args: { path: "note.txt" },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "alpha=42" }] },
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done reading note.txt." }],
      },
    }),
    '{"type":"message_update","partial":true',
  ].join("\n");

  const parsed = parseJobLog(log);
  assert.equal(parsed.model, "demo-model");
  assert.equal(parsed.provider, "demo-provider");
  assert.equal(parsed.steps.length, 3);
  assert.equal(parsed.steps[0].kind, "thinking");
  assert.equal(parsed.steps[0].durationMs, 1200);
  assert.equal(parsed.steps[1].kind, "tool");
  assert.equal(parsed.steps[1].status, "done");
  assert.equal(parsed.steps[1].summary, "note.txt");
  assert.equal(parsed.steps[1].resultText, "alpha=42");
  assert.equal(parsed.steps[2].kind, "text");
  assert.equal(parsed.steps[2].text, "Done reading note.txt.");
});

test("web UI server serves HTML and session/detail APIs", async () => {
  await withTempBridgeHome(async () => {
    const jobId = "job_ui_1";
    const paths = jobPaths(jobId);
    saveJob({
      jobId,
      sessionId: "sess-ui-1",
      mode: "execute",
      cwd: path.resolve(os.tmpdir()),
      useWorktree: false,
      status: "done",
      phase: "done",
      model: "demo-model",
      provider: "demo-provider",
      toolsUsed: ["write"],
      changedFiles: ["hello.txt"],
      untrackedFiles: ["hello.txt"],
      diffStat: "",
      reply: "Created hello.txt",
      startedAt: "2026-12-19T05:00:00.000Z",
      endedAt: "2026-12-19T05:00:05.000Z",
      elapsedSec: 5,
      logPath: paths.log,
      promptPath: paths.prompt,
    });
    fs.writeFileSync(paths.prompt, "Create hello.txt", "utf8");
    fs.writeFileSync(
      paths.log,
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "tw",
        toolName: "write",
        args: { path: "hello.txt", content: "hi" },
      }) +
        "\n" +
        JSON.stringify({
          type: "tool_execution_end",
          toolCallId: "tw",
          toolName: "write",
          isError: false,
          result: { content: [{ type: "text", text: "ok" }] },
        }) +
        "\n",
      "utf8"
    );

    const summaries = buildSessionSummaries([
      JSON.parse(fs.readFileSync(paths.json, "utf8")),
    ]);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].changedFilesCount, 1);

    const detail = buildSessionDetail("sess-ui-1", [
      JSON.parse(fs.readFileSync(paths.json, "utf8")),
    ]);
    assert.equal(detail.turns[0].prompt, "Create hello.txt");
    assert.equal(detail.turns[0].steps[0].name, "write");

    const server = createUiServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    try {
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /agy-omp-bridge/);

      const listRes = await fetch(`${base}/api/sessions`);
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.sessions.length, 1);
      assert.equal(listJson.sessions[0].sessionId, "sess-ui-1");

      const detailRes = await fetch(`${base}/api/sessions/sess-ui-1`);
      assert.equal(detailRes.status, 200);
      const detailJson = await detailRes.json();
      assert.equal(detailJson.turns.length, 1);
      assert.deepEqual(detailJson.allChangedFiles, ["hello.txt"]);

      const notFoundRes = await fetch(`${base}/api/sessions/does-not-exist`);
      assert.equal(notFoundRes.status, 404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("startUiServer ignores EADDRINUSE safely when ignorePortInUse is true", async () => {
  const first = createUiServer();
  await new Promise((resolve) => first.listen(0, "127.0.0.1", resolve));
  const { port } = first.address();
  const logStream = new PassThrough();
  let logged = "";
  logStream.on("data", (c) => { logged += c.toString("utf8"); });

  const second = startUiServer({
    port,
    host: "127.0.0.1",
    logStream,
    ignorePortInUse: true,
    unref: true,
  });

  await new Promise((r) => setTimeout(r, 80));
  try {
    assert.match(logged, /already in use/);
    assert.equal(getUiUrl(), `http://127.0.0.1:${port}`);
  } finally {
    second.close();
    await new Promise((resolve) => first.close(resolve));
  }
});

test("buildSessionSummaries deduplicates changedFiles and keeps first-turn preview", async () => {
  await withTempBridgeHome(async () => {
    const p1 = jobPaths("job_sum_1");
    const p2 = jobPaths("job_sum_2");
    fs.mkdirSync(path.dirname(p1.prompt), { recursive: true });
    fs.writeFileSync(p1.prompt, "Initial turn prompt", "utf8");
    fs.writeFileSync(p2.prompt, "Follow-up turn prompt", "utf8");

    const j1 = {
      jobId: "job_sum_1",
      sessionId: "sess-sum",
      mode: "execute",
      cwd: path.resolve(os.tmpdir()),
      status: "done",
      phase: "done",
      changedFiles: ["a.js", "b.js"],
      toolsUsed: ["edit"],
      startedAt: "2026-12-19T05:00:00.000Z",
      endedAt: "2026-12-19T05:00:05.000Z",
      elapsedSec: 5,
      promptPath: p1.prompt,
    };
    const j2 = {
      jobId: "job_sum_2",
      sessionId: "sess-sum",
      mode: "execute",
      cwd: path.resolve(os.tmpdir()),
      status: "done",
      phase: "done",
      changedFiles: ["b.js", "c.js"],
      toolsUsed: ["write"],
      startedAt: "2026-12-19T05:01:00.000Z",
      endedAt: "2026-12-19T05:01:07.000Z",
      elapsedSec: 7,
      promptPath: p2.prompt,
    };

    // Pass newest-first (as listJobs returns) to verify preview still picks turn 1.
    const [summary] = buildSessionSummaries([j2, j1]);
    assert.equal(summary.turnCount, 2);
    assert.equal(summary.changedFilesCount, 3);
    assert.equal(summary.totalElapsedSec, 12);
    assert.equal(summary.preview, "Initial turn prompt");
  });
});

test("buildSessionSummaries reads prompt head instead of tail when prompt exceeds 4KB", async () => {
  await withTempBridgeHome(async () => {
    const p = jobPaths("job_long_prompt");
    fs.mkdirSync(path.dirname(p.prompt), { recursive: true });
    fs.writeFileSync(
      p.prompt,
      `HEAD_START_MARKER ${"a".repeat(5000)} TAIL_END_MARKER`,
      "utf8"
    );
    const [summary] = buildSessionSummaries([
      {
        jobId: "job_long_prompt",
        sessionId: "sess-long-prompt",
        mode: "discuss",
        cwd: path.resolve(os.tmpdir()),
        status: "done",
        phase: "done",
        startedAt: "2026-12-19T05:00:00.000Z",
        endedAt: "2026-12-19T05:00:05.000Z",
        elapsedSec: 5,
        promptPath: p.prompt,
      },
    ]);
    assert.ok(summary.preview.startsWith("HEAD_START_MARKER"));
    assert.equal(summary.preview.includes("TAIL_END_MARKER"), false);
  });
});

test("startUiServer falls back safely on invalid port", async () => {
  const logStream = new PassThrough();
  let logged = "";
  logStream.on("data", (c) => { logged += c.toString("utf8"); });

  const server = startUiServer({
    port: 70000,
    host: "127.0.0.1",
    logStream,
    ignorePortInUse: true,
    unref: true,
  });

  await new Promise((r) => setTimeout(r, 80));
  try {
    assert.match(logged, /Invalid Web UI port/);
  } finally {
    server.close();
  }
});
