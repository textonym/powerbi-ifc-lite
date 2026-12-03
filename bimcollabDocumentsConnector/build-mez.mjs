import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const staging = path.join(__dirname, ".staging");
const distDir = path.join(__dirname, "dist");

fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(staging, { recursive: true });
fs.mkdirSync(distDir, { recursive: true });

// 1. Copy the Power Query M connector file as .m with UTF-8 BOM (matches official BIMcollab.mez)
const pqContent = fs.readFileSync(path.join(__dirname, "BIMcollabDocuments.pq"), "utf8");
fs.writeFileSync(path.join(staging, "BIMcollabDocuments.m"), "\uFEFF" + pqContent, "utf8");

// 2. Reuse a valid PNG icon from the visual scaffold for all required icon sizes
const iconSrc = path.resolve(__dirname, "..", "ifcLiteViewer", "assets", "icon.png");
for (const size of [16, 20, 24, 32, 40, 48, 64]) {
  fs.copyFileSync(iconSrc, path.join(staging, `icon${size}.png`));
}

// 4. Zip staging contents into dist/BIMcollabDocuments.mez
const zipTmp = path.join(distDir, "BIMcollabDocuments.zip");
const mezOut = path.join(distDir, "BIMcollabDocuments.mez");
fs.rmSync(zipTmp, { force: true });
fs.rmSync(mezOut, { force: true });

if (process.platform === "win32") {
  execFileSync("pwsh", [
    "-NoProfile",
    "-Command",
    `Compress-Archive -Path '${staging}\\*' -DestinationPath '${zipTmp}' -Force`
  ]);
  fs.renameSync(zipTmp, mezOut);
} else {
  execFileSync("zip", ["-j", "-q", mezOut, ...fs.readdirSync(staging).map((f) => path.join(staging, f))]);
}
fs.rmSync(staging, { recursive: true, force: true });

const stat = fs.statSync(mezOut);
console.log(`Created ${mezOut} (${stat.size} bytes)`);
