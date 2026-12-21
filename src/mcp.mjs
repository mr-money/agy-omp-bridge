import { StringDecoder } from "node:string_decoder";

const SERVER_INFO = {
  name: "agy-omp-bridge",
  version: "0.1.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

export function createMcpServer({
  tools,
  callTool,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  onShutdown = () => {},
}) {
  let shuttingDown = false;
  const inFlightRequests = new Map();

  const sendMessage = (msg) => {
    if (stdout.destroyed || stdout.writableEnded) return;
    stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const sendResult = (id, result) => {
    sendMessage({ jsonrpc: "2.0", id, result });
  };

  const sendError = (id, code, message, data) => {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    sendMessage({ jsonrpc: "2.0", id, error });
  };

  const sendProgress = (progressToken, { progress, message }) => {
    if (progressToken === undefined || progressToken === null) return;
    sendMessage({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken,
        progress,
        ...(message ? { message } : {}),
      },
    });
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== "object") {
      sendError(null, -32600, "Invalid Request");
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const method = msg.method;

    // Notifications (no id) require no response.
    if (!hasId) {
      if (method === "notifications/cancelled") {
        const requestId = msg.params?.requestId;
        if (requestId !== undefined && requestId !== null) {
          const controller = inFlightRequests.get(requestId);
          if (controller) {
            controller.abort(msg.params?.reason || "Cancelled by client");
          }
        }
      }
      return;
    }

    try {
      switch (method) {
        case "initialize": {
          const clientVersion = msg.params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
            ? clientVersion
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          sendResult(msg.id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: SERVER_INFO,
          });
          break;
        }

        case "ping": {
          sendResult(msg.id, {});
          break;
        }

        case "tools/list": {
          sendResult(msg.id, { tools });
          break;
        }

        case "tools/call": {
          const toolName = msg.params?.name;
          const toolArgs = msg.params?.arguments ?? {};
          const progressToken = msg.params?._meta?.progressToken;
          if (typeof toolName !== "string" || !toolName) {
            sendError(msg.id, -32602, "Missing tool name");
            return;
          }
          const controller = new AbortController();
          inFlightRequests.set(msg.id, controller);
          try {
            const result = await callTool(toolName, toolArgs, {
              signal: controller.signal,
              onProgress:
                progressToken !== undefined && progressToken !== null
                  ? (info) => {
                      if (!controller.signal.aborted) {
                        sendProgress(progressToken, info);
                      }
                    }
                  : undefined,
            });
            if (!controller.signal.aborted) {
              sendResult(msg.id, result);
            }
          } catch (err) {
            if (!controller.signal.aborted) {
              throw err;
            }
          } finally {
            inFlightRequests.delete(msg.id);
          }
          break;
        }

        default: {
          sendError(msg.id, -32601, `Method not found: ${String(method)}`);
          break;
        }
      }
    } catch (err) {
      sendError(msg.id, -32603, err?.message || "Internal error");
    }
  };

  let inBuf = "";
  const inDecoder = new StringDecoder("utf8");
  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      stderr.write(`[agy-omp-bridge] Invalid JSON input: ${err.message}\n`);
      sendError(null, -32700, "Parse error");
      return;
    }
    void handleMessage(parsed);
  };
  const onData = (chunk) => {
    inBuf += typeof chunk === "string" ? chunk : inDecoder.write(chunk);
    let nl;
    while ((nl = inBuf.indexOf("\n")) !== -1) {
      const line = inBuf.slice(0, nl);
      inBuf = inBuf.slice(nl + 1);
      processLine(line);
    }
  };
  const onEnd = () => {
    inBuf += inDecoder.end();
    if (inBuf.trim()) {
      processLine(inBuf);
      inBuf = "";
    }
    cleanup();
  };

  const cleanup = () => {
    if (shuttingDown) return 0;
    shuttingDown = true;
    try {
      return onShutdown();
    } catch {
      // Ignore shutdown hook errors.
      return 0;
    }
  };

  const handleSignal = () => {
    const terminated = cleanup();
    if (process.platform !== "win32" && typeof terminated === "number" && terminated > 0) {
      setTimeout(() => process.exit(0), 650).unref();
      return;
    }
    process.exit(0);
  };

  const start = () => {
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", cleanup);
    stdin.on("error", () => {});
    stdout.on("error", () => {});
    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
  };

  return { start, handleMessage, cleanup };
}
