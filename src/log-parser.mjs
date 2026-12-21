import fs from "node:fs";
import path from "node:path";

const MAX_TOOL_RESULT_CHARS = 2500;
const MAX_THINKING_CHARS = 8000;
const MAX_ARGS_CHARS = 1200;

function truncate(str, max) {
  if (!str || typeof str !== "string") return "";
  return str.length <= max ? str : `${str.slice(0, max)}\n...(已截断，共 ${str.length} 字符)`;
}

function safeJsonPreview(val, max = MAX_ARGS_CHARS) {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return truncate(val, max);
  try {
    return truncate(JSON.stringify(val, null, 2), max);
  } catch {
    return truncate(String(val), max);
  }
}

function extractResultText(result) {
  if (!result) return "";
  if (typeof result === "string") return truncate(result, MAX_TOOL_RESULT_CHARS);
  if (Array.isArray(result.content)) {
    const parts = [];
    for (const block of result.content) {
      if (block && block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    if (parts.length > 0) return truncate(parts.join("\n"), MAX_TOOL_RESULT_CHARS);
  }
  return safeJsonPreview(result, MAX_TOOL_RESULT_CHARS);
}

export function summarizeToolArgs(toolName, args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.path === "string" && args.path) return args.path;
  if (typeof args.filePath === "string" && args.filePath) return args.filePath;
  if (typeof args.command === "string" && args.command) return truncate(args.command, 160);
  if (typeof args.pattern === "string" && args.pattern) {
    return args.path ? `${args.pattern}  (${args.path})` : args.pattern;
  }
  if (typeof args.query === "string" && args.query) return args.query;
  return truncate(JSON.stringify(args), 120);
}

function extractTextFromContent(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

export function createParserState(initialSessionId = null, { collectSteps = false } = {}) {
  const state = {
    sessionId: initialSessionId,
    model: null,
    provider: null,
    phase: "starting",
    lastActivityAt: Date.now(),
    toolsUsed: [],
    lastTool: null,
    lastAssistantText: "",
    stopReason: null,
    errorMessage: null,
    agentEnded: false,
  };
  if (collectSteps) {
    state._collectSteps = true;
    state.steps = [];
    state._toolById = new Map();
    state.liveThinkingBuf = "";
    state.liveTextBuf = "";
  }
  return state;
}

export function parseOmpJsonLine(line, state = createParserState()) {
  const trimmed = (line || "").trim();
  if (!trimmed || trimmed[0] !== "{") return state;

  let ev;
  try {
    ev = JSON.parse(trimmed);
  } catch {
    // Ignore partial trailing line while a job is still writing.
    return state;
  }
  if (!ev || typeof ev !== "object" || !ev.type) return state;

  state.lastActivityAt = Date.now();
  const collectSteps = Boolean(state._collectSteps);

  switch (ev.type) {
    case "session": {
      if (typeof ev.id === "string" && ev.id) {
        state.sessionId = ev.id;
      }
      break;
    }

    case "agent_start":
    case "turn_start": {
      state.phase = "thinking";
      break;
    }

    case "message_start": {
      const msg = ev.message;
      if (msg && msg.role === "assistant") {
        if (typeof msg.model === "string" && msg.model) state.model = msg.model;
        if (typeof msg.provider === "string" && msg.provider) state.provider = msg.provider;
        state.phase = "thinking";
        if (collectSteps) {
          state.liveThinkingBuf = "";
          state.liveTextBuf = "";
        }
      }
      break;
    }

    case "message_update": {
      const ame = ev.assistantMessageEvent;
      if (!ame || typeof ame !== "object") break;
      const ameType = ame.type;
      if (collectSteps && ameType === "thinking_delta" && typeof ame.delta === "string") {
        state.phase = "thinking";
        if (state.liveThinkingBuf.length < MAX_THINKING_CHARS) {
          state.liveThinkingBuf += ame.delta;
        }
      } else if (collectSteps && ameType === "text_delta" && typeof ame.delta === "string") {
        state.phase = "responding";
        if (state.liveTextBuf.length < MAX_THINKING_CHARS) {
          state.liveTextBuf += ame.delta;
        }
      } else if (typeof ameType === "string") {
        if (ameType.includes("thinking")) state.phase = "thinking";
        else if (ameType.includes("text")) state.phase = "responding";
        else if (ameType.includes("tool")) state.phase = "tool_call";
      }
      break;
    }

    case "tool_execution_start": {
      const toolName = ev.toolName || ev.name || ev.tool?.name || "unknown";
      state.phase = `tool:${toolName}`;
      const summary = summarizeToolArgs(toolName, ev.args);
      state.lastTool = summary ? `${toolName}: ${summary}` : toolName;
      if (!state.toolsUsed.includes(toolName) && state.toolsUsed.length < 30) {
        state.toolsUsed.push(toolName);
      }
      if (collectSteps) {
        const id = ev.toolCallId || `tool-${state.steps.length}`;
        const toolStep = {
          kind: "tool",
          id,
          name: toolName,
          summary,
          argsPreview: safeJsonPreview(ev.args),
          resultText: "",
          isError: false,
          status: "running",
        };
        state._toolById.set(id, toolStep);
        state.steps.push(toolStep);
      }
      break;
    }

    case "tool_execution_end": {
      if (!collectSteps) break;
      const id = ev.toolCallId;
      const existing = id ? state._toolById.get(id) : null;
      const isError = Boolean(ev.isError || ev.result?.isError);
      const resultText = extractResultText(ev.result);
      if (existing) {
        existing.resultText = resultText;
        existing.isError = isError;
        existing.status = isError ? "error" : "done";
      } else {
        state.steps.push({
          kind: "tool",
          id: id || `tool-${state.steps.length}`,
          name: ev.toolName || "unknown",
          summary: "",
          argsPreview: "",
          resultText,
          isError,
          status: isError ? "error" : "done",
        });
      }
      break;
    }

    case "message_end":
    case "turn_end": {
      const msg = ev.message;
      if (msg && msg.role === "assistant") {
        if (typeof msg.model === "string" && msg.model) state.model = msg.model;
        if (typeof msg.provider === "string" && msg.provider) state.provider = msg.provider;
        if (typeof msg.stopReason === "string" && msg.stopReason) {
          state.stopReason = msg.stopReason;
        }
        if (typeof msg.errorMessage === "string" && msg.errorMessage) {
          state.errorMessage = msg.errorMessage;
        }
        const text = extractTextFromContent(msg.content);
        if (text) {
          state.lastAssistantText = text;
        }
        // Only record step items on message_end to avoid duplicating assistant text on turn_end.
        if (collectSteps && ev.type === "message_end") {
          state.liveThinkingBuf = "";
          state.liveTextBuf = "";
          if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (!block || typeof block !== "object") continue;
              if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
                state.steps.push({
                  kind: "thinking",
                  text: truncate(block.thinking.trim(), MAX_THINKING_CHARS),
                  durationMs: typeof block.duration === "number" ? Math.round(block.duration) : null,
                });
              } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
                state.steps.push({
                  kind: "text",
                  text: block.text.trim(),
                });
              }
            }
          }
        }
      }
      break;
    }

    case "agent_end": {
      state.phase = "finishing";
      state.agentEnded = true;
      if (!state.lastAssistantText && Array.isArray(ev.messages)) {
        for (let i = ev.messages.length - 1; i >= 0; i--) {
          const msg = ev.messages[i];
          if (msg && msg.role === "assistant") {
            const text = extractTextFromContent(msg.content);
            if (text) {
              state.lastAssistantText = text;
              break;
            }
            if (typeof msg.errorMessage === "string" && msg.errorMessage && !state.errorMessage) {
              state.errorMessage = msg.errorMessage;
            }
          }
        }
      }
      break;
    }

    default:
      break;
  }

  return state;
}

