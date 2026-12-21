import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBridgeHome, listJobs } from "./store.mjs";
import { isManagedRunning } from "./omp-runner.mjs";
import { buildSessionSummaries, buildSessionDetail } from "./log-parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_INDEX_PATH = path.resolve(__dirname, "..", "public", "index.html");
let activeUiUrl = null;

export function getUiUrl() {
  return activeUiUrl;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function createUiServer({ indexPath = PUBLIC_INDEX_PATH } = {}) {
  return http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/" || pathname === "/index.html") {
      try {
        const html = fs.readFileSync(indexPath, "utf8");
        sendHtml(res, html);
      } catch (err) {
        sendJson(res, 500, { error: `Failed to load UI: ${err.message}` });
      }
      return;
    }

    if (pathname === "/api/health") {
      sendJson(res, 200, { ok: true, bridgeHome: getBridgeHome() });
      return;
    }

    if (pathname === "/api/sessions") {
      const jobs = listJobs({ limit: 500 }, isManagedRunning);
      const sessions = buildSessionSummaries(jobs);
      sendJson(res, 200, { bridgeHome: getBridgeHome(), sessions });
      return;
    }

    const detailMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (detailMatch) {
      const sessionId = safeDecode(detailMatch[1]);
      if (!sessionId || sessionId.includes("..") || sessionId.includes("/") || sessionId.includes("\\")) {
        sendJson(res, 400, { error: "Invalid session_id" });
        return;
      }
      const jobs = listJobs({ sessionId, limit: Infinity }, isManagedRunning);
      const detail = buildSessionDetail(sessionId, jobs);
      if (!detail) {
        sendJson(res, 404, { error: "Session not found" });
        return;
      }
      sendJson(res, 200, detail);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });
}

function resolveUiPort(port, logStream) {
  const raw = port !== undefined ? port : process.env.OMP_BRIDGE_UI_PORT;
  if (raw === undefined || raw === null || raw === "") return 4317;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  logStream?.write?.(
    `[agy-omp-bridge] Invalid Web UI port "${raw}"; falling back to 4317.\n`
  );
  return 4317;
}

export function startUiServer({
  port,
  host = "127.0.0.1",
  logStream = process.stdout,
  ignorePortInUse = false,
  unref = false,
} = {}) {
  const resolvedPort = resolveUiPort(port, logStream);
  const server = createUiServer();
  server.on("error", (err) => {
    if (ignorePortInUse && err?.code === "EADDRINUSE") {
      // shortcut: multi-window MCP shares port without leader election; closing the first instance stops the UI
      activeUiUrl = `http://${host}:${resolvedPort}`;
      logStream?.write?.(
        `[agy-omp-bridge] Web UI port ${resolvedPort} already in use; reusing existing UI instance.\n`
      );
      return;
    }
    logStream?.write?.(
      `[agy-omp-bridge] Web UI error: ${err?.message || String(err)}\n`
    );
  });
  server.listen(resolvedPort, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : resolvedPort;
    activeUiUrl = `http://${host}:${actualPort}`;
    logStream?.write?.(
      `[agy-omp-bridge] Web UI listening at ${activeUiUrl}\n` +
        `[agy-omp-bridge] Reading jobs from: ${getBridgeHome()}\n`
    );
  });
  if (unref) {
    server.unref();
  }
  return server;
}
