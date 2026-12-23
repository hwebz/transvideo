import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
const nvmVersion = process.version;
const route = join(localAppData, "nvm", nvmVersion, "node_modules", "9router", "app", ".next-cli-build",
  "server", "app", "api", "v1", "audio", "transcriptions", "route.js");
const originalCall = '{stdio:["ignore","pipe","ignore"],signal:b,timeout:15e3,killSignal:"SIGKILL"}';
const hiddenCall = '{stdio:["ignore","pipe","ignore"],windowsHide:!0,signal:b,timeout:15e3,killSignal:"SIGKILL"}';

if (!existsSync(route)) throw new Error(`9router transcription route was not found for ${nvmVersion}: ${route}`);
const source = readFileSync(route, "utf8");
if (source.includes(hiddenCall)) {
  console.log("9router FFmpeg console hiding is already enabled.");
  process.exit(0);
}
if (source.split(originalCall).length - 1 !== 1) {
  throw new Error("The installed 9router route differs from the expected version; left it unchanged.");
}

const backup = `${route}.transvideo-original`;
if (!existsSync(backup)) copyFileSync(route, backup);
writeFileSync(route, source.replace(originalCall, hiddenCall), "utf8");
console.log("Enabled windowsHide for 9router transcription FFmpeg. Original route backup saved next to it.");
