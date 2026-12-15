import fs from "node:fs";
import path from "node:path";
import type {
    BimcollabDocumentSummary,
    CommitDocumentPayload,
    UploadProgressEvent,
    UploadResult,
    UploadTargetOptions
} from "./types.js";
import {
    BimcollabClient,
    deriveDocumentNumber,
    findMatchingDocument,
    incrementVersionNumber,
    todayIsoDate
} from "./bimcollab/client.js";
import { SharePointClient, isIfcFileName } from "./sharepoint/client.js";

export interface LocalUploadInput {
    source: "local";
    filePath: string;
    /** Optional display/upload filename override (e.g. from Multer originalname) */
    fileName?: string;
    /** If true, deletes filePath after upload finishes (used for server temp files) */
    deleteAfterUpload?: boolean;
}

export interface SharePointUploadInput {
    source: "sharepoint";
    driveId: string;
    itemId: string;
    fileName: string;
    sizeBytes?: number;
}

export type UploadInput = LocalUploadInput | SharePointUploadInput;

/**
 * Expands local file/directory paths into a list of `.ifc` / `.ifczip` files.
 */
export async function collectLocalIfcFiles(
    inputPaths: string[],
    recursive = false
): Promise<LocalUploadInput[]> {
    const out: LocalUploadInput[] = [];

    const walk = async (targetPath: string) => {
        const resolved = path.resolve(targetPath);
        const stat = await fs.promises.stat(resolved);
        if (stat.isFile()) {
            if (isIfcFileName(resolved)) {
                out.push({
                    source: "local",
                    filePath: resolved,
                    fileName: path.basename(resolved)
                });
            }
            return;
        }
        if (stat.isDirectory()) {
            const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
            for (const entry of entries) {
                const full = path.join(resolved, entry.name);
                if (entry.isDirectory() && recursive) {
                    await walk(full);
                } else if (entry.isFile() && isIfcFileName(entry.name)) {
                    out.push({
                        source: "local",
                        filePath: full,
                        fileName: entry.name
                    });
                }
            }
        }
    };

    for (const p of inputPaths) {
        await walk(p);
    }
    return out;
}

