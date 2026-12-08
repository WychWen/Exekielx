import { spawn } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const children = new Set();
let stopping = false;

function start(name, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: "inherit",
  });
  children.add(child);
  child.once("exit", (code, signal) => {
    children.delete(child);
    if (!stopping && code !== 0) {
      console.error(`[dev] ${name} exited (${signal ?? code})`);
      shutdown(code ?? 1);
    }
  });
  return child;
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.killed) child.kill("SIGTERM");
  }
  setTimeout(() => {
    for (const child of children) {
      if (!child.killed) child.kill("SIGKILL");
    }
    process.exit(code);
  }, 1_500).unref();
  if (children.size === 0) process.exit(code);
}

start("gateway", process.execPath, ["gateway/server.mjs"], {
  env: {
    EXEKIELX_WORKSPACE: process.env.EXEKIELX_WORKSPACE ?? root,
  },
});

start(
  "web",
  "corepack",
  [
    "pnpm@10.33.2",
    "--filter",
    "@zcode/web",
    "dev",
    "--host",
    "127.0.0.1",
    "--port",
    "30143",
  ],
  {
    cwd: resolve(root, "zcode-ui"),
    env: { COREPACK_ENABLE_PROJECT_SPEC: "0" },
  },
);

process.once("SIGINT", () => shutdown(0));
process.once("SIGTERM", () => shutdown(0));
