import test from "node:test";
import assert from "node:assert/strict";
import {
  createParserState,
  parseOmpJsonLine,
  buildOmpArgs,
  validateOptionalModel,
  parseMaxTimeMs,
} from "../src/omp-runner.mjs";
import { parseJobLog } from "../src/log-parser.mjs";

test("parseOmpJsonLine extracts session, metadata, and text without thinking leakage", () => {
  const state = createParserState();

  parseOmpJsonLine("not json at all", state);
  parseOmpJsonLine(
    JSON.stringify({ type: "session", id: "11111111-2222-3333-4444-555555555555" }),
    state
  );
  parseOmpJsonLine(
    JSON.stringify({
      type: "message_start",
      message: { role: "assistant", model: "my-default-model", provider: "my-provider" },
    }),
    state
  );
  parseOmpJsonLine(
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta" },
    }),
    state
  );
  assert.equal(state.phase, "thinking");

  parseOmpJsonLine(
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "read",
      args: { path: "src/index.mjs" },
    }),
    state
  );
  assert.equal(state.phase, "tool:read");
  assert.equal(state.lastTool, "read: src/index.mjs");
  assert.deepEqual(state.toolsUsed, ["read"]);

  parseOmpJsonLine(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        model: "my-default-model",
        provider: "my-provider",
        content: [
          { type: "thinking", thinking: "SECRET_INTERNAL_THOUGHT" },
          { type: "text", text: "Final concise answer." },
        ],
      },
    }),
    state
  );
  parseOmpJsonLine(
    JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "SECRET_INTERNAL_THOUGHT" },
          { type: "text", text: "Final concise answer." },
        ],
      },
    }),
    state
  );

  assert.equal(state.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(state.model, "my-default-model");
  assert.equal(state.provider, "my-provider");
  assert.equal(state.stopReason, "stop");
  assert.equal(state.lastAssistantText, "Final concise answer.");
  assert.equal(state.lastAssistantText.includes("SECRET_INTERNAL_THOUGHT"), false);
});

test("parseOmpJsonLine falls back to agent_end assistant messages", () => {
  const state = createParserState();
  parseOmpJsonLine(
    JSON.stringify({
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hidden" },
            { type: "text", text: "Fallback answer" },
          ],
        },
      ],
    }),
    state
  );
  assert.equal(state.phase, "finishing");
  assert.equal(state.lastAssistantText, "Fallback answer");
});

test("buildOmpArgs never passes --model and enforces read-only vs execute flags", () => {
  const discussArgs = buildOmpArgs({
    mode: "discuss",
    effectiveCwd: "E:/repo",
    sessionId: "abc-123",
    isResume: false,
    promptPath: "C:/tmp/p.md",
  });
  assert.equal(discussArgs.includes("--model"), false);
  assert.equal(discussArgs.includes("--thinking"), false);
  assert.equal(discussArgs.includes("--offline"), true);
  assert.equal(discussArgs.includes("--no-rules"), true);
  assert.equal(discussArgs.includes("--no-tools"), true);
  assert.equal(discussArgs.includes("--no-skills"), true);
  assert.equal(discussArgs.includes("--no-pty"), false);
  assert.deepEqual(
    discussArgs.slice(discussArgs.indexOf("--max-time"), discussArgs.indexOf("--max-time") + 2),
    ["--max-time", "3h"]
  );
  assert.equal(discussArgs.includes("--auto-approve"), false);
  assert.deepEqual(
    discussArgs.slice(discussArgs.indexOf("--tools"), discussArgs.indexOf("--tools") + 2),
    ["--tools", "read,grep,glob,find"]
  );
  assert.deepEqual(
    discussArgs.slice(discussArgs.indexOf("--session-id"), discussArgs.indexOf("--session-id") + 2),
    ["--session-id", "abc-123"]
  );

  const execArgs = buildOmpArgs({
    mode: "execute",
    effectiveCwd: "E:/repo",
    sessionId: "abc-123",
    isResume: true,
    thinking: "high",
    maxTime: "5m",
    promptPath: "C:/tmp/p2.md",
  });
  assert.equal(execArgs.includes("--model"), false);
  assert.deepEqual(
    execArgs.slice(execArgs.indexOf("-r"), execArgs.indexOf("-r") + 2),
    ["-r", "abc-123"]
  );
  assert.deepEqual(
    execArgs.slice(execArgs.indexOf("--thinking"), execArgs.indexOf("--thinking") + 2),
    ["--thinking", "high"]
  );
  assert.equal(execArgs.includes("--no-tools"), true);
  assert.equal(execArgs.includes("--no-skills"), true);
  assert.equal(execArgs.includes("--no-pty"), true);
  assert.equal(execArgs.includes("--auto-approve"), true);
  assert.deepEqual(
    execArgs.slice(execArgs.indexOf("--max-time"), execArgs.indexOf("--max-time") + 2),
    ["--max-time", "5m"]
  );
  assert.deepEqual(
    execArgs.slice(execArgs.indexOf("--tools"), execArgs.indexOf("--tools") + 2),
    ["--tools", "read,edit,write,bash,grep,glob"]
  );
});

