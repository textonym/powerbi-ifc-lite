/**
 * Lightweight, zero-dependency STEP/IFC metadata extractor.
 * Extracts GlobalId, Name, ObjectType, Tag, IfcType, Storey containment,
 * project name, and schema version directly from IFC STEP bytes.
 */

export interface ElementMetadata {
    expressId: number;
    ifcType: string;
    globalId?: string;
    name?: string;
    description?: string;
    objectType?: string;
    tag?: string;
    storey?: string;
}

export interface ModelMetadata {
    schema: string;
    projectName: string;
    byExpressId: Map<number, ElementMetadata>;
    byGlobalId: Map<string, number>;
    storeys: string[];
}

const ENTITY_RE = /#(\d+)\s*=\s*([A-Z0-9_]+)\s*\(([^;]*)\)\s*;/g;

function decodeStepString(raw: string): string {
    // Handle STEP unicode escapes \X2\...\X0\ and escaped quotes ''
    let s = raw.replace(/''/g, "'");
    s = s.replace(/\\X2\\([0-9A-Fa-f]+)\\X0\\/g, (_m, hex: string) => {
        let out = "";
        for (let i = 0; i < hex.length; i += 4) {
            out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
        }
        return out;
    });
    return s;
}

function splitTopLevelArgs(argsStr: string, maxArgs = 9): string[] {
    const args: string[] = [];
    let current = "";
    let depth = 0;
    let inString = false;

    for (let i = 0; i < argsStr.length; i++) {
        const ch = argsStr[i];
        if (inString) {
            current += ch;
            if (ch === "'") {
                if (argsStr[i + 1] === "'") {
                    current += "'";
                    i++;
                } else {
                    inString = false;
                }
            }
            continue;
        }
        if (ch === "'") {
            inString = true;
            current += ch;
        } else if (ch === "(") {
            depth++;
            current += ch;
        } else if (ch === ")") {
            depth--;
            current += ch;
        } else if (ch === "," && depth === 0) {
            args.push(current.trim());
            current = "";
            if (args.length >= maxArgs) {
                return args;
            }
        } else {
            current += ch;
        }
    }
    if (current.length > 0 && args.length < maxArgs) {
        args.push(current.trim());
    }
    return args;
}

function parseOptionalString(token: string | undefined): string | undefined {
    if (!token || token === "$" || token === "*") return undefined;
    if (token.startsWith("'") && token.endsWith("'") && token.length >= 2) {
        return decodeStepString(token.slice(1, -1));
    }
    return undefined;
}

function normalizeIfcType(upperType: string): string {
    if (!upperType.startsWith("IFC")) return upperType;
    const known: Record<string, string> = {
        IFCWALL: "IfcWall",
        IFCWALLSTANDARDCASE: "IfcWallStandardCase",
        IFCSLAB: "IfcSlab",
        IFCWINDOW: "IfcWindow",
        IFCDOOR: "IfcDoor",
        IFCCOLUMN: "IfcColumn",
        IFCBEAM: "IfcBeam",
        IFCROOF: "IfcRoof",
        IFCSTAIR: "IfcStair",
        IFCSTAIRFLIGHT: "IfcStairFlight",
        IFCRAILING: "IfcRailing",
        IFCSPACE: "IfcSpace",
        IFCOPENINGELEMENT: "IfcOpeningElement",
        IFCFURNISHINGELEMENT: "IfcFurnishingElement",
        IFCFURNITURE: "IfcFurniture",
        IFCCURTAINWALL: "IfcCurtainWall",
        IFCPLATE: "IfcPlate",
        IFCMEMBER: "IfcMember",
        IFCCOVERING: "IfcCovering",
        IFCFOOTING: "IfcFooting",
        IFCPILE: "IfcPile",
        IFCRAMP: "IfcRamp",
        IFCBUILDINGELEMENTPROXY: "IfcBuildingElementProxy",
        IFCFLOWTERMINAL: "IfcFlowTerminal",
        IFCFLOWSEGMENT: "IfcFlowSegment",
        IFCFLOWFITTING: "IfcFlowFitting",
        IFCPIPSEGMENT: "IfcPipeSegment",
        IFCDUCTSEGMENT: "IfcDuctSegment",
        IFCBUILDINGSTOREY: "IfcBuildingStorey",
        IFCBUILDING: "IfcBuilding",
        IFCSITE: "IfcSite",
        IFCPROJECT: "IfcProject"
    };
    return known[upperType] || ("Ifc" + upperType.slice(3, 4) + upperType.slice(4).toLowerCase());
}

