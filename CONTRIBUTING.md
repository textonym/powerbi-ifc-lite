# Contributing to `powerbi-ifc-lite`

Thank you for your interest in contributing! This repository contains two tightly integrated Power BI components:

1. **`ifcLiteViewer/`** — TypeScript + Three.js + IFC-Lite Rust/WASM Power BI Custom Visual (`.pbiviz`)
2. **`bimcollabDocumentsConnector/`** — Power Query M Custom Connector (`.mez`) for BIMcollab Nexus Documents API v1

## Development Setup

* **Node.js 22 LTS** (or Node 20+)
* **`powerbi-visuals-tools` (`pbiviz`):** `npm install -g powerbi-visuals-tools`
* **Power BI Desktop** (standard 64-bit `.exe` recommended when developing unsigned `.mez` connectors)

### Building Locally

```bash
# 1. Build the Power BI Custom Visual (.pbiviz)
cd ifcLiteViewer
npm install
npm run package

# 2. Run the end-to-end WASM engine check
node scripts/verify-engine.mjs

# 3. Build the BIMcollab Nexus Documents Custom Connector (.mez)
cd ../bimcollabDocumentsConnector
node build-mez.mjs
```

## Coding & Security Standards

* **No `innerHTML` in `ifcLiteViewer`:** Build all DOM elements via `document.createElement` and `textContent` so Power BI's `eslint-plugin-powerbi-visuals` security rules pass with 0 errors.
* **No secrets or company IDs:** Never commit Bearer tokens, OAuth client secrets, real Space GUIDs, or internal project names/IDs.
* **Preserve MPL-2.0 headers:** Any files derived from `@ifc-lite/wasm` must remain under MPL-2.0 with attribution intact.
* **Keep `src/vendor/` generated, not committed:** `scripts/embed-wasm.mjs` generates `src/vendor/` automatically before `pbiviz start` / `pbiviz package`.
