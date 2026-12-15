import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import multer from "multer";
import type {
    BimcollabAuthConfig,
    SharePointAuthConfig,
    UploadProgressEvent,
    UploadResult,
    UploadTargetOptions
} from "./types.js";
import {
    BimcollabAuthManager,
    createPkceAuthorizeUrl,
    extractSpaceGuidFromJwt
} from "./bimcollab/auth.js";
import { BimcollabClient } from "./bimcollab/client.js";
import {
    SharePointAuthManager,
    type DeviceCodePrompt
} from "./sharepoint/auth.js";
import { SharePointClient, isIfcFileName } from "./sharepoint/client.js";
import {
    uploadFilesToBimcollab,
    type LocalUploadInput,
    type SharePointUploadInput
} from "./uploader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

interface UploadJob {
    id: string;
    status: "running" | "done" | "error";
    events: UploadProgressEvent[];
    results?: UploadResult[];
    error?: string;
    listeners: Set<(payload: { type: string; data: unknown }) => void>;
}

interface PendingPkce {
    state: string;
    codeVerifier: string;
    redirectUri: string;
    auth: BimcollabAuthManager;
}

/**
 * Multer/busboy decodes multipart Content-Disposition filenames as Latin-1 by default,
 * turning UTF-8 characters like "ä/ö/ü" into "Ã¤/Ã¶/Ã¼". Recover UTF-8 safely and normalize to NFC.
 */
export function decodeMulterFilename(raw: string): string {
    try {
        // Only attempt Latin-1 -> UTF-8 recovery if all code points fit in 0..255
        const isByteRange = [...raw].every((ch) => ch.charCodeAt(0) <= 0xff);
        if (isByteRange && /[\u0080-\u00ff]/.test(raw)) {
            const decoded = Buffer.from(raw, "latin1").toString("utf8");
            if (!decoded.includes("\uFFFD")) {
                return decoded.normalize("NFC");
            }
        }
    } catch {
        // fall through to raw
    }
    return raw.normalize("NFC");
}

