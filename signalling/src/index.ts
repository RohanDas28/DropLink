import { loadConfig } from "./config.js";
import { logEvent } from "./logger.js";
import { createSignallingServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const server = createSignallingServer(config);
  await server.start();

  const shutdown = async (signal: string) => {
    logEvent("info", "shutdown_signal", { signal });
    await server.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logEvent("error", "fatal_startup_error", {
    message: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
