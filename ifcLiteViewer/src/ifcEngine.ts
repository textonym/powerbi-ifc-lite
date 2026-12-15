/**
 * Self-contained IFC-Lite Rust/WASM geometry engine wrapper for Power BI.
 * Decompresses the inline gzipped @ifc-lite/wasm/core binary using native
 * DecompressionStream('gzip') so zero external fetch/CORS/MIME calls are needed.
 * Supports federated multi-model loading via smart sharedRtcOffset, plus
 * IfcAlignment 3D centerlines and IfcGrid axes overlays.
 */

import initWasm, { IfcAPI, version as wasmVersion } from "./vendor/ifcLiteCore";
import { EMBEDDED_WASM_GZIP_BASE64 } from "./vendor/embeddedWasm";

export interface ParsedMesh {
    expressId: number;
    ifcType: string;
    geometryClass: number;
    positions: Float32Array;
    normals: Float32Array;
    indices: Uint32Array;
    color: [number, number, number, number];
    origin: [number, number, number];
}

export interface GeometryLoadResult {
    meshes: ParsedMesh[];
    alignmentLines: Float32Array;
    gridLines: Float32Array;
    elementCount: number;
    totalTriangles: number;
    parseMs: number;
    engineVersion: string;
    unitScale: number;
    rtcOffset: [number, number, number];
    needsShift: boolean;
    usedSharedRtc: boolean;
}

export interface LoadProgress {
    phase: "wasm" | "prepass" | "geometry" | "done";
    percent: number;
    message: string;
}

let wasmInitPromise: Promise<void> | null = null;

