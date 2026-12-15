# BIMcollab IFC Uploader (Local & SharePoint -> Documents API v1)

A Node.js / TypeScript **Local Web UI + CLI** tool for uploading `.ifc` and `.ifczip` models from your **local disk** or **Microsoft SharePoint** (via Microsoft Graph API) into **BIMcollab Nexus** using the **Documents API v1** 3-step upload workflow.

## Features

- **BIMcollab Documents API v1 3-Step Upload:**
  1. `POST /spaces/{spaceGuid}/documents/v1/projects/{projectId}/documents/upload-tokens` (or `project-phases/{phaseId}/documents/upload-tokens`)
  2. `PUT <preSignedUploadUrl>` with `Content-Type: application/octet-stream` and `x-ms-blob-type: BlockBlob` (streaming directly from disk with no `Authorization` header)
  3. `PUT /spaces/{spaceGuid}/documents/v1/projects/{projectId}/documents` with metadata & `blobName`
- **Dual BIMcollab Auth:**
  - **Bearer Token:** Paste a session token — `spaceGuid` is automatically extracted from the JWT payload.
  - **OAuth 2.0:** Supports both **Refresh Token** (for headless/scheduled CLI runs) and **PKCE interactive sign-in** (from the Local Web UI).
- **SharePoint Integration (Microsoft Graph API):**
  - **Device Code Flow** (interactive browser login — no client secret needed)
  - **Client Credentials Flow** (app-only headless automation)
  - **Direct Graph Access Token** (quick testing)
  - Browse **Sites -> Document Libraries -> Folders**, or paste any **SharePoint file/folder sharing URL** directly.
- **Smart Upsert:** Automatically inspects existing project documents by `documentNumber` or `fileName` and increments `versionNumber` (`1` -> `2`, `01` -> `02`, `v1` -> `v2`, `1.0` -> `2.0`, `A` -> `B`) instead of failing or overwriting. Includes a **Dry Run** mode to preview actions before uploading.

---

## Quick Start

```bash
cd bimcollabIfcUploader
npm install
cp env.example .env   # Optional: pre-fill your BIMcollab / Entra ID defaults
```

### 1. Launch the Local Web UI

```bash
npm run dev:ui
# Opens on http://localhost:4780
```

From the browser UI you can:
1. Connect to BIMcollab (Bearer Token or OAuth 2.0).
2. Choose your target **Project**, optional **Project Phase**, **Manufacturer/Company**, and **Discipline**, and view existing IFC documents.
3. Drag-and-drop local `.ifc` / `.ifczip` files **or** sign into SharePoint via Microsoft Graph, browse libraries or paste a SharePoint URL, and transfer selected IFCs with live per-file progress bars.

### 2. CLI Usage

Build once (or run directly with `npm run cli -- ...`):

```bash
npm run build
```

#### List BIMcollab Projects & Companies

```bash
node dist/cli.js list-projects --token "<BEARER_TOKEN>"
```

#### Upload Local IFC Files or a Folder

```bash
# Dry-run preview first
node dist/cli.js upload-local "C:\Models\ARC-Building.ifc" "C:\Models\MEP" -r \
  --project "<PROJECT_ID>" \
  --token "<BEARER_TOKEN>" \
  --dry-run

# Actual upload (Smart Upsert enabled by default)
node dist/cli.js upload-local "C:\Models" -r \
  --project "<PROJECT_ID>" \
  --manufacturer "<COMPANY_ID>" \
  --token "<BEARER_TOKEN>"
```

#### Upload Directly from SharePoint

```bash
# By SharePoint file or folder URL (interactive Microsoft Device Code sign-in)
node dist/cli.js upload-sharepoint \
  --url "https://contoso.sharepoint.com/sites/BIM/Shared%20Documents/Models" \
  --recursive \
  --azure-client-id "<ENTRA_APP_CLIENT_ID>" \
  --azure-tenant-id "<TENANT_ID>" \
  --project "<PROJECT_ID>" \
  --token "<BEARER_TOKEN>"

# Headless CI/CD using BIMcollab OAuth Refresh Token + Entra ID Client Credentials
node dist/cli.js upload-sharepoint \
  --site-url "https://contoso.sharepoint.com/sites/BIM" \
  --drive "Documents" -r \
  --sp-auth client-credentials \
  --auth oauth \
  --project "<PROJECT_ID>"
```

---

## Microsoft Entra ID (Azure AD) Setup for SharePoint

1. Go to **Microsoft Entra admin center -> App registrations -> New registration**.
2. Under **API permissions -> Add a permission -> Microsoft Graph**:
   - For **Device Code Flow** (interactive): add **Delegated** permissions `Files.Read.All`, `Sites.Read.All`, `User.Read`, and enable **Authentication -> Advanced settings -> Allow public client flows = Yes**.
   - For **Client Credentials Flow** (headless): add **Application** permissions `Files.Read.All`, `Sites.Read.All` and grant **Admin consent**.
3. Copy the **Application (client) ID** and **Directory (tenant) ID** into `.env` (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`).

## Running Tests

```bash
npm test
```
