/**
 * Zero-dependency BCF / BCFZIP (BCF 2.1 / 3.0) parser for Power BI custom visuals.
 * Uses browser-native DecompressionStream('deflate-raw') + DOMParser to extract
 * Topics (markup.bcf) and Viewpoints (*.bcfv) with 3D camera & pin positions.
 */

import { CameraBookmarkState } from "./ifcScene";

export interface BcfTopic {
    guid: string;
    title: string;
    status?: string;
    priority?: string;
    assignedTo?: string;
    description?: string;
    camera?: CameraBookmarkState;
    pinPos?: [number, number, number];
    relatedGuids: string[];
}

interface ZipEntry {
    name: string;
    method: number;
    compSize: number;
    localHeaderOffset: number;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
    if (typeof DecompressionStream === "undefined") {
        throw new Error("DecompressionStream('deflate-raw') is not supported in this browser.");
    }
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(data as BufferSource);
    writer.close();
    const ab = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(ab);
}

function findEocd(view: DataView, len: number): number {
    const minOffset = Math.max(0, len - 65557);
    for (let i = len - 22; i >= minOffset; i--) {
        if (view.getUint32(i, true) === 0x06054b50) return i;
    }
    return -1;
}

async function readZipTextEntries(input: Uint8Array): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (input.length < 22) return out;
    const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
    const eocd = findEocd(view, input.byteLength);
    if (eocd < 0) {
        throw new Error("Invalid .bcf / .bcfzip archive (missing ZIP central directory).");
    }

    const totalEntries = view.getUint16(eocd + 10, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    const decoder = new TextDecoder("utf-8", { fatal: false });

    const entries: ZipEntry[] = [];
    let cursor = cdOffset;
    for (let i = 0; i < totalEntries && cursor + 46 <= input.byteLength; i++) {
        if (view.getUint32(cursor, true) !== 0x02014b50) break;
        const method = view.getUint16(cursor + 10, true);
        const compSize = view.getUint32(cursor + 20, true);
        const nameLen = view.getUint16(cursor + 28, true);
        const extraLen = view.getUint16(cursor + 30, true);
        const commentLen = view.getUint16(cursor + 32, true);
        const localHeaderOffset = view.getUint32(cursor + 42, true);
        const name = decoder.decode(input.subarray(cursor + 46, cursor + 46 + nameLen));
        cursor += 46 + nameLen + extraLen + commentLen;
        if (!name.endsWith("/") && /\.(bcf|bcfv|xml)$/i.test(name)) {
            entries.push({ name: name.replace(/\\/g, "/"), method, compSize, localHeaderOffset });
        }
    }

    for (const e of entries) {
        const lh = e.localHeaderOffset;
        if (lh + 30 > input.byteLength || view.getUint32(lh, true) !== 0x04034b50) continue;
        const lhNameLen = view.getUint16(lh + 26, true);
        const lhExtraLen = view.getUint16(lh + 28, true);
        const start = lh + 30 + lhNameLen + lhExtraLen;
        const slice = input.subarray(start, start + e.compSize);
        let raw: Uint8Array;
        if (e.method === 0) {
            raw = slice;
        } else if (e.method === 8) {
            raw = await inflateRaw(slice);
        } else {
            continue;
        }
        out.set(e.name, decoder.decode(raw));
    }

    return out;
}

function getTagText(parent: Element | Document, tagName: string): string {
    const el = parent.getElementsByTagName(tagName)[0];
    return el?.textContent?.trim() || "";
}

function parseXmlVec3(parent: Element | Document, tagName: string): [number, number, number] | null {
    const el = parent.getElementsByTagName(tagName)[0];
    if (!el) return null;
    const x = Number(getTagText(el, "X"));
    const y = Number(getTagText(el, "Y"));
    const z = Number(getTagText(el, "Z"));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    return [x, y, z];
}

/**
 * Converts IFC Z-up world coordinates (meters) to Three.js Y-up local RTC coordinates
 * matching @ifc-lite/wasm: [x - rtcX, z - rtcZ, -(y - rtcY)].
 */
