import { TOOL_DEFINITIONS, callTool } from "./tools.mjs";
import { createMcpServer } from "./mcp.mjs";
import { shutdownAllJobs, scheduleCleanup } from "./omp-runner.mjs";
import { startUiServer } from "./web-ui.mjs";

export function startServer() {
  const autoStartUi = process.env.OMP_BRIDGE_UI_AUTOSTART !== "0";
  let uiServer = null;
  if (autoStartUi) {
    try {
      uiServer = startUiServer({
        logStream: process.stderr,
        ignorePortInUse: true,
        unref: true,
      });
    } catch (err) {
      process.stderr.write(
        `[agy-omp-bridge] Web UI failed to start: ${err?.message || String(err)}\n`
      );
    }
  }

  const server = createMcpServer({
    tools: TOOL_DEFINITIONS,
    callTool,
    onShutdown: () => {
      const terminated = shutdownAllJobs();
      if (uiServer) {
        try {
          uiServer.close();
        } catch {
          // Ignore close errors on shutdown.
        }
      }
      return terminated;
    },
  });
  server.start();
  scheduleCleanup({ delayMs: 1000 });
  return server;
}
