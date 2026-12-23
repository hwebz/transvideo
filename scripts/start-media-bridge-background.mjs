import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.TRANSVIDEO_MEDIA_PORT || 20129);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid TRANSVIDEO_MEDIA_PORT");

async function isBridgeReady() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(700) });
    if (!response.ok) return false;
    const health = await response.json();
    return health.segmentDecode === true && health.progressiveRange === true;
  } catch { return false; }
}

if (await isBridgeReady()) {
  console.log(`TransVideo media bridge is already running on port ${port}.`);
  process.exit(0);
}

const child = spawn(process.execPath, ["scripts/media-bridge.mjs"], {
  cwd: root,
  env: process.env,
  detached: true,
  windowsHide: true,
  stdio: "ignore"
});
let spawnError;
child.once("error", error => { spawnError = error; });
child.unref();

for (let attempt = 0; attempt < 30; attempt++) {
  if (await isBridgeReady()) {
    console.log(`TransVideo media bridge is running in the background on port ${port} (PID ${child.pid}).`);
    process.exit(0);
  }
  if (spawnError) throw spawnError;
  if (child.exitCode !== null) throw new Error(`Media bridge exited with code ${child.exitCode}`);
  await new Promise(resolve => setTimeout(resolve, 150));
}

try { child.kill(); } catch {}
throw new Error(`Media bridge did not become ready on port ${port}.`);
