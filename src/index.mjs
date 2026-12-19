import { TOOL_DEFINITIONS, callTool } from "./tools.mjs";
import { createMcpServer } from "./mcp.mjs";
import { shutdownAllJobs } from "./omp-runner.mjs";

export function startServer() {
  const server = createMcpServer({
    tools: TOOL_DEFINITIONS,
    callTool,
    onShutdown: shutdownAllJobs,
  });
  server.start();
  return server;
}
