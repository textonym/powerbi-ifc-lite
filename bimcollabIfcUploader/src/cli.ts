#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import type {
    BimcollabAuthConfig,
    SharePointAuthConfig,
    UploadProgressEvent,
    UploadTargetOptions
} from "./types.js";
import { BimcollabAuthManager } from "./bimcollab/auth.js";
import { BimcollabClient } from "./bimcollab/client.js";
import { SharePointAuthManager } from "./sharepoint/auth.js";
import { SharePointClient } from "./sharepoint/client.js";
import {
    collectLocalIfcFiles,
    uploadFilesToBimcollab,
    type SharePointUploadInput
} from "./uploader.js";
import { startServer } from "./server.js";

function buildBimcollabFromOpts(opts: Record<string, unknown>): BimcollabClient {
    const bearer = String(opts.token || process.env.BIMCOLLAB_BEARER_TOKEN || "").trim();
    const refreshToken = String(
        opts.refreshToken || process.env.BIMCOLLAB_REFRESH_TOKEN || ""
    ).trim();
    const mode = opts.auth === "oauth" || (!bearer && refreshToken) ? "oauth" : "bearer";

    const cfg: BimcollabAuthConfig = {
        mode,
        apiOrigin: String(
            opts.apiOrigin || process.env.BIMCOLLAB_API_ORIGIN || "https://api.eu.bimcollab.com"
        ),
        spaceGuid: String(opts.spaceGuid || process.env.BIMCOLLAB_SPACE_GUID || ""),
        bearerToken: mode === "bearer" ? bearer : undefined,
        spaceUrl: String(opts.spaceUrl || process.env.BIMCOLLAB_SPACE_URL || ""),
        clientId: String(opts.clientId || process.env.BIMCOLLAB_CLIENT_ID || ""),
        clientSecret: String(opts.clientSecret || process.env.BIMCOLLAB_CLIENT_SECRET || ""),
        refreshToken: mode === "oauth" ? refreshToken : undefined
    };

    const auth = new BimcollabAuthManager(cfg);
    return new BimcollabClient(auth);
}

function buildSharePointFromOpts(opts: Record<string, unknown>): SharePointClient {
    const graphToken = String(opts.spToken || process.env.GRAPH_ACCESS_TOKEN || "").trim();
    const clientSecret = String(
        opts.azureClientSecret || process.env.AZURE_CLIENT_SECRET || ""
    ).trim();

    let mode: SharePointAuthConfig["mode"] = "device-code";
    if (opts.spAuth === "access-token" || opts.spAuth === "client-credentials" || opts.spAuth === "device-code") {
        mode = opts.spAuth;
    } else if (graphToken) {
        mode = "access-token";
    } else if (clientSecret) {
        mode = "client-credentials";
    }

    const cfg: SharePointAuthConfig = {
        mode,
        tenantId: String(opts.azureTenantId || process.env.AZURE_TENANT_ID || "common"),
        clientId: String(opts.azureClientId || process.env.AZURE_CLIENT_ID || ""),
        clientSecret: mode === "client-credentials" ? clientSecret : undefined,
        accessToken: mode === "access-token" ? graphToken : undefined
    };

    const auth = new SharePointAuthManager(cfg);
    return new SharePointClient(auth);
}

function addBimcollabAuthOptions(cmd: Command): Command {
    return cmd
        .option("--auth <mode>", "BIMcollab auth mode: bearer | oauth")
        .option("--api-origin <url>", "BIMcollab API origin (default: https://api.eu.bimcollab.com)")
        .option("--space-guid <guid>", "BIMcollab Space GUID (auto-extracted from JWT if omitted)")
        .option("--token <bearer>", "BIMcollab Bearer token (or BIMCOLLAB_BEARER_TOKEN)")
        .option("--space-url <url>", "BIMcollab space URL for OAuth (e.g. https://myspace.bimcollab.com)")
        .option("--client-id <id>", "BIMcollab OAuth client ID")
        .option("--client-secret <secret>", "BIMcollab OAuth client secret")
        .option("--refresh-token <token>", "BIMcollab OAuth refresh token");
}

