/**
 * BIMcollab Nexus Documents API v1 client.
 * Base URL: https://api.eu.bimcollab.com/spaces/{spaceGuid}/documents/v1
 */

export interface BimcollabConfig {
    apiOrigin: string; // e.g. "https://api.eu.bimcollab.com"
    spaceGuid: string;
    bearerToken: string;
}

export interface BimcollabProject {
    projectId: string;
    name: string;
    locationId?: string;
}

export interface BimcollabDocument {
    documentId: string;
    documentNumber: string;
    fileName: string;
    discipline?: string;
    modifiedDate?: string;
    archived?: boolean;
}

interface RawDocItem {
    documentId?: string;
    documentNumber?: string;
    discipline?: { name?: string } | string;
    modifiedDate?: string;
    archived?: boolean;
    latestVersion?: {
        fileName?: string;
    };
}

export function cleanBearerToken(raw: string): string {
    return raw.trim().replace(/^Bearer\s+/i, "").trim();
}

/**
 * Best-effort decode of JWT payload to auto-extract `spaceGuid` when the user
 * pastes a BIMcollab Bearer token. Never throws on non-JWT strings.
 */
export function extractSpaceGuidFromJwt(rawToken: string): string | null {
    try {
        const token = cleanBearerToken(rawToken);
        const parts = token.split(".");
        if (parts.length < 2) return null;
        const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const jsonStr = atob(padded);
        const payload = JSON.parse(jsonStr) as { spaceGuid?: string };
        return typeof payload.spaceGuid === "string" && payload.spaceGuid.trim()
            ? payload.spaceGuid.trim()
            : null;
    } catch {
        return null;
    }
}

function buildHeaders(cfg: BimcollabConfig): Record<string, string> {
    return {
        Authorization: `Bearer ${cleanBearerToken(cfg.bearerToken)}`,
        "bimcollab-space-guid": cfg.spaceGuid.trim(),
        Accept: "application/json"
    };
}

function buildBaseUrl(cfg: BimcollabConfig): string {
    const origin = (cfg.apiOrigin || "https://api.eu.bimcollab.com").replace(/\/+$/, "");
    return `${origin}/spaces/${encodeURIComponent(cfg.spaceGuid.trim())}/documents/v1`;
}

export async function listBimcollabProjects(cfg: BimcollabConfig): Promise<BimcollabProject[]> {
    const url = `${buildBaseUrl(cfg)}/projects?limit=200`;
    const resp = await fetch(url, { headers: buildHeaders(cfg) });
    if (!resp.ok) {
        throw new Error(`BIMcollab API ${resp.status} ${resp.statusText}`);
    }
    const items = (await resp.json()) as BimcollabProject[];
    return (items || []).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
}

export async function listProjectIfcDocuments(
    cfg: BimcollabConfig,
    projectId: string
): Promise<BimcollabDocument[]> {
    const base = buildBaseUrl(cfg);
    const headers = buildHeaders(cfg);
    const allDocs: BimcollabDocument[] = [];
    const limit = 200;
    let offset = 0;

    // Paginate up to 2,000 docs to keep queries snappy
    while (offset < 2000) {
        const url = `${base}/projects/${encodeURIComponent(projectId)}/documents?limit=${limit}&offset=${offset}`;
        const resp = await fetch(url, { headers });
        if (!resp.ok) {
            throw new Error(`BIMcollab API ${resp.status} ${resp.statusText}`);
        }
        const batch = (await resp.json()) as RawDocItem[];
        if (!Array.isArray(batch) || batch.length === 0) break;

        for (const item of batch) {
            if (!item.documentId) continue;
            const fileName = item.latestVersion?.fileName || item.documentNumber || "";
            if (!/\.(ifc|ifczip)$/i.test(fileName)) continue;

            const disc =
                typeof item.discipline === "string"
                    ? item.discipline
                    : item.discipline?.name;

            allDocs.push({
                documentId: item.documentId,
                documentNumber: item.documentNumber || fileName,
                fileName,
                discipline: disc,
                modifiedDate: item.modifiedDate,
                archived: item.archived
            });
        }

        if (batch.length < limit) break;
        offset += limit;
    }

    return allDocs.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

export async function downloadBimcollabDocument(
    cfg: BimcollabConfig,
    documentId: string,
    onProgress?: (percent: number, message: string) => void
): Promise<{ fileName: string; bytes: Uint8Array }> {
    onProgress?.(3, "Requesting BIMcollab download link...");
    const metaUrl = `${buildBaseUrl(cfg)}/documents/${encodeURIComponent(documentId)}/download`;
    const metaResp = await fetch(metaUrl, { headers: buildHeaders(cfg) });
    if (!metaResp.ok) {
        throw new Error(`Download link failed (${metaResp.status} ${metaResp.statusText})`);
    }
    const meta = (await metaResp.json()) as { downloadUrl?: string; fileName?: string };
    if (!meta.downloadUrl) {
        throw new Error("BIMcollab did not return a downloadUrl.");
    }

    onProgress?.(6, `Downloading ${meta.fileName || "model"}...`);
    const fileResp = await fetch(meta.downloadUrl);
    if (!fileResp.ok) {
        throw new Error(`Blob download failed (${fileResp.status} ${fileResp.statusText})`);
    }

    const totalBytes = Number(fileResp.headers.get("content-length") || 0);
    if (fileResp.body && totalBytes > 0) {
        const reader = fileResp.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
                chunks.push(value);
                received += value.byteLength;
                const dlPct = 6 + Math.round((received / totalBytes) * 14); // 6% -> 20%
                const mb = (received / 1024 / 1024).toFixed(2);
                const totMb = (totalBytes / 1024 / 1024).toFixed(2);
                onProgress?.(dlPct, `Downloading ${mb} / ${totMb} MB...`);
            }
        }

        const merged = new Uint8Array(received);
        let pos = 0;
        for (const c of chunks) {
            merged.set(c, pos);
            pos += c.byteLength;
        }
        return { fileName: meta.fileName || "model.ifc", bytes: merged };
    }

    const ab = await fileResp.arrayBuffer();
    return { fileName: meta.fileName || "model.ifc", bytes: new Uint8Array(ab) };
}
