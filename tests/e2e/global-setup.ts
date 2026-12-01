import { spawn, spawnSync } from "node:child_process";
import net from "node:net";

function waitForPort(port: number, host = "127.0.0.1", timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.createConnection({ port, host });
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for ${host}:${port}`));
        } else {
          setTimeout(attempt, 200);
        }
      });
    };
    attempt();
  });
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
}

export default async function globalSetup() {
  const sigProc = spawn(process.execPath, ["signalling/dist/index.js"], {
    stdio: "ignore",
    env: {
      ...process.env,
      SIGNALLING_PORT: "18080",
      SIGNALLING_HOST: "127.0.0.1",
    },
  });

  const webProc = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "-p", "13000", "-H", "127.0.0.1"],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        SIGNALLING_URL: "ws://127.0.0.1:18080",
      },
    }
  );

  await Promise.all([waitForPort(18080), waitForPort(13000)]);

  return async () => {
    killTree(webProc.pid);
    killTree(sigProc.pid);
  };
}