export function parseJobLog(logContent) {
  const state = createParserState(null, { collectSteps: true });
  const lines = (logContent || "").split(/\r?\n/);
  for (const raw of lines) {
    parseOmpJsonLine(raw, state);
  }
  return {
    steps: state.steps,
    model: state.model,
    provider: state.provider,
    livePhase: state.agentEnded ? "done" : state.phase,
    liveThinking: state.liveThinkingBuf.trim(),
    liveText: state.liveTextBuf.trim(),
  };
}

function safeReadUtf8(filePath, maxBytes = 2 * 1024 * 1024) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return "";
    const stat = fs.statSync(filePath);
    if (stat.size <= maxBytes) {
      return fs.readFileSync(filePath, "utf8");
    }
    const start = stat.size - maxBytes;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, start);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      const nl = text.indexOf("\n");
      return nl !== -1 ? text.slice(nl + 1) : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function readHeadUtf8(filePath, maxBytes) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return "";
    const stat = fs.statSync(filePath);
    if (stat.size <= maxBytes) {
      return fs.readFileSync(filePath, "utf8");
    }
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function computeElapsedSec(job) {
  if (Number.isFinite(job.elapsedSec)) return job.elapsedSec;
  if (job.status === "running" && job.startedAt) {
    const startMs = Date.parse(job.startedAt);
    if (Number.isFinite(startMs)) {
      return Math.max(0, Math.round((Date.now() - startMs) / 1000));
    }
  }
  return null;
}

