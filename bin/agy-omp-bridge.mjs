#!/usr/bin/env node
import { startServer } from "../src/index.mjs";
import { startUiServer } from "../src/web-ui.mjs";

const args = process.argv.slice(2);
if (args.includes("--ui")) {
  const portIdx = args.indexOf("--port");
  const port =
    portIdx !== -1 && args[portIdx + 1]
      ? Number(args[portIdx + 1])
      : undefined;
  startUiServer({ ...(Number.isFinite(port) && port > 0 ? { port } : {}) });
} else {
  startServer();
}