test("buildOmpArgs forwards explicit model and validateOptionalModel checks format and allowlist", () => {
  const prev = process.env.OMP_ALLOWED_MODELS;
  try {
    delete process.env.OMP_ALLOWED_MODELS;
    assert.equal(validateOptionalModel(undefined), undefined);
    assert.equal(validateOptionalModel("   "), undefined);
    assert.equal(validateOptionalModel("deepseek/deepseek-chat"), "deepseek/deepseek-chat");

    assert.throws(
      () => validateOptionalModel("--inject"),
      (err) => err?.code === "invalid_model"
    );
    assert.throws(
      () => validateOptionalModel("bad model with spaces"),
      (err) => err?.code === "invalid_model"
    );

    const argsWithModel = buildOmpArgs({
      mode: "discuss",
      effectiveCwd: "E:/repo",
      sessionId: "abc-123",
      isResume: false,
      model: "deepseek/deepseek-chat",
      promptPath: "C:/tmp/p.md",
    });
    assert.deepEqual(
      argsWithModel.slice(argsWithModel.indexOf("--model"), argsWithModel.indexOf("--model") + 2),
      ["--model", "deepseek/deepseek-chat"]
    );

    process.env.OMP_ALLOWED_MODELS = "deepseek/deepseek-chat, deepseek/deepseek-reasoner";
    assert.equal(validateOptionalModel("DeepSeek/DeepSeek-Chat"), "DeepSeek/DeepSeek-Chat");
    assert.throws(
      () => validateOptionalModel("openai/gpt-5"),
      (err) => err?.code === "model_not_allowed"
    );
  } finally {
    if (prev === undefined) delete process.env.OMP_ALLOWED_MODELS;
    else process.env.OMP_ALLOWED_MODELS = prev;
  }
});

test("parseMaxTimeMs converts valid units and rejects zero durations", () => {
  assert.equal(parseMaxTimeMs("30"), 30_000);
  assert.equal(parseMaxTimeMs("5s"), 5_000);
  assert.equal(parseMaxTimeMs("2m"), 120_000);
  assert.equal(parseMaxTimeMs("1h"), 3_600_000);
  assert.throws(() => parseMaxTimeMs("0"), /greater than zero/);
  assert.throws(() => parseMaxTimeMs("0s"), /greater than zero/);

  const prev = process.env.OMP_BRIDGE_DEFAULT_MAX_TIME;
  try {
    delete process.env.OMP_BRIDGE_DEFAULT_MAX_TIME;
    assert.equal(parseMaxTimeMs(undefined), 3 * 3_600_000);
    process.env.OMP_BRIDGE_DEFAULT_MAX_TIME = "45m";
    assert.equal(parseMaxTimeMs(undefined), 45 * 60_000);
  } finally {
    if (prev === undefined) delete process.env.OMP_BRIDGE_DEFAULT_MAX_TIME;
    else process.env.OMP_BRIDGE_DEFAULT_MAX_TIME = prev;
  }
});

test("parseJobLog does not duplicate assistant text when turn_end mirrors message_end", () => {
  const content = [{ type: "text", text: "Single answer." }];
  const log = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", content } }),
    JSON.stringify({ type: "turn_end", message: { role: "assistant", content } }),
    JSON.stringify({ type: "agent_end" }),
  ].join("\n");
  const parsed = parseJobLog(log);
  assert.equal(parsed.steps.length, 1);
  assert.equal(parsed.steps[0].kind, "text");
  assert.equal(parsed.steps[0].text, "Single answer.");
  assert.equal(parsed.livePhase, "done");
});
