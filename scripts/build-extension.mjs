import { build } from "esbuild";
import { mkdir, copyFile } from "node:fs/promises";
import { resolve } from "node:path";

const output = resolve("dist/extension");
await mkdir(output, { recursive: true });
const shared = {
  bundle: true, platform: "browser", target: "chrome116", sourcemap: true,
  legalComments: "none", outdir: output, logLevel: "warning"
};
await Promise.all([
  build({ ...shared, entryPoints: ["extension/src/background.ts", "extension/src/popup.ts", "extension/src/offscreen.ts"], format: "esm" }),
  build({ ...shared, entryPoints: ["extension/src/content.ts", "extension/src/pcm-worklet.ts", "extension/src/youtube-summary.ts"], format: "iife" }),
  ...["manifest.json", "popup.html", "popup.css", "offscreen.html", "icon16.png", "icon32.png", "icon48.png", "icon128.png"]
    .map(file => copyFile(resolve("extension", file), resolve(output, file)))
]);
console.log(`Unpacked extension: ${output}`);
