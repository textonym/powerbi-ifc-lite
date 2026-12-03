# Architecture & Technical Decisions

This document explains the core engineering decisions made to run high-performance 3D IFC/IFCZIP BIM models inside Microsoft Power BI's strict sandboxed environment.

---

## 1. Why IFC-Lite (Rust/WASM) Instead of IfcOpenShell WASM?

Power BI custom visuals (`.pbiviz`) are packaged as a single self-contained ZIP archive containing `visual.js` and `visual.css`, executed inside an opaque-origin (`origin='null'`) sandboxed `iframe`:

* **IfcOpenShell in WASM** (C++ + OpenCASCADE + Pyodide) is tens of megabytes and requires heavy runtime initialization, making it unsuitable for embedding inside a `.pbiviz`.
* **IFC-Lite (`@ifc-lite/wasm/pkg-core`)** is a modular Rust-to-WASM geometry kernel weighing **5.95 MB raw / 2.18 MB gzipped**.

### Zero-CORS Inline WASM Loading
In Power BI's `origin='null'` sandbox, relative `fetch('ifc-lite_bg.wasm')` calls fail on CORS and MIME type checks (`application/wasm`).

Our build script ([`ifcLiteViewer/scripts/embed-wasm.mjs`](../ifcLiteViewer/scripts/embed-wasm.mjs)) solves this cleanly:
1. Gzip-compresses `@ifc-lite/wasm/pkg-core/ifc-lite_bg.wasm` (`level: 9`, ~2.18 MB) and encodes it into `src/vendor/embeddedWasm.ts`.
2. Copies `pkg-core/ifc-lite.js` to `src/vendor/ifcLiteCore.js` and neutralizes `new URL('ifc-lite_bg.wasm', import.meta.url)` so Webpack doesn't emit an external `.wasm` asset.
3. At runtime ([`src/ifcEngine.ts`](../ifcLiteViewer/src/ifcEngine.ts)), decodes the base64 string, decompresses it using browser-native `DecompressionStream('gzip')`, and passes the `ArrayBuffer` directly to `initWasm({ module_or_path: wasmBuffer })`.

**Result:** 0 external network calls, 0 CORS errors, 0 MIME errors, 100% offline-capable.

---

## 2. Native `.ifczip` Unpacking Without Extra Dependencies

Many CDEs (including BIMcollab Nexus) store models as `.ifczip` (standard ZIP/Deflate archives containing an `.ifc` file). [`src/ifczip.ts`](../ifcLiteViewer/src/ifczip.ts) implements a compact ZIP central-directory parser + `DecompressionStream('deflate-raw')` (and `DecompressionStream('gzip')` for `.ifc.gz`), adding ~3 KB of TypeScript with zero third-party npm dependencies.

---

## 3. Federated Multi-Model Alignment (Shared RTC Frame)

Georeferenced IFC models (especially rail, road, and infrastructure models) often have world coordinates in the hundreds of kilometers, causing `float32` GPU jitter if rendered directly.

* IFC-Lite's `buildPrePassOnce()` computes a Relative-to-Center (`rtcOffset`) shift.
* In federated mode, the first georeferenced model establishes `sharedRtcOffset`, which is passed to every subsequent model's `processGeometryBatch(...)` call so all disciplines align accurately in the same 3D coordinate space.

---

## 4. Why a Power Query `.mez` Connector + Base64 Chunking for BIMcollab Nexus?

Direct browser `fetch()` from a Power BI visual to `https://api.eu.bimcollab.com` fails CORS preflight (`OPTIONS` returns `Access-Control-Allow-Origin: *` without `Access-Control-Allow-Headers: authorization`). Additionally, plain Power Query Blank Queries fail Anonymous credential tests because `https://api.eu.bimcollab.com` and tenant blob hosts (`https://<tenant>.eu.bimcollab.com`) return `502 Bad Gateway` on unauthenticated root probes.

[`BIMcollabDocuments.pq`](../bimcollabDocumentsConnector/BIMcollabDocuments.pq) solves both cleanly:
1. Uses a Power BI Custom Connector (`[DataSource.Kind = "BIMcollabDocuments"]`) with `ManualCredentials = true`, bypassing root-URL probes and CORS completely.
2. Keeps `.ifczip` files compressed (and applies `Binary.Compress(..., Compression.GZip)` to plain `.ifc` files), then splits Base64 into **30,000-character rows** (safely under Power BI's 32,766-character text cell limit).
3. Our visual reassembles chunks by `(ProjectName, ModelName, ChunkIndex)`, auto-detects compression via magic bytes (`PK\x03\x04` or `0x1F 0x8B`), and renders the models straight from the Power BI semantic model — persisting inside the `.pbix` with zero proxy servers required.