function ifcPointToScene(
    p: [number, number, number],
    rtc: [number, number, number] | null
): [number, number, number] {
    const rx = rtc ? rtc[0] : 0;
    const ry = rtc ? rtc[1] : 0;
    const rz = rtc ? rtc[2] : 0;
    return [p[0] - rx, p[2] - rz, -(p[1] - ry)];
}

function ifcDirToScene(d: [number, number, number]): [number, number, number] {
    return [d[0], d[2], -d[1]];
}

export async function parseBcfArchive(
    bytes: Uint8Array,
    sharedRtcOffset: [number, number, number] | null
): Promise<BcfTopic[]> {
    const files = await readZipTextEntries(bytes);
    const parser = new DOMParser();

    // Group files by top-level topic folder (e.g. "<guid>/markup.bcf")
    const folderMap = new Map<string, { markup?: string; viewpoints: string[] }>();
    for (const [path, xml] of files.entries()) {
        const parts = path.split("/").filter(Boolean);
        if (parts.length < 2) continue;
        const folder = parts[0];
        let bucket = folderMap.get(folder);
        if (!bucket) {
            bucket = { viewpoints: [] };
            folderMap.set(folder, bucket);
        }
        const fileName = parts[parts.length - 1].toLowerCase();
        if (fileName === "markup.bcf") {
            bucket.markup = xml;
        } else if (fileName.endsWith(".bcfv")) {
            bucket.viewpoints.push(xml);
        }
    }

    const topics: BcfTopic[] = [];
    for (const [folderGuid, bucket] of folderMap.entries()) {
        let title = folderGuid;
        let status: string | undefined;
        let priority: string | undefined;
        let assignedTo: string | undefined;
        let description: string | undefined;

        if (bucket.markup) {
            const doc = parser.parseFromString(bucket.markup, "application/xml");
            const topicEl = doc.getElementsByTagName("Topic")[0];
            if (topicEl) {
                title = getTagText(topicEl, "Title") || folderGuid;
                status = topicEl.getAttribute("TopicStatus") || getTagText(topicEl, "TopicStatus") || undefined;
                priority = getTagText(topicEl, "Priority") || undefined;
                assignedTo = getTagText(topicEl, "AssignedTo") || undefined;
                description = getTagText(topicEl, "Description") || undefined;
            }
        }

        let camera: CameraBookmarkState | undefined;
        let pinPos: [number, number, number] | undefined;
        const relatedGuids: string[] = [];

        if (bucket.viewpoints.length > 0) {
            const vpDoc = parser.parseFromString(bucket.viewpoints[0], "application/xml");
            const camEl =
                vpDoc.getElementsByTagName("PerspectiveCamera")[0] ??
                vpDoc.getElementsByTagName("OrthogonalCamera")[0];
            if (camEl) {
                const rawPos = parseXmlVec3(camEl, "CameraViewPoint");
                const rawDir = parseXmlVec3(camEl, "CameraDirection");
                if (rawPos && rawDir) {
                    const pos = ifcPointToScene(rawPos, sharedRtcOffset);
                    const dir = ifcDirToScene(rawDir);
                    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
                    const nx = dir[0] / len;
                    const ny = dir[1] / len;
                    const nz = dir[2] / len;
                    const lookDist = 18;
                    const target: [number, number, number] = [
                        pos[0] + nx * lookDist,
                        pos[1] + ny * lookDist,
                        pos[2] + nz * lookDist
                    ];
                    camera = { pos, target };
                    pinPos = target;
                }
            }

            const comps = vpDoc.getElementsByTagName("Component");
            for (let i = 0; i < comps.length && relatedGuids.length < 50; i++) {
                const gid = comps[i].getAttribute("IfcGuid")?.trim();
                if (gid) relatedGuids.push(gid);
            }
        }

        topics.push({
            guid: folderGuid,
            title,
            status,
            priority,
            assignedTo,
            description,
            camera,
            pinPos,
            relatedGuids
        });
    }

    return topics;
}