export function buildSessionSummaries(jobs) {
  const bySession = new Map();
  const changedBySession = new Map();
  const firstPromptBySession = new Map();

  for (const job of jobs) {
    const sid = job.sessionId || job.jobId;
    if (!bySession.has(sid)) {
      bySession.set(sid, {
        sessionId: sid,
        mode: job.mode,
        cwd: job.effectiveCwd || job.cwd || "",
        cwdName: path.basename(job.effectiveCwd || job.cwd || "") || "",
        model: job.model || null,
        provider: job.provider || null,
        status: job.status,
        phase: job.phase,
        turnCount: 0,
        totalElapsedSec: 0,
        changedFilesCount: 0,
        toolsCount: 0,
        startedAt: job.startedAt,
        updatedAt: job.endedAt || job.lastActivityAt || job.startedAt,
        preview: "",
        hasRunning: false,
      });
      changedBySession.set(sid, new Set());
      firstPromptBySession.set(sid, { startedAt: job.startedAt || "", promptPath: job.promptPath || "" });
    }
    const s = bySession.get(sid);
    const changedSet = changedBySession.get(sid);
    const firstPrompt = firstPromptBySession.get(sid);

    s.turnCount += 1;
    s.totalElapsedSec += computeElapsedSec(job) || 0;
    if (Array.isArray(job.changedFiles)) {
      for (const f of job.changedFiles) changedSet.add(f);
    }
    s.changedFilesCount = changedSet.size;
    s.toolsCount += Array.isArray(job.toolsUsed) ? job.toolsUsed.length : 0;
    if (job.status === "running") s.hasRunning = true;
    if (!s.model && job.model) s.model = job.model;
    if (!s.provider && job.provider) s.provider = job.provider;

    const jobTime = job.endedAt || job.lastActivityAt || job.startedAt || "";
    if (!s.updatedAt || jobTime > s.updatedAt) {
      s.updatedAt = jobTime;
      s.status = job.status;
      s.phase = job.phase;
    }
    if (job.startedAt && (!s.startedAt || job.startedAt < s.startedAt)) {
      s.startedAt = job.startedAt;
    }
    if (
      job.promptPath &&
      (!firstPrompt.promptPath || (job.startedAt && (!firstPrompt.startedAt || job.startedAt < firstPrompt.startedAt)))
    ) {
      firstPrompt.startedAt = job.startedAt || firstPrompt.startedAt;
      firstPrompt.promptPath = job.promptPath;
    }
  }

  for (const [sid, s] of bySession.entries()) {
    const firstPrompt = firstPromptBySession.get(sid);
    if (firstPrompt?.promptPath) {
      const prompt = readHeadUtf8(firstPrompt.promptPath, 4096).trim();
      if (prompt) s.preview = prompt.replace(/\s+/g, " ").slice(0, 80);
    }
  }

  return [...bySession.values()].sort((a, b) =>
    (b.updatedAt || "").localeCompare(a.updatedAt || "")
  );
}

export function buildSessionDetail(sessionId, jobs) {
  const matched = jobs
    .filter((j) => (j.sessionId || j.jobId) === sessionId)
    .sort((a, b) => (a.startedAt || "").localeCompare(b.startedAt || ""));

  if (matched.length === 0) return null;

  const first = matched[0];
  const last = matched[matched.length - 1];
  const allChanged = new Set();
  const turns = matched.map((job, idx) => {
    const prompt = readHeadUtf8(job.promptPath, 256 * 1024);
    const logContent = safeReadUtf8(job.logPath);
    const parsed = parseJobLog(logContent);
    for (const f of job.changedFiles || []) allChanged.add(f);

    return {
      index: idx + 1,
      jobId: job.jobId,
      mode: job.mode,
      status: job.status,
      phase: job.status === "running" ? parsed.livePhase || job.phase : job.phase,
      cwd: job.effectiveCwd || job.cwd,
      useWorktree: Boolean(job.useWorktree),
      model: job.model || parsed.model || null,
      provider: job.provider || parsed.provider || null,
      startedAt: job.startedAt,
      endedAt: job.endedAt || null,
      lastActivityAt: job.lastActivityAt || job.startedAt,
      elapsedSec: computeElapsedSec(job),
      toolsUsed: job.toolsUsed || [],
      prompt,
      reply: job.reply || "",
      error: job.error || null,
      interrupted: Boolean(job.interrupted),
      changedFiles: job.changedFiles || [],
      untrackedFiles: job.untrackedFiles || [],
      diffStat: job.diffStat || "",
      steps: parsed.steps,
      liveThinking: job.status === "running" ? parsed.liveThinking : "",
      liveText: job.status === "running" ? parsed.liveText : "",
    };
  });

  return {
    sessionId,
    mode: last.mode,
    cwd: first.effectiveCwd || first.cwd || "",
    model: last.model || turns.find((t) => t.model)?.model || null,
    provider: last.provider || turns.find((t) => t.provider)?.provider || null,
    status: turns.some((t) => t.status === "running") ? "running" : last.status,
    totalElapsedSec: turns.reduce((acc, t) => acc + (t.elapsedSec || 0), 0),
    allChangedFiles: [...allChanged].sort(),
    resumeCommand: `omp -r ${sessionId}`,
    turns,
  };
}