function base64ToUint8Array(base64: string): Uint8Array {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function gunzipBytes(compressed: Uint8Array): Promise<ArrayBuffer> {
    if (typeof DecompressionStream === "undefined") {
        throw new Error("DecompressionStream('gzip') is required by this browser environment.");
    }
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    writer.write(compressed as BufferSource);
    writer.close();
    return new Response(ds.readable).arrayBuffer();
}

export async function ensureWasmInitialized(): Promise<string> {
    if (!wasmInitPromise) {
        wasmInitPromise = (async () => {
            const compressed = base64ToUint8Array(EMBEDDED_WASM_GZIP_BASE64);
            const wasmBuffer = await gunzipBytes(compressed);
            await initWasm({ module_or_path: wasmBuffer });
        })();
    }
    await wasmInitPromise;
    try {
        return wasmVersion();
    } catch {
        return "ifc-lite-core";
    }
}

export async function parseIfcGeometry(
    bytes: Uint8Array,
    onProgress?: (progress: LoadProgress) => void,
    sharedRtcOffset?: [number, number, number] | null
): Promise<GeometryLoadResult> {
    const t0 = performance.now();

    onProgress?.({ phase: "wasm", percent: 5, message: "Initializing WASM engine..." });
    const engineVersion = await ensureWasmInitialized();

    onProgress?.({ phase: "prepass", percent: 15, message: "Scanning IFC entities & styles..." });
    await new Promise((r) => setTimeout(r, 0));

    const api = new IfcAPI();
    const meshes: ParsedMesh[] = [];
    const distinctElements = new Set<number>();
    let totalTriangles = 0;

    try {
        const prePass = api.buildPrePassOnce(bytes);
        const totalJobs = prePass.totalJobs ?? 0;

        const rawRtc = prePass.rtcOffset ?? [0, 0, 0];
        const ownNeedsShift = Boolean(prePass.needsShift);
        // Only share the federation RTC origin when this model is ALSO georeferenced
        // and lies within 50 km of the shared origin (prevents shifting local-origin models away)
        let useShared = false;
        if (sharedRtcOffset !== undefined && sharedRtcOffset !== null && ownNeedsShift) {
            const dx = (rawRtc[0] ?? 0) - sharedRtcOffset[0];
            const dy = (rawRtc[1] ?? 0) - sharedRtcOffset[1];
            const dz = (rawRtc[2] ?? 0) - sharedRtcOffset[2];
            if (Math.hypot(dx, dy, dz) < 50000) {
                useShared = true;
            }
        }
        const rtcX = useShared ? sharedRtcOffset![0] : (rawRtc[0] ?? 0);
        const rtcY = useShared ? sharedRtcOffset![1] : (rawRtc[1] ?? 0);
        const rtcZ = useShared ? sharedRtcOffset![2] : (rawRtc[2] ?? 0);
        const needsShift = useShared ? true : ownNeedsShift;
        const unitScale = prePass.unitScale || 1.0;

        // Parse 3D IfcAlignment centerlines & IfcGrid axes in the exact same RTC frame
        let alignmentLines: Float32Array = new Float32Array(0);
        let gridLines: Float32Array = new Float32Array(0);
        try {
            const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
            const hasAlign = /IFCALIGNMENT/i.test(text);
            const hasGrid = /IFCGRIDAXIS/i.test(text);
            const frame = { x: rtcX, y: rtcY, z: rtcZ, needsShift };
            if (hasAlign && typeof api.parseAlignmentLinesInFrame === "function") {
                alignmentLines = api.parseAlignmentLinesInFrame(text, frame);
            }
            if (hasGrid && typeof api.parseGridLinesInFrame === "function") {
                gridLines = api.parseGridLinesInFrame(text, frame);
            }
        } catch {
            // Non-fatal: continue with solid mesh geometry
        }

        if (!prePass.jobs || totalJobs === 0) {
            return {
                meshes: [],
                alignmentLines,
                gridLines,
                elementCount: 0,
                totalTriangles: 0,
                parseMs: Math.round(performance.now() - t0),
                engineVersion,
                unitScale,
                rtcOffset: [rtcX, rtcY, rtcZ],
                needsShift,
                usedSharedRtc: useShared
            };
        }

        // Stream geometry in adaptive chunks so Power BI's UI stays responsive
        const batchSize = Math.max(80, Math.ceil(totalJobs / 24));

        for (let startJob = 0; startJob < totalJobs; startJob += batchSize) {
            const endJob = Math.min(startJob + batchSize, totalJobs);
            const jobSlice = prePass.jobs.slice(startJob * 3, endJob * 3);

            const collection = api.processGeometryBatch(
                bytes,
                jobSlice,
                unitScale,
                rtcX,
                rtcY,
                rtcZ,
                needsShift,
                prePass.voidKeys,
                prePass.voidCounts,
                prePass.voidValues,
                prePass.styleIds,
                prePass.styleColors,
                prePass.planeAngleToRadians,
                prePass.materialElementIds,
                prePass.materialColorCounts,
                prePass.materialColors
            );

            const count = collection.length;
            for (let i = 0; i < count; i++) {
                const raw = collection.takeMesh ? collection.takeMesh(i) : collection.get(i);
                if (!raw) continue;
                try {
                    if (raw.geometryClass === 2) continue;

                    const positions = raw.positions;
                    const indices = raw.indices;
                    if (!positions || positions.length === 0 || !indices || indices.length === 0) {
                        continue;
                    }

                    const normals = raw.normals;
                    const colorArr = raw.color;
                    const originArr = raw.origin;

                    distinctElements.add(raw.expressId);
                    meshes.push({
                        expressId: raw.expressId,
                        ifcType: raw.ifcType || "IfcProduct",
                        geometryClass: raw.geometryClass,
                        positions,
                        normals,
                        indices,
                        color: [
                            colorArr?.[0] ?? 0.78,
                            colorArr?.[1] ?? 0.8,
                            colorArr?.[2] ?? 0.84,
                            colorArr?.[3] ?? 1.0
                        ],
                        origin: [
                            originArr?.[0] ?? 0,
                            originArr?.[1] ?? 0,
                            originArr?.[2] ?? 0
                        ]
                    });
                    totalTriangles += Math.floor(indices.length / 3);
                } finally {
                    raw.free();
                }
            }
            collection.free();

            const pct = 18 + Math.round((endJob / totalJobs) * 78);
            onProgress?.({
                phase: "geometry",
                percent: pct,
                message: `Tessellating ${endJob.toLocaleString()} / ${totalJobs.toLocaleString()} elements...`
            });

            await new Promise((r) => setTimeout(r, 0));
        }

        onProgress?.({ phase: "done", percent: 100, message: "Loaded" });
        return {
            meshes,
            alignmentLines,
            gridLines,
            elementCount: distinctElements.size,
            totalTriangles,
            parseMs: Math.round(performance.now() - t0),
            engineVersion,
            unitScale,
            rtcOffset: [rtcX, rtcY, rtcZ],
            needsShift,
            usedSharedRtc: useShared
        };
    } finally {
        try {
            api.clearPrePassCache();
        } catch {
            // ignore cleanup errors
        }
        api.free();
    }
}