function addTargetOptions(cmd: Command): Command {
    return cmd
        .option("-p, --project <projectId>", "Target BIMcollab Project ID (or BIMCOLLAB_PROJECT_ID)")
        .option("--phase <phaseId>", "Optional target BIMcollab Project Phase ID")
        .option("--manufacturer <companyId>", "Optional Manufacturer / Company ID")
        .option("--discipline <disciplineId>", "Optional Discipline ID")
        .option("--doc-number <number>", "Explicit documentNumber override (single file)")
        .option("--version <version>", "Explicit versionNumber override (disables auto-increment)")
        .option("--description <text>", "Optional document/version description")
        .option("--no-smart-upsert", "Always create with version 1 instead of matching existing docs")
        .option("--dry-run", "Simulate upload and show create/new-version plan without uploading", false);
}

function printProgress(ev: UploadProgressEvent): void {
    const pct = String(ev.percent).padStart(3, " ");
    const tag = ev.action ? ` [${ev.action}]` : "";
    console.log(`[${pct}%] ${ev.fileName}${tag}: ${ev.message}`);
}

const program = new Command();
program
    .name("bimcollab-upload")
    .description("Upload local or SharePoint IFC/IFCZIP files to BIMcollab Nexus Documents API v1")
    .version("1.0.0");

// -----------------------------------------------------------------------------
// ui
// -----------------------------------------------------------------------------
program
    .command("ui")
    .description("Launch the local Web UI for drag-and-drop & SharePoint browsing")
    .option("--port <port>", "Local HTTP port", process.env.PORT || "4780")
    .action(async (opts) => {
        await startServer(Number(opts.port));
    });

