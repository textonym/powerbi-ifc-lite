import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import initWasm, { IfcAPI, version } from "../src/vendor/ifcLiteCore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

// 1. Read EMBEDDED_WASM_GZIP_BASE64 from src/vendor/embeddedWasm.ts
const wasmTs = fs.readFileSync(path.join(root, "src", "vendor", "embeddedWasm.ts"), "utf8");
const m = wasmTs.match(/EMBEDDED_WASM_GZIP_BASE64: string = "([^"]+)"/);
if (!m) throw new Error("Could not extract EMBEDDED_WASM_GZIP_BASE64");

const compressed = Uint8Array.from(Buffer.from(m[1], "base64"));

// 2. Decompress using Web Standards DecompressionStream('gzip') — identical to browser/Power BI
const ds = new DecompressionStream("gzip");
const writer = ds.writable.getWriter();
writer.write(compressed);
writer.close();
const wasmBuffer = await new Response(ds.readable).arrayBuffer();

// 3. Initialize @ifc-lite/wasm/core directly from ArrayBuffer (zero fetch)
await initWasm({ module_or_path: wasmBuffer });
console.log("WASM initialized! Version:", version());

// 4. Extract demo IFC4 string from src/demoIfc.ts
const demoTs = fs.readFileSync(path.join(root, "src", "demoIfc.ts"), "utf8");
const ifcMatch = demoTs.match(/const ifcText = `([\s\S]*?)`;/);
if (!ifcMatch) throw new Error("Could not extract demo IFC text");
const ifcBytes = new TextEncoder().encode(ifcMatch[1]);

// 5. Run buildPrePassOnce + processGeometryBatch
const api = new IfcAPI();
const pre = api.buildPrePassOnce(ifcBytes);
console.log("PrePass totalJobs:", pre.totalJobs, "unitScale:", pre.unitScale, "needsShift:", pre.needsShift);

const rtc = pre.rtcOffset ?? [0, 0, 0];
const collection = api.processGeometryBatch(
  ifcBytes,
  pre.jobs,
  pre.unitScale || 1.0,
  rtc[0] ?? 0,
  rtc[1] ?? 0,
  rtc[2] ?? 0,
  Boolean(pre.needsShift),
  pre.voidKeys,
  pre.voidCounts,
  pre.voidValues,
  pre.styleIds,
  pre.styleColors,
  pre.planeAngleToRadians,
  pre.materialElementIds,
  pre.materialColorCounts,
  pre.materialColors
);

let totalTris = 0;
const types = new Map();
for (let i = 0; i < collection.length; i++) {
  const mesh = collection.takeMesh ? collection.takeMesh(i) : collection.get(i);
  const tris = Math.floor(mesh.indices.length / 3);
  totalTris += tris;
  types.set(mesh.ifcType, (types.get(mesh.ifcType) ?? 0) + 1);
  mesh.free();
}
collection.free();
api.clearPrePassCache();
api.free();

console.log(`Parsed ${Array.from(types.values()).reduce((a, b) => a + b, 0)} meshes, ${totalTris} triangles`);
console.log("IFC types:", Object.fromEntries(types));

if (totalTris === 0) {
  throw new Error("Expected non-zero triangles from demo IFC4 model!");
}
console.log("END-TO-END VERIFICATION PASSED!");
