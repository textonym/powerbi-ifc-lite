/**
 * Zero-dependency .ifczip (ZIP) and .ifc.gz (GZip) unpacker using
 * browser-native DecompressionStream('deflate-raw' / 'gzip').
 * If the input is already plain IFC STEP text, returns it unchanged.
 */

export interface UnwrappedIfc {
    bytes: Uint8Array;
    innerFileName?: string;
    wasCompressed: boolean;
}

async function decompressStream(
    data: Uint8Array,
    format: "deflate-raw" | "gzip"
): Promise<Uint8Array> {
    if (typeof DecompressionStream === "undefined") {
        throw new Error(`DecompressionStream('${format}') is not supported in this browser.`);
    }
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    writer.write(data as BufferSource);
    writer.close();
    const ab = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(ab);
}

function findEndOfCentralDirectory(view: DataView, len: number): number {
    // EOCD signature 0x06054b50 is at least 22 bytes from end, max 65557 bytes with comment
    const minOffset = Math.max(0, len - 65557);
    for (let i = len - 22; i >= minOffset; i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            return i;
        }
    }
    return -1;
}

/**
 * Unwraps a .ifczip archive (finding the first .ifc entry inside the ZIP)
 * or a gzipped .ifc stream, returning raw UTF-8 STEP IFC bytes.
 */
export async function unwrapIfcBytes(input: Uint8Array): Promise<UnwrappedIfc> {
    if (input.length < 4) {
        return { bytes: input, wasCompressed: false };
    }

    // 1. GZip magic bytes: 0x1F 0x8B
    if (input[0] === 0x1f && input[1] === 0x8b) {
        const out = await decompressStream(input, "gzip");
        return { bytes: out, wasCompressed: true };
    }

    // 2. ZIP magic bytes: "PK\x03\x04" (0x50 0x4B 0x03 0x04)
    if (input[0] === 0x50 && input[1] === 0x4b && input[2] === 0x03 && input[3] === 0x04) {
        const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
        const eocdOffset = findEndOfCentralDirectory(view, input.byteLength);
        if (eocdOffset < 0) {
            throw new Error("Invalid .ifczip archive (missing ZIP central directory).");
        }

        const totalEntries = view.getUint16(eocdOffset + 10, true);
        const cdOffset = view.getUint32(eocdOffset + 16, true);
        const decoder = new TextDecoder("utf-8", { fatal: false });

        let cursor = cdOffset;
        let fallbackEntry: {
            name: string;
            method: number;
            compSize: number;
            localHeaderOffset: number;
        } | null = null;
        let ifcEntry: typeof fallbackEntry = null;

        for (let i = 0; i < totalEntries && cursor + 46 <= input.byteLength; i++) {
            if (view.getUint32(cursor, true) !== 0x02014b50) break;

            const method = view.getUint16(cursor + 10, true);
            const compSize = view.getUint32(cursor + 20, true);
            const nameLen = view.getUint16(cursor + 28, true);
            const extraLen = view.getUint16(cursor + 30, true);
            const commentLen = view.getUint16(cursor + 32, true);
            const localHeaderOffset = view.getUint32(cursor + 42, true);

            const nameBytes = input.subarray(cursor + 46, cursor + 46 + nameLen);
            const name = decoder.decode(nameBytes);
            cursor += 46 + nameLen + extraLen + commentLen;

            if (name.endsWith("/")) continue;

            const entry = { name, method, compSize, localHeaderOffset };
            if (/\.ifc$/i.test(name)) {
                ifcEntry = entry;
                break;
            }
            if (!fallbackEntry) {
                fallbackEntry = entry;
            }
        }

        const chosen = ifcEntry ?? fallbackEntry;
        if (!chosen) {
            throw new Error("No IFC file found inside .ifczip archive.");
        }

        // Parse local file header to find exact compressed payload start
        const lh = chosen.localHeaderOffset;
        if (lh + 30 > input.byteLength || view.getUint32(lh, true) !== 0x04034b50) {
            throw new Error("Corrupted local file header in .ifczip archive.");
        }
        const lhNameLen = view.getUint16(lh + 26, true);
        const lhExtraLen = view.getUint16(lh + 28, true);
        const dataStart = lh + 30 + lhNameLen + lhExtraLen;
        const compSlice = input.subarray(dataStart, dataStart + chosen.compSize);

        if (chosen.method === 0) {
            // Stored (uncompressed)
            return {
                bytes: new Uint8Array(compSlice),
                innerFileName: chosen.name,
                wasCompressed: true
            };
        }
        if (chosen.method === 8) {
            // Deflate
            const out = await decompressStream(compSlice, "deflate-raw");
            return {
                bytes: out,
                innerFileName: chosen.name,
                wasCompressed: true
            };
        }
        throw new Error(`Unsupported ZIP compression method (${chosen.method}) in .ifczip.`);
    }

    // 3. Plain IFC STEP bytes
    return { bytes: input, wasCompressed: false };
}
