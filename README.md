# Power BI IFC-Lite 3D BIM Viewer & BIMcollab Nexus Connector

> **High-performance, 100% client-side IFC & IFCZIP 3D BIM visualization inside Microsoft Power BI** — powered by **[IFC-Lite](https://github.com/LTplus-AG/ifc-lite)** (Rust/WebAssembly) and **[Three.js](https://github.com/mrdoob/three.js)**, paired with a companion Power Query **BIMcollab Nexus Documents API v1** custom connector (`.mez`).

[![License: MPL-2.0](https://img.shields.io/badge/License-MPL--2.0-brightgreen.svg)](LICENSE)
[![Power BI Visuals API](https://img.shields.io/badge/Power%20BI%20Visuals%20API-5.11.1-F2C811.svg)](https://learn.microsoft.com/en-us/power-bi/developer/visuals/)
[![IFC-Lite WASM](https://img.shields.io/badge/Engine-IFC--Lite%20Rust%2FWASM-orange.svg)](https://github.com/LTplus-AG/ifc-lite)

---

## Why This Project Exists

Traditional BIM-in-Power-BI workflows require paid cloud translation pipelines (e.g., converting IFC → proprietary derivatives) or fail inside Power BI's sandboxed iframe due to WASM CORS/MIME restrictions.

This repository provides a **zero-server, OpenBIM-native stack**:

1. **`ifcLiteViewer` (`.pbiviz` Custom Visual):** Embeds `@ifc-lite/wasm/core` (gzipped to ~2.18 MB) inline so it runs **100% offline inside Power BI Desktop & Service** with zero external WASM fetches, zero CORS issues, and sub-second parsing for typical IFC2x3/IFC4/IFC4x3 models.
2. **`bimcollabDocumentsConnector` (`.mez` Custom Connector):** Pulls `.ifc` and `.ifczip` models directly from **BIMcollab Nexus Documents API v1** into Power BI as compressed Base64 chunks (`ProjectName | ModelName | ChunkIndex | ChunkData`) so models persist right inside your `.pbix` and auto-load on report open.

---

## Architecture

```mermaid
flowchart LR
    subgraph Sources["IFC Model Sources"]
        Local["Local .ifc / .ifczip\nFiles, Folders, Drag & Drop"]
        Nexus["BIMcollab Nexus\nDocuments API v1"]
    end

    subgraph PowerQuery["Power Query (.mez Connector)"]
        MEZ["BIMcollabDocuments.mez\n(ManualCredentials + GZip/Base64 Chunks)"]
        Table["Power BI Table\nProjectName | ModelName | ChunkIndex | ChunkData"]
    end

    subgraph Visual["Power BI Custom Visual (.pbiviz)"]
        UI["Models & Load Progress Dialog\nHide/Unhide • Unload/Load • Sync PBI"]
        Unzip["Native .ifczip / .gz Unpacker\nDecompressionStream"]
        WASM["IFC-Lite Rust/WASM Core\nInline GZipped • Shared RTC Frame"]
        Scene["Three.js WebGL2 Viewport\nOrbit • Section Cut • X-Ray • Cross-Filter"]
    end

    Nexus --> MEZ --> Table --> UI
    Local --> UI
    UI --> Unzip --> WASM --> Scene
    Scene <-->|"SelectionManager & Slicers"| Table
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for deeper technical details.

---

## Key Features

### `ifcLiteViewer` — Power BI Custom Visual (`.pbiviz`)
* **Self-Contained Rust/WASM Engine:** Inlines `@ifc-lite/wasm/pkg-core` (compressed via gzip and decoded via native `DecompressionStream('gzip')`) — no CDN, no MIME errors, works offline.
* **Multi-Model Federation:** Load multiple `.ifc` and `.ifczip` files at once via **+ Files**, **+ Folder** (`webkitdirectory`), **Drag & Drop** (including recursive folder drop), or **Power BI Connector Sync (`Sync PBI`)**.
* **Shared RTC Coordinate Alignment:** Preserves georeferenced alignment across federated disciplines (Architecture, Structure, MEP, Rail/Infra).
* **Models & Load Progress Dialog:** Live per-file progress bars, **Hide / Unhide**, **Unload / Load** (frees GPU memory without removing from list), **Zoom to Model**, **Remove**, and per-file + aggregate metrics (**File Size**, **Elements**, **Triangles**, **Load Time**, **IFC Schema**).
* **Interactive 3D BIM Controls:** Orbit/Pan/Zoom, Iso/Top camera presets, **Y-axis Section Cut slider**, **X-Ray**, **Wireframe**, **IFC Class visibility toggles**, and an **Element Inspector** (Model, Type, Name, ExpressId, GlobalId, Storey, ObjectType, Tag, Power BI values).
* **Bidirectional Power BI Cross-Filtering:**
  * Bind `GlobalId`, `ExpressId` (`123` or `#123`), or `IfcType` (`IfcWall`) to **Element ID**.
  * Power BI slicers highlight matching 3D elements and ghost unmatched ones; **Color: PBI Data** renders a measure heatmap or category palette.
  * Clicking a 3D element cross-filters other visuals on the report page.

### `bimcollabDocumentsConnector` — Power Query Custom Connector (`.mez`)
* Connects to **BIMcollab Nexus Documents API v1** (`https://api.eu.bimcollab.com/spaces/{spaceGuid}/documents/v1`).
* Uses `ManualCredentials = true` to avoid Power Query's `502` root-URL probe error on `api.eu.bimcollab.com` and tenant blob hosts (`<tenant>.eu.bimcollab.com`).
* Exposes a native **Power BI Navigator** listing all accessible **Projects**, each with:
  * **`IFC Models (Chunked for 3D Visual)`** (`ProjectName | ModelName | ChunkIndex | ChunkData`)
  * **`Documents Metadata`** (`ProjectName | documentId | documentNumber | ModelName | modifiedDate | archived`)

---

## Quick Start

### 1. Install the Custom Visual (`.pbiviz`)
1. Download `ifcLiteViewer*.pbiviz` from **GitHub Releases** (or build it locally below).
2. In Power BI Desktop: **Visualizations → `...` → Import a visual from a file**.
3. Add **IFC-Lite 3D BIM Viewer** to your report canvas.
   * Click **Select IFC / IFCZIP**, **Select Folder**, drag-and-drop local models, or click **Demo Pavilion** to test immediately — no dataset required!

### 2. *(Optional)* Install the BIMcollab Nexus Connector (`.mez`)
1. Download `BIMcollabDocuments.mez` from **GitHub Releases** (or build via `node bimcollabDocumentsConnector/build-mez.mjs`).
2. Copy it to your Power BI Desktop Custom Connectors folder:
   ```text
   Documents\Power BI Desktop\Custom Connectors\BIMcollabDocuments.mez
   ```
3. In Power BI Desktop: **File → Options and settings → Options → Security → Data Extensions** → select **"(Not recommended) Allow any extension to load without validation or warning"** → restart Power BI Desktop.
4. Go to **Get Data → Online Services → BIMcollab Nexus Documents (Beta)**:
   * Enter your **Space GUID** and **Max IFC Models per Project** (e.g., `5`–`20`).
   * Paste your BIMcollab **Bearer Token** into **Account key**.
   * Expand your project in the Navigator, check **`IFC Models (Chunked for 3D Visual)`**, and click **Load**.
5. Drag the 4 columns into the visual's Power Query field wells:
   * `ProjectName` → **Project Name (Power Query)**
   * `ModelName` → **Model Name (Power Query)**
   * `ChunkIndex` → **Chunk Index (Power Query)** *(set to **Don't summarize**)*
   * `ChunkData` → **Model Data Chunk (Base64)**
6. Click **`Sync PBI`** anytime to refresh and list all models from the connector.

> **Production OAuth Note:** Session Bearer tokens from BIMcollab Nexus expire after ~1 hour. For unattended scheduled refreshes in Power BI Service, request production OAuth 2.0 credentials (`client_id` + non-expiring refresh token) from `devsupport@bimcollab.com`.

---

## Building from Source

### Prerequisites
* Node.js 20+ (tested on Node.js 22 LTS)
* `npm install -g powerbi-visuals-tools`

### Build the Power BI Visual (`.pbiviz`)
```bash
cd ifcLiteViewer
npm install
npm run package
# Output: ifcLiteViewer/dist/ifcLiteViewer*.pbiviz
```

Verify the inline WASM engine end-to-end:
```bash
node ifcLiteViewer/scripts/verify-engine.mjs
```

### Build the BIMcollab Nexus Connector (`.mez`)
```bash
cd bimcollabDocumentsConnector
node build-mez.mjs
# Output: bimcollabDocumentsConnector/dist/BIMcollabDocuments.mez
```

---

## Repository Layout

```text
powerbi-ifc-lite/
├── ifcLiteViewer/                  # Power BI Custom Visual (.pbiviz)
│   ├── src/
│   │   ├── visual.ts               # Power BI IVisual entry point, HUD & Power Query sync
│   │   ├── ifcEngine.ts            # Inline gzipped @ifc-lite/wasm/core loader & batch streamer
│   │   ├── ifcScene.ts             # Federated Three.js WebGL2 BIM scene & cross-filtering
│   │   ├── ifczip.ts               # Zero-dependency .ifczip / .gz unpacker (DecompressionStream)
│   │   ├── stepMetadata.ts         # Fast STEP metadata & storey containment extractor
│   │   ├── bimcollabClient.ts      # BIMcollab Nexus Documents API v1 TypeScript client
│   │   ├── settings.ts             # Power BI Formatting Pane model
│   │   └── demoIfc.ts              # Built-in IFC4 demo pavilion generator
│   ├── scripts/
│   │   ├── embed-wasm.mjs          # Build-time gzip + base64 inline WASM bundler
│   │   └── verify-engine.mjs       # End-to-end Node verification of WASM pipeline
│   ├── capabilities.json           # Power BI data roles, formatting objects & WebAccess
│   └── pbiviz.json                 # Visual manifest
├── bimcollabDocumentsConnector/    # Power BI Custom Connector (.mez)
│   ├── BIMcollabDocuments.pq       # Power Query M connector for BIMcollab Documents API v1
│   └── build-mez.mjs               # Packages .m + icons into .mez archive
├── scripts/                        # Standalone helper scripts
│   ├── bimcollab-powerquery.m      # Standalone Power Query M template
│   ├── folder-powerquery.m         # Local folder -> Base64 chunks Power Query template
│   └── sync-bimcollab.ps1          # PowerShell CLI to sync a BIMcollab project to disk
├── docs/
│   └── ARCHITECTURE.md             # Technical design & constraints
├── THIRD_PARTY_NOTICES.md          # Upstream credits & licenses
├── CONTRIBUTING.md                 # Contribution guidelines
└── LICENSE                         # Mozilla Public License 2.0 (MPL-2.0)
```

---

## Credits & Acknowledgments

This project builds directly on the shoulders of incredible open-source work:

* **[IFC-Lite](https://github.com/LTplus-AG/ifc-lite)** by **Louis True & LTplus-AG** (`MPL-2.0`) — for building the ultra-fast Rust/WebAssembly IFC parser and exact-arithmetic CSG geometry engine that makes zero-server IFC viewing in Power BI possible.
* **[Three.js](https://github.com/mrdoob/three.js)** by **Mr.doob & contributors** (`MIT`) — for the rock-solid WebGL rendering stack.
* **[Microsoft Power BI Visuals SDK](https://github.com/microsoft/PowerBI-visuals-tools)** (`MIT`) — for the `pbiviz` toolchain and formatting model APIs.
* **[BIMcollab / KUBUS BV](https://helpcenter.bimcollab.com/en/articles/870999-getting-started-with-the-documents-api)** — for publishing the BIMcollab Nexus Documents API v1 OpenAPI specification. *(This connector is an independent community project and is not affiliated with KUBUS BV.)*

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full license attributions.

---

## License

Licensed under the **Mozilla Public License 2.0 ([MPL-2.0](LICENSE))** — chosen for full compatibility with `@ifc-lite/wasm`. You may freely use, modify, and deploy this visual and connector in commercial or internal Power BI environments, provided any modifications to MPL-2.0-covered files remain under MPL-2.0 with attribution preserved.
