import { TOOL_DEFINITIONS, callTool } from "./tools.mjs";
import { createMcpServer } from "./mcp.mjs";
import { shutdownAllJobs } from "./omp-runner.mjs";
import { startUiServer } from "./web-ui.mjs";

export function startServer() {
  const autoStartUi = process.env.OMP_BRIDGE_UI_AUTOSTART !== "0";
  const uiServer = autoStartUi
    ? startUiServer({
        logStream: process.stderr,
        ignorePortInUse: true,
        unref: true,
      })
    : null;

  const server = createMcpServer({
    tools: TOOL_DEFINITIONS,
    callTool,
    onShutdown: () => {
      shutdownAllJobs();
      if (uiServer) {
        try {
          uiServer.close();
        } catch {
          // Ignore close errors on shutdown.
        }
      }
    },
  });
  server.start();
  return server;
}
