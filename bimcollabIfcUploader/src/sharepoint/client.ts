import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
    SharePointDrive,
    SharePointItem,
    SharePointSite
} from "../types.js";
import { SharePointAuthManager } from "./auth.js";

const DEFAULT_GRAPH_BASE = "https://graph.microsoft.com/v1.0";

export function isIfcFileName(name: string): boolean {
    return /\.(ifc|ifczip)$/i.test(name.trim());
}

/**
 * Encodes a SharePoint sharing/web URL into the Microsoft Graph `shares/{encodedUrl}` ID format.
 */
export function encodeGraphSharingUrl(sharingUrl: string): string {
    const b64 = Buffer.from(sharingUrl.trim(), "utf8")
        .toString("base64")
        .replace(/=+$/g, "")
        .replace(/\//g, "_")
        .replace(/\+/g, "-");
    return `u!${b64}`;
}

interface RawGraphDriveItem {
    id: string;
    name: string;
    size?: number;
    folder?: { childCount?: number };
    file?: { mimeType?: string };
    lastModifiedDateTime?: string;
    webUrl?: string;
    parentReference?: {
        driveId?: string;
        path?: string;
    };
}

function mapDriveItem(raw: RawGraphDriveItem, fallbackDriveId: string): SharePointItem {
    const isFolder = Boolean(raw.folder);
    return {
        id: raw.id,
        name: raw.name,
        isFolder,
        isIfc: !isFolder && isIfcFileName(raw.name),
        size: raw.size ?? 0,
        lastModifiedDateTime: raw.lastModifiedDateTime,
        webUrl: raw.webUrl,
        driveId: raw.parentReference?.driveId || fallbackDriveId,
        parentPath: raw.parentReference?.path
    };
}

export class SharePointClient {
    private readonly auth: SharePointAuthManager;
    private readonly graphBase: string;

    constructor(auth: SharePointAuthManager, graphBase = DEFAULT_GRAPH_BASE) {
        this.auth = auth;
        this.graphBase = graphBase.replace(/\/+$/, "");
    }

    private async graphFetch(urlPathOrAbs: string, init?: RequestInit): Promise<Response> {
        const token = await this.auth.getAccessToken();
        const url = /^https?:\/\//i.test(urlPathOrAbs)
            ? urlPathOrAbs
            : `${this.graphBase}${urlPathOrAbs}`;

        const resp = await fetch(url, {
            ...init,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/json",
                ...(init?.headers as Record<string, string> | undefined)
            }
        });

        if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            throw new Error(
                `Microsoft Graph ${resp.status} ${resp.statusText} (${urlPathOrAbs})${errText ? `: ${errText}` : ""}`
            );
        }
        return resp;
    }

    async searchSites(query = "*"): Promise<SharePointSite[]> {
        const q = query.trim() || "*";
        const resp = await this.graphFetch(
            `/sites?search=${encodeURIComponent(q)}&$top=50`
        );
        const json = (await resp.json()) as {
            value?: Array<{
                id: string;
                displayName?: string;
                name?: string;
                webUrl?: string;
            }>;
        };
        return (json.value || [])
            .map((s) => ({
                id: s.id,
                displayName: s.displayName || s.name || s.webUrl || s.id,
                name: s.name || s.displayName || "",
                webUrl: s.webUrl || ""
            }))
            .sort((a, b) => a.displayName.localeCompare(b.displayName));
    }

    async getSiteByUrl(siteUrl: string): Promise<SharePointSite> {
        const parsed = new URL(siteUrl.trim());
        const host = parsed.hostname;
        const cleanPath = parsed.pathname.replace(/\/+$/, "");
        const endpoint = cleanPath
            ? `/sites/${encodeURIComponent(host)}:${cleanPath}`
            : `/sites/${encodeURIComponent(host)}`;

        const resp = await this.graphFetch(endpoint);
        const s = (await resp.json()) as {
            id: string;
            displayName?: string;
            name?: string;
            webUrl?: string;
        };
        return {
            id: s.id,
            displayName: s.displayName || s.name || siteUrl,
            name: s.name || s.displayName || "",
            webUrl: s.webUrl || siteUrl
        };
    }

    async listDrives(siteId: string): Promise<SharePointDrive[]> {
        const resp = await this.graphFetch(`/sites/${encodeURIComponent(siteId)}/drives`);
        const json = (await resp.json()) as {
            value?: Array<{
                id: string;
                name?: string;
                driveType?: string;
                webUrl?: string;
            }>;
        };
        return (json.value || [])
            .map((d) => ({
                id: d.id,
                name: d.name || d.id,
                driveType: d.driveType,
                webUrl: d.webUrl
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    async listFolderItems(
        driveId: string,
        folderId?: string
    ): Promise<SharePointItem[]> {
        const endpoint = folderId
            ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(folderId)}/children?$top=200`
            : `/drives/${encodeURIComponent(driveId)}/root/children?$top=200`;

        const items: SharePointItem[] = [];
        let nextUrl: string | undefined = endpoint;

        while (nextUrl && items.length < 2000) {
            const resp = await this.graphFetch(nextUrl);
            const json = (await resp.json()) as {
                value?: RawGraphDriveItem[];
                "@odata.nextLink"?: string;
            };
            for (const raw of json.value || []) {
                items.push(mapDriveItem(raw, driveId));
            }
            nextUrl = json["@odata.nextLink"];
        }

        // Folders first, then IFC files, then everything else alphabetically
        return items.sort((a, b) => {
            if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
            if (a.isIfc !== b.isIfc) return a.isIfc ? -1 : 1;
            return a.name.localeCompare(b.name);
        });
    }

    async resolveSharePointUrl(shareUrl: string): Promise<SharePointItem> {
        const encoded = encodeGraphSharingUrl(shareUrl);
        const resp = await this.graphFetch(`/shares/${encoded}/driveItem`);
        const raw = (await resp.json()) as RawGraphDriveItem;
        return mapDriveItem(raw, raw.parentReference?.driveId || "");
    }

    /**
     * Collects all `.ifc` and `.ifczip` files inside a SharePoint folder (optionally recursive).
     */
    async collectIfcFiles(
        driveId: string,
        folderId?: string,
        recursive = false
    ): Promise<SharePointItem[]> {
        const children = await this.listFolderItems(driveId, folderId);
        const result: SharePointItem[] = [];

        for (const item of children) {
            if (item.isFolder && recursive) {
                const nested = await this.collectIfcFiles(driveId, item.id, true);
                result.push(...nested);
            } else if (item.isIfc) {
                result.push(item);
            }
        }
        return result;
    }

    /**
     * Streams a SharePoint driveItem directly to a temporary file on disk to avoid buffering large IFCs in RAM.
     */
    async downloadItemToTempFile(
        driveId: string,
        itemId: string,
        fileName: string,
        onProgress?: (downloadedBytes: number, totalBytes: number) => void
    ): Promise<{ filePath: string; sizeBytes: number; cleanup: () => Promise<void> }> {
        const resp = await this.graphFetch(
            `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`,
            { headers: { Accept: "*/*" } }
        );

        const safeName = path.basename(fileName).replace(/[\\/:*?"<>|]/g, "_");
        const tempPath = path.join(
            os.tmpdir(),
            `bimcollab-sp-${crypto.randomBytes(6).toString("hex")}-${safeName}`
        );

        const totalBytes = Number(resp.headers.get("content-length") || 0);
        const writeStream = fs.createWriteStream(tempPath);
        let received = 0;

        try {
            if (resp.body) {
                const reader = resp.body.getReader();
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        received += value.byteLength;
                        if (!writeStream.write(value)) {
                            await new Promise<void>((resolve) =>
                                writeStream.once("drain", resolve)
                            );
                        }
                        onProgress?.(received, totalBytes);
                    }
                }
            } else {
                const ab = await resp.arrayBuffer();
                const buf = Buffer.from(ab);
                received = buf.byteLength;
                writeStream.write(buf);
                onProgress?.(received, received);
            }

            await new Promise<void>((resolve, reject) => {
                writeStream.on("finish", resolve);
                writeStream.on("error", reject);
                writeStream.end();
            });
        } catch (err) {
            writeStream.destroy();
            await fs.promises.unlink(tempPath).catch(() => {});
            throw err;
        }

        const stat = await fs.promises.stat(tempPath);
        return {
            filePath: tempPath,
            sizeBytes: stat.size,
            cleanup: async () => {
                await fs.promises.unlink(tempPath).catch(() => {});
            }
        };
    }
}