export function createApp(port: number) {
    const app = express();
    app.use(express.json({ limit: "5mb" }));
    app.use(
        express.static(PUBLIC_DIR, {
            etag: false,
            maxAge: 0,
            setHeaders: (res) => {
                res.setHeader("Cache-Control", "no-store");
            }
        })
    );

    const tempUploadDir = path.join(os.tmpdir(), "bimcollab-ifc-uploader-uploads");
    fs.mkdirSync(tempUploadDir, { recursive: true });

    const upload = multer({
        dest: tempUploadDir,
        limits: {
            // Allow up to 2 GB per IFC file
            fileSize: 2 * 1024 * 1024 * 1024
        }
    });

    // In-memory local session state (single-user local tool)
    let bimcollabAuth: BimcollabAuthManager | null = null;
    let bimcollabClient: BimcollabClient | null = null;
    let pendingPkce: PendingPkce | null = null;

    let spAuth: SharePointAuthManager | null = null;
    let spClient: SharePointClient | null = null;
    let spDeviceCode: DeviceCodePrompt | null = null;
    let spAuthState: "idle" | "pending-device-code" | "authenticated" | "error" = "idle";
    let spAuthError: string | null = null;

    const jobs = new Map<string, UploadJob>();

    const emitJobEvent = (job: UploadJob, type: string, data: unknown) => {
        for (const listener of job.listeners) {
            listener({ type, data });
        }
    };

    // -------------------------------------------------------------------------
    // Defaults & Health
    // -------------------------------------------------------------------------
    app.get("/api/config/defaults", (_req, res) => {
        res.json({
            apiOrigin: process.env.BIMCOLLAB_API_ORIGIN || "https://api.eu.bimcollab.com",
            spaceGuid: process.env.BIMCOLLAB_SPACE_GUID || "",
            spaceUrl: process.env.BIMCOLLAB_SPACE_URL || "",
            clientId: process.env.BIMCOLLAB_CLIENT_ID || "",
            hasBimcollabBearer: Boolean(process.env.BIMCOLLAB_BEARER_TOKEN),
            hasBimcollabRefreshToken: Boolean(process.env.BIMCOLLAB_REFRESH_TOKEN),
            azureTenantId: process.env.AZURE_TENANT_ID || "common",
            azureClientId: process.env.AZURE_CLIENT_ID || "",
            hasAzureClientSecret: Boolean(process.env.AZURE_CLIENT_SECRET),
            hasGraphToken: Boolean(process.env.GRAPH_ACCESS_TOKEN),
            bimcollabConnected: Boolean(bimcollabClient),
            sharepointConnected: spAuthState === "authenticated"
        });
    });

    // -------------------------------------------------------------------------
    // BIMcollab Auth & Metadata
    // -------------------------------------------------------------------------
    app.post("/api/bimcollab/parse-token", (req, res) => {
        const token = String(req.body?.token || "");
        const spaceGuid = extractSpaceGuidFromJwt(token);
        res.json({ spaceGuid });
    });

    app.post("/api/bimcollab/connect", async (req, res) => {
        try {
            const body = req.body as Partial<BimcollabAuthConfig> & { useEnv?: boolean };
            const mode = body.mode === "oauth" ? "oauth" : "bearer";

            const config: BimcollabAuthConfig = {
                mode,
                apiOrigin:
                    body.apiOrigin ||
                    process.env.BIMCOLLAB_API_ORIGIN ||
                    "https://api.eu.bimcollab.com",
                spaceGuid: body.spaceGuid || process.env.BIMCOLLAB_SPACE_GUID || "",
                bearerToken:
                    mode === "bearer"
                        ? body.bearerToken || process.env.BIMCOLLAB_BEARER_TOKEN || ""
                        : undefined,
                spaceUrl:
                    mode === "oauth"
                        ? body.spaceUrl || process.env.BIMCOLLAB_SPACE_URL || ""
                        : undefined,
                clientId:
                    mode === "oauth"
                        ? body.clientId || process.env.BIMCOLLAB_CLIENT_ID || ""
                        : undefined,
                clientSecret:
                    mode === "oauth"
                        ? body.clientSecret || process.env.BIMCOLLAB_CLIENT_SECRET || ""
                        : undefined,
                refreshToken:
                    mode === "oauth"
                        ? body.refreshToken || process.env.BIMCOLLAB_REFRESH_TOKEN || ""
                        : undefined
            };

            const auth = new BimcollabAuthManager(config);
            const client = new BimcollabClient(auth);

            // Verify credentials immediately
            const [projects, companies] = await Promise.all([
                client.listProjects(),
                client.listCompanies()
            ]);

            bimcollabAuth = auth;
            bimcollabClient = client;

            res.json({
                connected: true,
                spaceGuid: auth.getSpaceGuid(),
                apiOrigin: auth.getApiOrigin(),
                projects,
                companies
            });
        } catch (err) {
            res.status(400).json({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    app.post("/api/bimcollab/oauth/start", (req, res) => {
        try {
            const spaceUrl = String(req.body?.spaceUrl || process.env.BIMCOLLAB_SPACE_URL || "");
            const clientId = String(req.body?.clientId || process.env.BIMCOLLAB_CLIENT_ID || "");
            const clientSecret = String(
                req.body?.clientSecret || process.env.BIMCOLLAB_CLIENT_SECRET || ""
            );
            const apiOrigin = String(
                req.body?.apiOrigin ||
                    process.env.BIMCOLLAB_API_ORIGIN ||
                    "https://api.eu.bimcollab.com"
            );
            const spaceGuid = String(req.body?.spaceGuid || process.env.BIMCOLLAB_SPACE_GUID || "");

            if (!spaceUrl || !clientId) {
                res.status(400).json({
                    error: "spaceUrl (e.g. https://myspace.bimcollab.com) and clientId are required."
                });
                return;
            }

            const redirectUri = `http://localhost:${port}/api/bimcollab/oauth/callback`;
            const pkce = createPkceAuthorizeUrl({ spaceUrl, clientId, redirectUri });
            const auth = new BimcollabAuthManager({
                mode: "oauth",
                apiOrigin,
                spaceGuid,
                spaceUrl,
                clientId,
                clientSecret: clientSecret || undefined
            });

            pendingPkce = {
                state: pkce.state,
                codeVerifier: pkce.codeVerifier,
                redirectUri,
                auth
            };

            res.json({ authorizeUrl: pkce.authorizeUrl, redirectUri });
        } catch (err) {
            res.status(400).json({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    app.get("/api/bimcollab/oauth/callback", async (req, res) => {
        try {
            const code = String(req.query.code || "");
            const state = String(req.query.state || "");
            if (!pendingPkce || !code || state !== pendingPkce.state) {
                res.status(400).send("Invalid or expired OAuth state. Please retry from the UI.");
                return;
            }

            await pendingPkce.auth.exchangeAuthorizationCode({
                code,
                redirectUri: pendingPkce.redirectUri,
                codeVerifier: pendingPkce.codeVerifier
            });
            bimcollabAuth = pendingPkce.auth;
            bimcollabClient = new BimcollabClient(bimcollabAuth);
            pendingPkce = null;

            res.send(`<!doctype html>
<html><body style="font-family:sans-serif;background:#0f172a;color:#e2e8f0;padding:32px;text-align:center;">
  <h2>BIMcollab OAuth Connected</h2>
  <p>You can close this window and return to the BIMcollab IFC Uploader.</p>
  <script>
    if (window.opener) {
      window.opener.postMessage({ type: "bimcollab-oauth-success" }, "*");
    }
    setTimeout(() => window.close(), 1200);
  </script>
</body></html>`);
        } catch (err) {
            res.status(500).send(
                `OAuth exchange failed: ${err instanceof Error ? err.message : String(err)}`
            );
        }
    });

    app.get("/api/bimcollab/projects", async (_req, res) => {
        if (!bimcollabClient || !bimcollabAuth) {
            res.status(401).json({ error: "Not connected to BIMcollab." });
            return;
        }
        try {
            const [projects, companies] = await Promise.all([
                bimcollabClient.listProjects(),
                bimcollabClient.listCompanies()
            ]);
            res.json({
                spaceGuid: bimcollabAuth.getSpaceGuid(),
                projects,
                companies
            });
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    app.get("/api/bimcollab/projects/:projectId/meta", async (req, res) => {
        if (!bimcollabClient) {
            res.status(401).json({ error: "Not connected to BIMcollab." });
            return;
        }
        try {
            const { projectId } = req.params;
            const [phases, disciplines, documents] = await Promise.all([
                bimcollabClient.listProjectPhases(projectId),
                bimcollabClient.listDisciplines(projectId),
                bimcollabClient.listProjectDocuments(projectId)
            ]);
            const ifcDocuments = documents.filter((d) => isIfcFileName(d.fileName));
            res.json({
                phases,
                disciplines,
                documents: ifcDocuments,
                totalDocumentCount: documents.length
            });
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    // -------------------------------------------------------------------------
    // SharePoint / Microsoft Graph Auth & Browsing
    // -------------------------------------------------------------------------
    app.post("/api/sharepoint/connect", async (req, res) => {
        try {
            const body = req.body as Partial<SharePointAuthConfig>;
            const mode = body.mode || "device-code";

            const cfg: SharePointAuthConfig = {
                mode,
                tenantId: body.tenantId || process.env.AZURE_TENANT_ID || "common",
                clientId: body.clientId || process.env.AZURE_CLIENT_ID || "",
                clientSecret:
                    mode === "client-credentials"
                        ? body.clientSecret || process.env.AZURE_CLIENT_SECRET || ""
                        : undefined,
                accessToken:
                    mode === "access-token"
                        ? body.accessToken || process.env.GRAPH_ACCESS_TOKEN || ""
                        : undefined
            };

            const auth = new SharePointAuthManager(cfg);
            const client = new SharePointClient(auth);
            spAuth = auth;
            spClient = client;
            spDeviceCode = null;
            spAuthError = null;

            if (mode === "device-code") {
                spAuthState = "pending-device-code";
                let responded = false;

                // Start device code flow; respond to HTTP once Microsoft returns the userCode
                const authPromise = auth
                    .getAccessToken((prompt) => {
                        spDeviceCode = prompt;
                        if (!responded) {
                            responded = true;
                            res.json({ status: "device-code", deviceCode: prompt });
                        }
                    })
                    .then(() => {
                        spAuthState = "authenticated";
                        spDeviceCode = null;
                    })
                    .catch((err) => {
                        spAuthState = "error";
                        spAuthError = err instanceof Error ? err.message : String(err);
                        if (!responded) {
                            responded = true;
                            res.status(400).json({ error: spAuthError });
                        }
                    });

                // Safety timeout in case MSAL fails before callback
                setTimeout(() => {
                    if (!responded) {
                        responded = true;
                        res.status(504).json({
                            error: "Timed out waiting for Microsoft Entra ID device code."
                        });
                    }
                }, 15_000);

                void authPromise;
                return;
            }

            // Immediate auth for client-credentials or pasted access-token
            await auth.getAccessToken();
            spAuthState = "authenticated";
            const sites = await client.searchSites("*");
            res.json({ status: "authenticated", sites });
        } catch (err) {
            spAuthState = "error";
            spAuthError = err instanceof Error ? err.message : String(err);
            res.status(400).json({ error: spAuthError });
        }
    });

    app.get("/api/sharepoint/status", (_req, res) => {
        res.json({
            state: spAuthState,
            authenticated: spAuthState === "authenticated" && Boolean(spAuth?.isAuthenticated()),
            deviceCode: spDeviceCode,
            error: spAuthError
        });
    });

    app.get("/api/sharepoint/sites", async (req, res) => {
        if (!spClient || spAuthState !== "authenticated") {
            res.status(401).json({ error: "Not connected to SharePoint / Microsoft Graph." });
            return;
        }
        try {
            const q = String(req.query.q || "*");
            if (/^https?:\/\//i.test(q.trim())) {
                const site = await spClient.getSiteByUrl(q.trim());
                res.json({ sites: [site] });
                return;
            }
            const sites = await spClient.searchSites(q);
            res.json({ sites });
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    app.get("/api/sharepoint/sites/:siteId/drives", async (req, res) => {
        if (!spClient || spAuthState !== "authenticated") {
            res.status(401).json({ error: "Not connected to SharePoint." });
            return;
        }
        try {
            const drives = await spClient.listDrives(req.params.siteId);
            res.json({ drives });
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    app.get("/api/sharepoint/drives/:driveId/items", async (req, res) => {
        if (!spClient || spAuthState !== "authenticated") {
            res.status(401).json({ error: "Not connected to SharePoint." });
            return;
        }
        try {
            const folderId = req.query.folderId ? String(req.query.folderId) : undefined;
            const items = await spClient.listFolderItems(req.params.driveId, folderId);
            res.json({ items });
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    app.post("/api/sharepoint/resolve-url", async (req, res) => {
        if (!spClient || spAuthState !== "authenticated") {
            res.status(401).json({ error: "Not connected to SharePoint." });
            return;
        }
        try {
            const url = String(req.body?.url || "").trim();
            if (!url) {
                res.status(400).json({ error: "SharePoint URL is required." });
                return;
            }
            const item = await spClient.resolveSharePointUrl(url);
            if (item.isFolder) {
                const children = await spClient.listFolderItems(item.driveId, item.id);
                res.json({ item, children });
            } else {
                res.json({ item, children: [item] });
            }
        } catch (err) {
            res.status(400).json({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    // -------------------------------------------------------------------------
    // Upload Jobs & Live SSE Progress
    // -------------------------------------------------------------------------
    const startUploadJob = (
        inputs: Array<LocalUploadInput | SharePointUploadInput>,
        target: UploadTargetOptions
    ): UploadJob => {
        const job: UploadJob = {
            id: crypto.randomBytes(8).toString("hex"),
            status: "running",
            events: [],
            listeners: new Set()
        };
        jobs.set(job.id, job);

        void (async () => {
            try {
                const results = await uploadFilesToBimcollab({
                    bimcollab: bimcollabClient!,
                    sharepoint: spClient || undefined,
                    inputs,
                    target,
                    onProgress: (ev) => {
                        job.events.push(ev);
                        emitJobEvent(job, "progress", ev);
                    }
                });
                job.status = "done";
                job.results = results;
                emitJobEvent(job, "complete", { results });
            } catch (err) {
                job.status = "error";
                job.error = err instanceof Error ? err.message : String(err);
                emitJobEvent(job, "job-error", { error: job.error });
            }
        })();

        return job;
    };

    app.post("/api/upload/local", upload.array("files", 100), (req: Request, res: Response) => {
        if (!bimcollabClient) {
            res.status(401).json({ error: "Connect to BIMcollab first." });
            return;
        }
        const files = (req.files as Express.Multer.File[] | undefined) || [];
        if (files.length === 0) {
            res.status(400).json({ error: "No files uploaded." });
            return;
        }

        const projectId = String(req.body.projectId || "").trim();
        if (!projectId) {
            res.status(400).json({ error: "projectId is required." });
            return;
        }

        const target: UploadTargetOptions = {
            projectId,
            projectPhaseId: req.body.projectPhaseId || undefined,
            manufacturerId: req.body.manufacturerId || undefined,
            disciplineId: req.body.disciplineId || undefined,
            documentDate: req.body.documentDate || undefined,
            versionDate: req.body.versionDate || undefined,
            description: req.body.description || undefined,
            documentNumber: req.body.documentNumber || undefined,
            versionNumber: req.body.versionNumber || undefined,
            smartUpsert: req.body.smartUpsert !== "false",
            dryRun: req.body.dryRun === "true"
        };

        let explicitNames: string[] = [];
        if (typeof req.body.fileNames === "string") {
            try {
                const parsed = JSON.parse(req.body.fileNames);
                if (Array.isArray(parsed)) {
                    explicitNames = parsed.map((n) => String(n).normalize("NFC"));
                }
            } catch {
                // ignore malformed fileNames
            }
        }

        const inputs: LocalUploadInput[] = files.map((f, idx) => ({
            source: "local",
            filePath: f.path,
            fileName: explicitNames[idx] || decodeMulterFilename(f.originalname),
            deleteAfterUpload: true
        }));

        const job = startUploadJob(inputs, target);
        res.json({ jobId: job.id, fileCount: inputs.length });
    });

    app.post("/api/upload/sharepoint", (req, res) => {
        if (!bimcollabClient) {
            res.status(401).json({ error: "Connect to BIMcollab first." });
            return;
        }
        if (!spClient || spAuthState !== "authenticated") {
            res.status(401).json({ error: "Connect to SharePoint first." });
            return;
        }

        const { items, target } = req.body as {
            items?: Array<{ driveId: string; id: string; name: string; size?: number }>;
            target?: UploadTargetOptions;
        };

        if (!Array.isArray(items) || items.length === 0) {
            res.status(400).json({ error: "Select at least one SharePoint IFC file." });
            return;
        }
        if (!target?.projectId) {
            res.status(400).json({ error: "target.projectId is required." });
            return;
        }

        const inputs: SharePointUploadInput[] = items.map((it) => ({
            source: "sharepoint",
            driveId: it.driveId,
            itemId: it.id,
            fileName: it.name,
            sizeBytes: it.size
        }));

        const job = startUploadJob(inputs, target);
        res.json({ jobId: job.id, fileCount: inputs.length });
    });

    app.get("/api/jobs/:jobId/events", (req, res) => {
        const job = jobs.get(req.params.jobId);
        if (!job) {
            res.status(404).json({ error: "Upload job not found." });
            return;
        }

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();

        const send = (type: string, data: unknown) => {
            res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        // Replay existing events
        for (const ev of job.events) {
            send("progress", ev);
        }
        if (job.status === "done") {
            send("complete", { results: job.results });
            res.end();
            return;
        }
        if (job.status === "error") {
            send("job-error", { error: job.error });
            res.end();
            return;
        }

        const listener = (payload: { type: string; data: unknown }) => {
            send(payload.type, payload.data);
            if (payload.type === "complete" || payload.type === "job-error") {
                job.listeners.delete(listener);
                res.end();
            }
        };
        job.listeners.add(listener);

        req.on("close", () => {
            job.listeners.delete(listener);
        });
    });

    return app;
}

export function startServer(port = Number(process.env.PORT || 4780)): Promise<void> {
    const app = createApp(port);
    return new Promise((resolve) => {
        app.listen(port, "127.0.0.1", () => {
            console.log(
                `\nBIMcollab IFC Uploader Web UI running at http://localhost:${port}\n`
            );
            resolve();
        });
    });
}