// -----------------------------------------------------------------------------
// list-projects
// -----------------------------------------------------------------------------
addBimcollabAuthOptions(
    program
        .command("list-projects")
        .description("List accessible BIMcollab projects and companies")
).action(async (opts) => {
    try {
        const client = buildBimcollabFromOpts(opts);
        const [projects, companies] = await Promise.all([
            client.listProjects(),
            client.listCompanies()
        ]);
        console.log(`\nProjects (${projects.length}):`);
        for (const p of projects) {
            console.log(`  ${p.projectId}  |  ${p.name}`);
        }
        if (companies.length > 0) {
            console.log(`\nCompanies / Manufacturers (${companies.length}):`);
            for (const c of companies) {
                console.log(`  ${c.companyId}  |  ${c.name}`);
            }
        }
    } catch (err) {
        console.error("Error:", err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
});

// -----------------------------------------------------------------------------
// upload-local
// -----------------------------------------------------------------------------
addTargetOptions(
    addBimcollabAuthOptions(
        program
            .command("upload-local <paths...>")
            .description("Upload one or more local .ifc / .ifczip files or folders to BIMcollab")
            .option("-r, --recursive", "Recurse into subdirectories", false)
    )
).action(async (paths: string[], opts) => {
    try {
        const projectId = String(opts.project || process.env.BIMCOLLAB_PROJECT_ID || "").trim();
        if (!projectId) {
            throw new Error("Target --project <projectId> (or BIMCOLLAB_PROJECT_ID) is required.");
        }

        const inputs = await collectLocalIfcFiles(paths, Boolean(opts.recursive));
        if (inputs.length === 0) {
            console.log("No .ifc or .ifczip files found in the specified path(s).");
            return;
        }

        console.log(`Found ${inputs.length} IFC file(s). Starting upload...\n`);
        const bimcollab = buildBimcollabFromOpts(opts);
        const target: UploadTargetOptions = {
            projectId,
            projectPhaseId: opts.phase || process.env.BIMCOLLAB_PHASE_ID || undefined,
            manufacturerId: opts.manufacturer || process.env.BIMCOLLAB_MANUFACTURER_ID || undefined,
            disciplineId: opts.discipline || undefined,
            documentNumber: opts.docNumber || undefined,
            versionNumber: opts.version || undefined,
            description: opts.description || undefined,
            smartUpsert: opts.smartUpsert !== false,
            dryRun: Boolean(opts.dryRun)
        };

        const results = await uploadFilesToBimcollab({
            bimcollab,
            inputs,
            target,
            onProgress: printProgress
        });

        const ok = results.filter((r) => r.success).length;
        const failed = results.length - ok;
        console.log(`\nSummary: ${ok} succeeded, ${failed} failed.`);
        if (failed > 0) process.exit(1);
    } catch (err) {
        console.error("Error:", err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
});

// -----------------------------------------------------------------------------
// upload-sharepoint
// -----------------------------------------------------------------------------
addTargetOptions(
    addBimcollabAuthOptions(
        program
            .command("upload-sharepoint")
            .description("Stream IFC/IFCZIP files from SharePoint (Microsoft Graph) to BIMcollab")
            .option("--sp-auth <mode>", "SharePoint auth: device-code | client-credentials | access-token")
            .option("--azure-tenant-id <id>", "Entra ID Tenant ID (default: common)")
            .option("--azure-client-id <id>", "Entra ID Application (Client) ID")
            .option("--azure-client-secret <secret>", "Entra ID Client Secret (client-credentials)")
            .option("--sp-token <token>", "Direct Microsoft Graph access token")
            .option("--url <shareUrl>", "SharePoint file or folder sharing/web URL")
            .option("--site-url <siteUrl>", "SharePoint site URL (used with --drive)")
            .option("--drive <nameOrId>", "SharePoint document library name or driveId")
            .option("-r, --recursive", "Recurse into SharePoint subfolders", false)
    )
).action(async (opts) => {
    try {
        const projectId = String(opts.project || process.env.BIMCOLLAB_PROJECT_ID || "").trim();
        if (!projectId) {
            throw new Error("Target --project <projectId> (or BIMCOLLAB_PROJECT_ID) is required.");
        }

        const sp = buildSharePointFromOpts(opts);
        const inputs: SharePointUploadInput[] = [];

        if (opts.url) {
            const item = await sp.resolveSharePointUrl(String(opts.url));
            if (item.isFolder) {
                const files = await sp.collectIfcFiles(
                    item.driveId,
                    item.id,
                    Boolean(opts.recursive)
                );
                for (const f of files) {
                    inputs.push({
                        source: "sharepoint",
                        driveId: f.driveId,
                        itemId: f.id,
                        fileName: f.name,
                        sizeBytes: f.size
                    });
                }
            } else {
                inputs.push({
                    source: "sharepoint",
                    driveId: item.driveId,
                    itemId: item.id,
                    fileName: item.name,
                    sizeBytes: item.size
                });
            }
        } else if (opts.siteUrl) {
            const site = await sp.getSiteByUrl(String(opts.siteUrl));
            const drives = await sp.listDrives(site.id);
            const driveQuery = String(opts.drive || "Documents").toLowerCase();
            const drive =
                drives.find(
                    (d) =>
                        d.id.toLowerCase() === driveQuery ||
                        d.name.toLowerCase() === driveQuery
                ) || drives[0];
            if (!drive) {
                throw new Error(`No document libraries found on site ${site.displayName}.`);
            }
            const files = await sp.collectIfcFiles(
                drive.id,
                undefined,
                Boolean(opts.recursive)
            );
            for (const f of files) {
                inputs.push({
                    source: "sharepoint",
                    driveId: f.driveId,
                    itemId: f.id,
                    fileName: f.name,
                    sizeBytes: f.size
                });
            }
        } else {
            throw new Error("Provide either --url <sharepoint-file-or-folder-url> or --site-url <siteUrl>.");
        }

        if (inputs.length === 0) {
            console.log("No .ifc or .ifczip files found at the specified SharePoint location.");
            return;
        }

        console.log(`Found ${inputs.length} SharePoint IFC file(s). Starting transfer...\n`);
        const bimcollab = buildBimcollabFromOpts(opts);
        const target: UploadTargetOptions = {
            projectId,
            projectPhaseId: opts.phase || process.env.BIMCOLLAB_PHASE_ID || undefined,
            manufacturerId: opts.manufacturer || process.env.BIMCOLLAB_MANUFACTURER_ID || undefined,
            disciplineId: opts.discipline || undefined,
            documentNumber: opts.docNumber || undefined,
            versionNumber: opts.version || undefined,
            description: opts.description || undefined,
            smartUpsert: opts.smartUpsert !== false,
            dryRun: Boolean(opts.dryRun)
        };

        const results = await uploadFilesToBimcollab({
            bimcollab,
            sharepoint: sp,
            inputs,
            target,
            onProgress: printProgress
        });

        const ok = results.filter((r) => r.success).length;
        const failed = results.length - ok;
        console.log(`\nSummary: ${ok} succeeded, ${failed} failed.`);
        if (failed > 0) process.exit(1);
    } catch (err) {
        console.error("Error:", err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
});

program.parseAsync(process.argv);
