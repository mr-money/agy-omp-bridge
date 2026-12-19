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
          const result = await callTool(toolName, toolArgs, {
            onProgress:
              progressToken !== undefined && progressToken !== null
                ? (info) => sendProgress(progressToken, info)
                : undefined,
          });
          sendResult(msg.id, result);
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
  const onData = (chunk) => {
    inBuf += chunk.toString("utf8");
    let nl;
    while ((nl = inBuf.indexOf("\n")) !== -1) {
      const line = inBuf.slice(0, nl).trim();
      inBuf = inBuf.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        stderr.write(`[agy-omp-bridge] Invalid JSON input: ${err.message}\n`);
        sendError(null, -32700, "Parse error");
        continue;
      }
      void handleMessage(parsed);
    }
  };

  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      onShutdown();
    } catch {
      // Ignore shutdown hook errors.
    }
  };

  const start = () => {
    stdin.on("data", onData);
    stdin.on("end", cleanup);
    stdin.on("close", cleanup);
    stdin.on("error", () => {});
    stdout.on("error", () => {});
    process.on("SIGINT", () => {
      cleanup();
      process.exit(0);
    });
    process.on("SIGTERM", () => {
      cleanup();
      process.exit(0);
    });
  };

  return { start, handleMessage, cleanup };
}
