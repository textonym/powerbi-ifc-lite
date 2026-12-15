import fs from "node:fs";
import path from "node:path";
import type {
    BimcollabCompany,
    BimcollabDiscipline,
    BimcollabDocumentSummary,
    BimcollabProject,
    BimcollabProjectPhase,
    CommitDocumentPayload,
    UploadTokenResponse
} from "../types.js";
import { BimcollabAuthManager } from "./auth.js";

interface RawDocItem {
    documentId?: string;
    id?: string;
    documentNumber?: string;
    versionNumber?: string | number;
    version?: string | number;
    discipline?: { name?: string } | string;
    manufacturerId?: string;
    manufacturer?: { companyId?: string; id?: string };
    modifiedDate?: string;
    archived?: boolean;
    latestVersion?: {
        fileName?: string;
        versionNumber?: string | number;
        version?: string | number;
        number?: string | number;
    };
}

export function deriveDocumentNumber(fileName: string): string {
    const base = path.basename(fileName).trim();
    const stripped = base.replace(/\.(ifczip|ifc)$/i, "");
    return stripped || base;
}

export function todayIsoDate(): string {
    return new Date().toISOString().slice(0, 10);
}

/**
 * Increments common BIMcollab document version numbers:
 *  - undefined / "" -> "1"
 *  - "1" -> "2", "01" -> "02"
 *  - "v1" -> "v2", "V02" -> "V03"
 *  - "1.0" -> "2.0", "1.2" -> "1.3"
 *  - "A" -> "B", "Z" -> "AA"
 */
export function incrementVersionNumber(current?: string): string {
    const raw = (current || "").trim();
    if (!raw) return "1";

    // Pure integer with optional zero padding: "1" -> "2", "01" -> "02"
    if (/^\d+$/.test(raw)) {
        const next = String(parseInt(raw, 10) + 1);
        return next.padStart(raw.length, "0");
    }

    // Prefixed integer: "v1" -> "v2", "R01" -> "R02"
    const prefixed = /^([a-zA-Z_-]+)(\d+)$/.exec(raw);
    if (prefixed) {
        const [, prefix, digits] = prefixed;
        const next = String(parseInt(digits, 10) + 1).padStart(digits.length, "0");
        return `${prefix}${next}`;
    }

    // Semver / dotted numeric: "1.0" -> "2.0", "1.2" -> "1.3"
    const dotted = /^(\d+)\.(\d+)$/.exec(raw);
    if (dotted) {
        const major = parseInt(dotted[1], 10);
        const minor = parseInt(dotted[2], 10);
        if (minor === 0) return `${major + 1}.0`;
        return `${major}.${minor + 1}`;
    }

    // Single uppercase letter revision: "A" -> "B"
    if (/^[A-Z]$/.test(raw)) {
        if (raw === "Z") return "AA";
        return String.fromCharCode(raw.charCodeAt(0) + 1);
    }

    return `${raw}.1`;
}

export function findMatchingDocument(
    existingDocs: BimcollabDocumentSummary[],
    fileName: string,
    explicitDocumentNumber?: string
): BimcollabDocumentSummary | undefined {
    const normalize = (s: string) => s.normalize("NFC").trim().toLowerCase();
    const targetDocNum = normalize(explicitDocumentNumber || deriveDocumentNumber(fileName));
    const targetFile = normalize(path.basename(fileName));

    return existingDocs.find((doc) => {
        if (doc.archived) return false;
        const docNum = normalize(doc.documentNumber || "");
        const docFile = normalize(path.basename(doc.fileName || ""));
        const docFileStem = normalize(deriveDocumentNumber(doc.fileName || ""));
        return (
            (docNum !== "" && (docNum === targetDocNum || docNum === targetFile)) ||
            (targetFile !== "" && docFile === targetFile) ||
            (targetDocNum !== "" && docFileStem === targetDocNum)
        );
    });
}

export class BimcollabClient {
    private readonly auth: BimcollabAuthManager;

    constructor(auth: BimcollabAuthManager) {
        this.auth = auth;
    }

    private async buildBaseUrl(): Promise<string> {
        await this.auth.getAccessToken(); // ensures JWT spaceGuid extraction if needed
        const origin = this.auth.getApiOrigin();
        const spaceGuid = this.auth.getSpaceGuid();
        return `${origin}/spaces/${encodeURIComponent(spaceGuid)}/documents/v1`;
    }