export async function uploadFilesToBimcollab(params: {
    bimcollab: BimcollabClient;
    sharepoint?: SharePointClient;
    inputs: UploadInput[];
    target: UploadTargetOptions;
    onProgress?: (event: UploadProgressEvent) => void;
}): Promise<UploadResult[]> {
    const { bimcollab, sharepoint, inputs, target, onProgress } = params;
    const smartUpsert = target.smartUpsert !== false;

    // Fetch existing documents once up front for smart upsert matching
    let existingDocs: BimcollabDocumentSummary[] = [];
    if (smartUpsert && inputs.length > 0) {
        try {
            existingDocs = await bimcollab.listProjectDocuments(target.projectId);
        } catch (err) {
            // Non-fatal: warn via progress event and continue with create defaults
            onProgress?.({
                fileName: inputs[0].fileName || "batch",
                source: inputs[0].source,
                stage: "checking-existing",
                percent: 2,
                message: `Could not list existing documents for smart upsert (${err instanceof Error ? err.message : String(err)}); defaulting to version 1.`
            });
        }
    }

    const results: UploadResult[] = [];
    const docDate = target.documentDate || todayIsoDate();
    const verDate = target.versionDate || docDate;

    for (const input of inputs) {
        const started = Date.now();
        const fileName =
            input.source === "local"
                ? input.fileName || path.basename(input.filePath)
                : input.fileName;

        let localFilePath = "";
        let sizeBytes = 0;
        let cleanupFn: (() => Promise<void>) | undefined;

        const emit = (
            stage: UploadProgressEvent["stage"],
            percent: number,
            message: string,
            extra?: Partial<UploadProgressEvent>
        ) => {
            onProgress?.({
                fileName,
                source: input.source,
                stage,
                percent,
                message,
                ...extra
            });
        };

        try {
            emit("queued", 0, `Preparing ${fileName}...`);

            // 1. Acquire local file path (or stream from SharePoint to temp file)
            if (input.source === "local") {
                localFilePath = input.filePath;
                const stat = await fs.promises.stat(localFilePath);
                sizeBytes = stat.size;
                if (input.deleteAfterUpload) {
                    cleanupFn = async () => {
                        await fs.promises.unlink(localFilePath).catch(() => {});
                    };
                }
            } else {
                if (!sharepoint) {
                    throw new Error(
                        "SharePoint client is not configured for SharePoint upload inputs."
                    );
                }
                emit("downloading", 5, `Downloading ${fileName} from SharePoint...`);
                const downloaded = await sharepoint.downloadItemToTempFile(
                    input.driveId,
                    input.itemId,
                    fileName,
                    (dl, total) => {
                        const pct =
                            total > 0 ? Math.min(35, 5 + Math.round((dl / total) * 30)) : 20;
                        const mb = (dl / 1024 / 1024).toFixed(2);
                        emit("downloading", pct, `Downloading from SharePoint (${mb} MB)...`);
                    }
                );
                localFilePath = downloaded.filePath;
                sizeBytes = downloaded.sizeBytes;
                cleanupFn = downloaded.cleanup;
            }

            // 2. Smart upsert resolution (new document vs new version)
            emit("checking-existing", 38, "Checking existing BIMcollab documents...");
            const explicitDocNum =
                inputs.length === 1 && target.documentNumber
                    ? target.documentNumber.trim()
                    : undefined;
            const matched = smartUpsert
                ? findMatchingDocument(existingDocs, fileName, explicitDocNum)
                : undefined;

            const documentNumber =
                explicitDocNum ||
                matched?.documentNumber ||
                deriveDocumentNumber(fileName);

            let currentVersion = matched?.latestVersionNumber;
            if (matched && !currentVersion && matched.documentId) {
                currentVersion = await bimcollab.getLatestVersionNumber(matched.documentId);
            }

            const versionNumber =
                target.versionNumber?.trim() ||
                (matched
                    ? incrementVersionNumber(currentVersion || "1")
                    : "1");
            const action: UploadResult["action"] = target.dryRun
                ? "dry-run"
                : matched
                  ? "new-version"
                  : "create";
            const manufacturerId =
                target.manufacturerId?.trim() || matched?.manufacturerId || undefined;

            if (target.dryRun) {
                emit(
                    "done",
                    100,
                    `[Dry Run] Would ${matched ? "upload new version" : "create document"} ${documentNumber} (v${versionNumber})`,
                    { action: "dry-run", documentNumber, versionNumber }
                );
                results.push({
                    fileName,
                    source: input.source,
                    success: true,
                    action: "dry-run",
                    documentNumber,
                    versionNumber,
                    sizeBytes,
                    durationMs: Date.now() - started
                });
                continue;
            }

            // 3. Step 1: Request upload token
            emit(
                "requesting-token",
                45,
                `Requesting upload token (${matched ? `new version ${versionNumber}` : `new doc v${versionNumber}`})...`,
                { action, documentNumber, versionNumber }
            );
            const tokenResp = await bimcollab.requestUploadToken(
                target.projectId,
                target.projectPhaseId
            );

            // 4. Step 2: Upload raw binary to pre-signed Azure Blob URL (NO Bearer token!)
            emit("uploading-blob", 50, `Uploading ${(sizeBytes / 1024 / 1024).toFixed(2)} MB to storage...`, {
                action,
                documentNumber,
                versionNumber
            });
            await bimcollab.uploadBinaryToBlob(
                tokenResp.preSignedUploadUrl,
                { filePath: localFilePath, sizeBytes },
                (uploaded, total) => {
                    const pct =
                        total > 0 ? Math.min(88, 50 + Math.round((uploaded / total) * 38)) : 70;
                    const mb = (uploaded / 1024 / 1024).toFixed(2);
                    const totMb = (total / 1024 / 1024).toFixed(2);
                    emit(
                        "uploading-blob",
                        pct,
                        `Uploading binary (${mb} / ${totMb} MB)...`,
                        { action, documentNumber, versionNumber }
                    );
                }
            );

            // 5. Step 3: Commit document metadata & link blobName
            emit("committing", 92, `Registering ${documentNumber} (v${versionNumber}) in BIMcollab...`, {
                action,
                documentNumber,
                versionNumber
            });
            const payload: CommitDocumentPayload = {
                ...(target.extraMetadata || {}),
                blobName: tokenResp.blobName,
                documentNumber,
                fileName,
                versionNumber,
                documentDate: docDate,
                versionDate: verDate,
                ...(manufacturerId ? { manufacturerId } : {}),
                ...(target.disciplineId ? { disciplineId: target.disciplineId } : {}),
                ...(target.description ? { description: target.description } : {})
            };

            const committed = await bimcollab.commitDocument(
                target.projectId,
                payload,
                target.projectPhaseId
            );

            // Update local cache so duplicate filenames in the same batch increment cleanly
            if (matched) {
                matched.latestVersionNumber = versionNumber;
            } else {
                existingDocs.push({
                    documentId: committed.documentId || "",
                    documentNumber,
                    fileName,
                    latestVersionNumber: versionNumber,
                    manufacturerId
                });
            }

            emit(
                "done",
                100,
                `Uploaded ${fileName} as ${documentNumber} v${versionNumber}`,
                {
                    action,
                    documentNumber,
                    versionNumber,
                    documentId: committed.documentId
                }
            );

            results.push({
                fileName,
                source: input.source,
                success: true,
                action,
                documentNumber,
                versionNumber,
                blobName: tokenResp.blobName,
                documentId: committed.documentId,
                sizeBytes,
                durationMs: Date.now() - started
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emit("error", 100, `Failed: ${msg}`, { error: msg });
            results.push({
                fileName,
                source: input.source,
                success: false,
                action: "create",
                documentNumber: deriveDocumentNumber(fileName),
                versionNumber: target.versionNumber || "1",
                sizeBytes,
                durationMs: Date.now() - started,
                error: msg
            });
        } finally {
            if (cleanupFn) {
                await cleanupFn();
            }
        }
    }

    return results;
}