export function extractStepMetadata(bytes: Uint8Array): ModelMetadata {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const text = decoder.decode(bytes);

    let schema = "IFC";
    const schemaMatch = text.match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i);
    if (schemaMatch) {
        schema = schemaMatch[1];
    }

    const byExpressId = new Map<number, ElementMetadata>();
    const byGlobalId = new Map<string, number>();
    const storeyNames = new Map<number, string>();
    const containmentRels: Array<{ storeyId: number; elementIds: number[] }> = [];
    let projectName = "";

    // Only parse entities in the DATA section if present
    const dataIdx = text.indexOf("DATA;");
    const scanText = dataIdx >= 0 ? text.slice(dataIdx) : text;

    ENTITY_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ENTITY_RE.exec(scanText)) !== null) {
        const expressId = parseInt(match[1], 10);
        const upperType = match[2];
        const rawArgs = match[3];

        // Skip pure geometry/math entities for speed
        if (
            upperType.startsWith("IFCCARTESIAN") ||
            upperType.startsWith("IFCDIRECTION") ||
            upperType.startsWith("IFCAXIS") ||
            upperType.startsWith("IFCLOCALPLACEMENT") ||
            upperType.startsWith("IFCPOLYLOOP") ||
            upperType.startsWith("IFCFACE") ||
            upperType.startsWith("IFCTRIANGULATED") ||
            upperType.startsWith("IFCEXTRUDED") ||
            upperType.startsWith("IFCRECTANGLE") ||
            upperType.startsWith("IFCSHAPE") ||
            upperType.startsWith("IFCPRODUCTDEFINITION") ||
            upperType.startsWith("IFCCOLOUR") ||
            upperType.startsWith("IFCSURFACE") ||
            upperType.startsWith("IFCSTYLED") ||
            upperType.startsWith("IFCGEOMETRIC")
        ) {
            continue;
        }

        if (upperType === "IFCRELCONTAINEDINSPATIALSTRUCTURE") {
            const args = splitTopLevelArgs(rawArgs, 6);
            // args[4] = RelatedElements (#1,#2,...), args[5] = RelatingStructure (#storey)
            if (args.length >= 6) {
                const storeyMatch = args[5].match(/#(\d+)/);
                if (storeyMatch) {
                    const storeyId = parseInt(storeyMatch[1], 10);
                    const elementIds: number[] = [];
                    const refRe = /#(\d+)/g;
                    let rm: RegExpExecArray | null;
                    while ((rm = refRe.exec(args[4])) !== null) {
                        elementIds.push(parseInt(rm[1], 10));
                    }
                    containmentRels.push({ storeyId, elementIds });
                }
            }
            continue;
        }

        // Most IfcRoot entities start with a 22-char GlobalId string
        if (!rawArgs.trimStart().startsWith("'")) {
            continue;
        }

        const args = splitTopLevelArgs(rawArgs, 9);
        const globalId = parseOptionalString(args[0]);
        if (!globalId) continue;

        const name = parseOptionalString(args[2]);
        const description = parseOptionalString(args[3]);
        const objectType = parseOptionalString(args[4]);
        const tag = parseOptionalString(args[7]);
        const ifcType = normalizeIfcType(upperType);

        if (upperType === "IFCPROJECT" && name) {
            projectName = name;
        }
        if (upperType === "IFCBUILDINGSTOREY") {
            storeyNames.set(expressId, name || `Storey #${expressId}`);
        }

        const meta: ElementMetadata = {
            expressId,
            ifcType,
            globalId,
            name,
            description,
            objectType,
            tag
        };
        byExpressId.set(expressId, meta);
        byGlobalId.set(globalId, expressId);
    }

    // Attach storey names to contained elements
    for (const rel of containmentRels) {
        const sName = storeyNames.get(rel.storeyId);
        if (!sName) continue;
        for (const elId of rel.elementIds) {
            const meta = byExpressId.get(elId);
            if (meta) {
                meta.storey = sName;
            }
        }
    }

    return {
        schema,
        projectName,
        byExpressId,
        byGlobalId,
        storeys: Array.from(storeyNames.values())
    };
}
