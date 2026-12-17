# Third-Party Notices & Credits

This project is made possible by outstanding open-source software and OpenBIM tooling. We gratefully acknowledge and credit every upstream project and its authors below.

---

## Core Open-Source Dependencies

| Component | Author / Maintainer | License | Repository | How It Is Used |
| :--- | :--- | :--- | :--- | :--- |
| **IFC-Lite (`@ifc-lite/wasm`, `@ifc-lite/geometry`, `@ifc-lite/parser`)** | Louis True & IFC-Lite Contributors (LTplus-AG) | **MPL-2.0** | https://github.com/LTplus-AG/ifc-lite | Core Rust/WebAssembly STEP parser and exact-arithmetic CSG geometry tessellation engine (`pkg-core/ifc-lite_bg.wasm` + JS glue). |
| **Three.js (`three`)** | Mr.doob & Three.js Contributors | **MIT** | https://github.com/mrdoob/three.js | WebGL 3D rendering, `OrbitControls`, PBR lighting, raycasting, and clipping planes. |
| **Power BI Visuals API (`powerbi-visuals-api`)** | Microsoft Corporation | **MIT** | https://github.com/microsoft/powerbi-visuals-api | TypeScript interfaces and runtime host integration for Power BI custom visuals. |
| **Power BI Visuals Formatting Model (`powerbi-visuals-utils-formattingmodel`)** | Microsoft Corporation | **MIT** | https://github.com/microsoft/powerbi-visuals-utils-formattingmodel | Formatting pane cards and settings model. |
| **Power BI Visuals Tools (`powerbi-visuals-tools`)** | Microsoft Corporation | **MIT** | https://github.com/microsoft/PowerBI-visuals-tools | CLI (`pbiviz`) for linting, bundling, and packaging `.pbiviz` visuals. |

---

## MPL-2.0 Notice for Embedded `@ifc-lite/wasm`

The Power BI custom visual (`ifcLiteViewer`) embeds the compiled geometry-core WebAssembly module (`@ifc-lite/wasm/pkg-core/ifc-lite_bg.wasm`) and a lightly adapted copy of its `wasm-bindgen` JavaScript glue (`@ifc-lite/wasm/pkg-core/ifc-lite.js`) generated at build time by [`ifcLiteViewer/scripts/embed-wasm.mjs`](ifcLiteViewer/scripts/embed-wasm.mjs).

* The only modification applied to `ifc-lite.js` at build time is replacing `new URL('ifc-lite_bg.wasm', import.meta.url)` with `undefined` so Webpack inside `pbiviz` does not emit an external `.wasm` file outside the single-file `.pbiviz` bundle; the binary is instead passed directly to `init({ module_or_path: wasmBuffer })` after native `DecompressionStream('gzip')` decompression.
* Both the original and build-time-adapted IFC-Lite files remain governed by the **Mozilla Public License 2.0 (MPL-2.0)** — see [`LICENSE`](LICENSE).
* Upstream Rust crate notices bundled with `@ifc-lite/wasm` are published in `node_modules/@ifc-lite/wasm/THIRD_PARTY_NOTICES.txt` and in the upstream repository at https://github.com/LTplus-AG/ifc-lite.

---

## Ecosystem & API Credits

* **BIMcollab Nexus Documents API v1** (KUBUS BV): Documentation and public OpenAPI specification at https://helpcenter.bimcollab.com/en/articles/870999-getting-started-with-the-documents-api.  
  *Disclaimer:* `BIMcollabDocuments.mez` is an independent, community-built Power Query custom connector for the public BIMcollab Documents API v1 and is **not** officially affiliated with, endorsed by, or maintained by KUBUS BV / BIMcollab.
* **buildingSMART International (IFC & bSDD Standards):** Industry Foundation Classes (IFC2x3, IFC4, IFC4x3) openBIM data schema and buildingSMART Data Dictionary (bSDD) JSON specification.
* **SOM-Toolkit / SOMcreator** (Christoph Mellüh, https://github.com/c-mellueh/SOM-Toolkit): Inspiration and schema compatibility for `.SOMjson` model quality validation and `modelcheck` issue code conventions (`1–13`).