    private async buildHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
        const token = await this.auth.getAccessToken();
        const spaceGuid = this.auth.getSpaceGuid();
        return {
            Authorization: `Bearer ${token}`,
            "bimcollab-space-guid": spaceGuid,
            Accept: "application/json",
            ...extra
        };
    }

    private async apiJson<T>(
        relativePath: string,
        init?: RequestInit
    ): Promise<T> {
        const base = await this.buildBaseUrl();
        const headers = await this.buildHeaders(
            init?.headers as Record<string, string> | undefined
        );
        const url = `${base}${relativePath}`;
        const resp = await fetch(url, {
            ...init,
            headers
        });

        if (!resp.ok) {
            const text = await resp.text().catch(() => "");
            throw new Error(
                `BIMcollab API ${resp.status} ${resp.statusText} (${init?.method || "GET"} ${relativePath})${text ? `: ${text}` : ""}`
            );
        }

        const contentType = resp.headers.get("content-type") || "";
        if (resp.status === 204 || !contentType.includes("application/json")) {
            const text = await resp.text().catch(() => "");
            if (!text) return {} as T;
            try {
                return JSON.parse(text) as T;
            } catch {
                return {} as T;
            }
        }
        return (await resp.json()) as T;
    }

    async listProjects(): Promise<BimcollabProject[]> {
        const items = await this.apiJson<BimcollabProject[]>("/projects?limit=200");
        return (Array.isArray(items) ? items : []).sort((a, b) =>
            (a.name || "").localeCompare(b.name || "")
        );
    }

    async listProjectPhases(projectId: string): Promise<BimcollabProjectPhase[]> {
        try {
            const items = await this.apiJson<BimcollabProjectPhase[]>(
                `/projects/${encodeURIComponent(projectId)}/project-phases?limit=200`
            );
            return (Array.isArray(items) ? items : []).sort((a, b) =>
                (a.name || "").localeCompare(b.name || "")
            );
        } catch {
            return [];
        }
    }

    async listCompanies(): Promise<BimcollabCompany[]> {
        try {
            const raw = await this.apiJson<Array<{ companyId?: string; id?: string; name?: string }>>(
                "/companies?limit=200"
            );
            return (Array.isArray(raw) ? raw : [])
                .map((c) => ({
                    companyId: c.companyId || c.id || "",
                    name: c.name || c.companyId || c.id || ""
                }))
                .filter((c) => Boolean(c.companyId))
                .sort((a, b) => a.name.localeCompare(b.name));
        } catch {
            return [];
        }
    }

    async listDisciplines(projectId?: string): Promise<BimcollabDiscipline[]> {
        const paths = projectId
            ? [
                  `/projects/${encodeURIComponent(projectId)}/disciplines?limit=200`,
                  "/disciplines?limit=200"
              ]
            : ["/disciplines?limit=200"];

        for (const p of paths) {
            try {
                const raw = await this.apiJson<
                    Array<{ disciplineId?: string; id?: string; name?: string; code?: string }>
                >(p);
                if (Array.isArray(raw)) {
                    return raw
                        .map((d) => ({
                            disciplineId: d.disciplineId || d.id || "",
                            name: d.name || d.code || d.disciplineId || d.id || "",
                            code: d.code
                        }))
                        .filter((d) => Boolean(d.disciplineId))
                        .sort((a, b) => a.name.localeCompare(b.name));
                }
            } catch {
                // try next candidate path
            }
        }
        return [];
    }

    async listProjectDocuments(projectId: string): Promise<BimcollabDocumentSummary[]> {
        const allDocs: BimcollabDocumentSummary[] = [];
        const limit = 200;
        let offset = 0;

        while (offset < 4000) {
            const batch = await this.apiJson<RawDocItem[]>(
                `/projects/${encodeURIComponent(projectId)}/documents?limit=${limit}&offset=${offset}`
            );
            if (!Array.isArray(batch) || batch.length === 0) break;

            for (const item of batch) {
                const documentId = item.documentId || item.id;
                if (!documentId) continue;
                const fileName = item.latestVersion?.fileName || item.documentNumber || "";
                const disc =
                    typeof item.discipline === "string"
                        ? item.discipline
                        : item.discipline?.name;

                const rawVer =
                    item.latestVersion?.versionNumber ??
                    item.latestVersion?.version ??
                    item.latestVersion?.number ??
                    item.versionNumber ??
                    item.version;
                const latestVersionNumber =
                    rawVer !== undefined && rawVer !== null && String(rawVer).trim() !== ""
                        ? String(rawVer).trim()
                        : undefined;

                allDocs.push({
                    documentId,
                    documentNumber: item.documentNumber || deriveDocumentNumber(fileName),
                    fileName,
                    latestVersionNumber,
                    manufacturerId:
                        item.manufacturerId ||
                        item.manufacturer?.companyId ||
                        item.manufacturer?.id,
                    discipline: disc,
                    modifiedDate: item.modifiedDate,
                    archived: item.archived
                });
            }

            if (batch.length < limit) break;
            offset += limit;
        }

        return allDocs;
    }

    /**
     * Fetches the version list for a specific document when the list summary omitted latestVersionNumber.
     */
    async getLatestVersionNumber(documentId: string): Promise<string | undefined> {
        try {
            const versions = await this.apiJson<
                Array<{
                    versionNumber?: string | number;
                    version?: string | number;
                    number?: string | number;
                }>
            >(`/documents/${encodeURIComponent(documentId)}/document-versions?limit=200`);
            if (!Array.isArray(versions) || versions.length === 0) return undefined;
            const last = versions[versions.length - 1];
            const first = versions[0];
            // Pick whichever looks like the highest version (APIs may sort asc or desc)
            const pick = (v: typeof last) => {
                const raw = v?.versionNumber ?? v?.version ?? v?.number;
                return raw !== undefined && raw !== null ? String(raw).trim() : "";
            };
            const a = pick(first);
            const b = pick(last);
            if (!a) return b || undefined;
            if (!b) return a || undefined;
            const na = Number(a);
            const nb = Number(b);
            if (!Number.isNaN(na) && !Number.isNaN(nb)) {
                return nb >= na ? b : a;
            }
            return b.localeCompare(a) >= 0 ? b : a;
        } catch {
            return undefined;
        }
    }

    /**
     * Step 1 of 3: Request a temporary pre-signed Azure BlockBlob upload URL and blobName.
     */
    async requestUploadToken(
        projectId: string,
        projectPhaseId?: string
    ): Promise<UploadTokenResponse> {
        const relPath = projectPhaseId
            ? `/project-phases/${encodeURIComponent(projectPhaseId)}/documents/upload-tokens`
            : `/projects/${encodeURIComponent(projectId)}/documents/upload-tokens`;

        const result = await this.apiJson<UploadTokenResponse>(relPath, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}"
        });

        if (!result.preSignedUploadUrl || !result.blobName) {
            throw new Error(
                "BIMcollab upload-tokens response did not contain preSignedUploadUrl and blobName."
            );
        }
        return result;
    }

    /**
     * Step 2 of 3: Upload the raw binary IFC/IFCZIP file directly to the pre-signed URL.
     * IMPORTANT: Must NOT send the BIMcollab Authorization header to the storage host.
     */
    async uploadBinaryToBlob(
        preSignedUploadUrl: string,
        source: Buffer | Uint8Array | { filePath: string; sizeBytes: number },
        onProgress?: (uploadedBytes: number, totalBytes: number) => void
    ): Promise<void> {
        const totalBytes =
            source instanceof Uint8Array ? source.byteLength : source.sizeBytes;

        let body: BodyInit;
        let duplex: "half" | undefined;

        if (source instanceof Uint8Array) {
            // Stream in 1 MB chunks so progress reporting works cleanly even for Buffer uploads
            const chunkSize = 1024 * 1024;
            let offset = 0;
            body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (offset >= source.byteLength) {
                        controller.close();
                        return;
                    }
                    const end = Math.min(offset + chunkSize, source.byteLength);
                    const slice = source.subarray(offset, end);
                    offset = end;
                    controller.enqueue(slice);
                    onProgress?.(offset, totalBytes);
                }
            });
            duplex = "half";
        } else {
            const nodeStream = fs.createReadStream(source.filePath, {
                highWaterMark: 1024 * 1024
            });
            let uploaded = 0;
            body = new ReadableStream<Uint8Array>({
                start(controller) {
                    nodeStream.on("data", (chunk: string | Buffer) => {
                        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
                        uploaded += buf.byteLength;
                        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
                        onProgress?.(uploaded, totalBytes);
                    });
                    nodeStream.on("end", () => controller.close());
                    nodeStream.on("error", (err) => controller.error(err));
                },
                cancel() {
                    nodeStream.destroy();
                }
            });
            duplex = "half";
        }

        const resp = await fetch(preSignedUploadUrl, {
            method: "PUT",
            headers: {
                "Content-Type": "application/octet-stream",
                "x-ms-blob-type": "BlockBlob",
                "Content-Length": String(totalBytes)
            },
            body,
            // Node.js undici fetch requires duplex: "half" for ReadableStream request bodies
            ...(duplex ? ({ duplex } as Record<string, unknown>) : {})
        });

        if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            throw new Error(
                `Pre-signed blob upload failed (${resp.status} ${resp.statusText})${errText ? `: ${errText}` : ""}`
            );
        }
    }

    /**
     * Step 3 of 3: Register / commit the uploaded blob as a new document or new version.
     */
    async commitDocument(
        projectId: string,
        payload: CommitDocumentPayload,
        projectPhaseId?: string
    ): Promise<{ documentId?: string; raw: unknown }> {
        const relPath = projectPhaseId
            ? `/project-phases/${encodeURIComponent(projectPhaseId)}/documents`
            : `/projects/${encodeURIComponent(projectId)}/documents`;

        // Strip undefined keys so we don't send nulls that fail strict schema validation
        const cleanPayload: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(payload)) {
            if (v !== undefined && v !== "") {
                cleanPayload[k] = v;
            }
        }

        const result = await this.apiJson<Record<string, unknown>>(relPath, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(cleanPayload)
        });

        const docId =
            typeof result.documentId === "string"
                ? result.documentId
                : typeof result.id === "string"
                  ? result.id
                  : undefined;

        return { documentId: docId, raw: result };
    }
}
