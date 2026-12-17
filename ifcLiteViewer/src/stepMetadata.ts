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

export interface PropertyItem {
    name: string;
    value: string;
}

export interface PropertyGroup {
    setName: string;
    items: PropertyItem[];
}

export interface ModelMetadata {
    schema: string;
    projectName: string;
    byExpressId: Map<number, ElementMetadata>;
    byGlobalId: Map<string, number>;
    storeys: string[];
}

const IFC_B64 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";

/**
 * Converts a standard 36-char hyphenated UUID (e.g. "12345678-1234-5678-9abc-def012345678")
 * into a 22-char IFC compressed GlobalId so Power BI tables work with either format.
 */
export function uuidToIfcGuid(uuid: string): string | null {
    const hex = uuid.replace(/-/g, "").trim();
    if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;

    const bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
        bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }

    const encode = (val: number, len: number): string => {
        let out = "";
        let v = val;
        for (let i = 0; i < len; i++) {
            out = IFC_B64[v & 63] + out;
            v = Math.floor(v / 64);
        }
        return out;
    };

    let res = encode(bytes[0], 2);
    for (let i = 1; i < 16; i += 3) {
        const num = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
        res += encode(num, 4);
    }
    return res;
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
        if (
            upperType === "IFCBUILDINGSTOREY" ||
            upperType === "IFCFACILITYPART" ||
            upperType === "IFCBRIDGEPART" ||
            upperType === "IFCRAILWAYPART" ||
            upperType === "IFCROADPART" ||
            upperType === "IFCSITE" ||
            upperType === "IFCBUILDING"
        ) {
            storeyNames.set(expressId, name || `${ifcType} #${expressId}`);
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

function cleanTypedStepValue(raw: string | undefined): string {
    if (!raw || raw === "$" || raw === "*") return "";
    // Unwrap typed values like IFCIDENTIFIER('ABC'), IFCLENGTHMEASURE(3.2), IFCBOOLEAN(.T.)
    const typedMatch = raw.match(/^[A-Z0-9_]+\s*\((.*)\)$/);
    const inner = typedMatch ? typedMatch[1].trim() : raw.trim();
    if (inner === ".T.") return "True";
    if (inner === ".F.") return "False";
    if (inner === ".U.") return "Unknown";
    if (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2) {
        return decodeStepString(inner.slice(1, -1));
    }
    if (inner.startsWith(".") && inner.endsWith(".")) {
        return inner.slice(1, -1);
    }
    return inner;
}

/**
 * Lazy, on-demand Property Set (Pset_*) and Quantity Set (Qto_*) extractor
 * for a single clicked element. Runs in ~5-25 ms with zero load-time overhead.
 */
export function extractElementPropertiesOnDemand(
    bytes: Uint8Array,
    expressId: number
): PropertyGroup[] {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const dataIdx = text.indexOf("DATA;");
    const scanText = dataIdx >= 0 ? text.slice(dataIdx) : text;

    // 1. Find all IFCRELDEFINESBYPROPERTIES referencing #expressId
    const psetIds = new Set<number>();
    const targetToken = new RegExp(`#${expressId}(?!\\d)`);
    const relRe = /#\d+\s*=\s*IFCRELDEFINESBYPROPERTIES\s*\(([^;]*)\)\s*;/g;
    let m: RegExpExecArray | null;
    while ((m = relRe.exec(scanText)) !== null) {
        const rawArgs = m[1];
        if (!targetToken.test(rawArgs)) continue;
        const args = splitTopLevelArgs(rawArgs, 6);
        if (args.length < 6) continue;
        // args[4] = RelatedObjects (#1,#2,...), args[5] = RelatingPropertyDefinition (#pset)
        if (!targetToken.test(args[4])) continue;
        const psetMatch = args[5].match(/#(\d+)/);
        if (psetMatch) {
            psetIds.add(parseInt(psetMatch[1], 10));
        }
    }

    if (psetIds.size === 0) return [];

    // 2. Resolve each IFCPROPERTYSET / IFCELEMENTQUANTITY -> child property/quantity IDs
    const setSpecs: Array<{ setName: string; childIds: number[] }> = [];
    const neededChildIds = new Set<number>();

    for (const psetId of psetIds) {
        const setRe = new RegExp(`#${psetId}\\s*=\\s*(IFCPROPERTYSET|IFCELEMENTQUANTITY)\\s*\\(([^;]*)\\)\\s*;`);
        const sm = setRe.exec(scanText);
        if (!sm) continue;
        const kind = sm[1];
        const args = splitTopLevelArgs(sm[2], 6);
        const setName = parseOptionalString(args[2]) || `${kind} #${psetId}`;
        // IFCPROPERTYSET: HasProperties is args[4]; IFCELEMENTQUANTITY: Quantities is args[5]
        const listArg = kind === "IFCPROPERTYSET" ? args[4] : args[5];
        if (!listArg) continue;

        const childIds: number[] = [];
        const refRe = /#(\d+)/g;
        let rm: RegExpExecArray | null;
        while ((rm = refRe.exec(listArg)) !== null) {
            const cid = parseInt(rm[1], 10);
            childIds.push(cid);
            neededChildIds.add(cid);
        }
        if (childIds.length > 0) {
            setSpecs.push({ setName, childIds });
        }
    }

    if (neededChildIds.size === 0) return [];

    // 3. Single pass to resolve only the needed property/quantity entities
    const resolved = new Map<number, PropertyItem>();
    const propRe = /#(\d+)\s*=\s*(IFCPROPERTYSINGLEVALUE|IFCPROPERTYENUMERATEDVALUE|IFCQUANTITYLENGTH|IFCQUANTITYAREA|IFCQUANTITYVOLUME|IFCQUANTITYWEIGHT|IFCQUANTITYCOUNT)\s*\(([^;]*)\)\s*;/g;
    while ((m = propRe.exec(scanText)) !== null) {
        const id = parseInt(m[1], 10);
        if (!neededChildIds.has(id)) continue;
        const kind = m[2];
        const args = splitTopLevelArgs(m[3], 5);
        const propName = parseOptionalString(args[0]) || `#${id}`;

        let valStr = "";
        if (kind === "IFCPROPERTYSINGLEVALUE") {
            valStr = cleanTypedStepValue(args[2]);
        } else if (kind === "IFCPROPERTYENUMERATEDVALUE") {
            const listInner = (args[2] || "").replace(/^\(|\)$/g, "");
            valStr = splitTopLevelArgs(listInner, 10).map(cleanTypedStepValue).filter(Boolean).join(", ");
        } else {
            // Quantity: args[3] is numeric value
            const num = cleanTypedStepValue(args[3]);
            const unitSuffix: Record<string, string> = {
                IFCQUANTITYLENGTH: " m",
                IFCQUANTITYAREA: " m²",
                IFCQUANTITYVOLUME: " m³",
                IFCQUANTITYWEIGHT: " kg",
                IFCQUANTITYCOUNT: ""
            };
            valStr = num ? `${num}${unitSuffix[kind] ?? ""}` : "";
        }

        if (valStr !== "") {
            resolved.set(id, { name: propName, value: valStr });
        }
    }

    const groups: PropertyGroup[] = [];
    for (const spec of setSpecs) {
        const items: PropertyItem[] = [];
        for (const cid of spec.childIds) {
            const item = resolved.get(cid);
            if (item) items.push(item);
        }
        if (items.length > 0) {
            groups.push({ setName: spec.setName, items });
        }
    }

    return groups.sort((a, b) => a.setName.localeCompare(b.setName));
}

/**
 * Single-pass bulk extractor for all Property Sets (Pset_*) and Quantity Sets (Qto_*)
 * across an entire IFC model, including properties inherited via IFCRELDEFINESBYTYPE.
 * Returns: Map<expressId, Map<psetName, Map<propName, valueString>>>.
 * Runs in ~40-150 ms for a 10 MB IFC file.
 */
export function extractAllModelProperties(
    bytes: Uint8Array
): Map<number, Map<string, Map<string, string>>> {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const dataIdx = text.indexOf("DATA;");
    const scanText = dataIdx >= 0 ? text.slice(dataIdx) : text;

    // 1. Single pass over relevant property/relation entities
    const propValues = new Map<number, { name: string; value: string }>();
    const psetDefs = new Map<number, { setName: string; childIds: number[] }>();
    const relProps: Array<{ elementIds: number[]; psetId: number }> = [];
    const relTypes: Array<{ elementIds: number[]; typeId: number }> = [];
    const typeHasPsets = new Map<number, number[]>();

    const parseRefs = (str: string | undefined): number[] => {
        if (!str) return [];
        const out: number[] = [];
        const re = /#(\d+)/g;
        let rm: RegExpExecArray | null;
        while ((rm = re.exec(str)) !== null) {
            out.push(parseInt(rm[1], 10));
        }
        return out;
    };

    const scanRe = /#(\d+)\s*=\s*([A-Z0-9_]+)\s*\(([^;]*)\)\s*;/g;
    let m: RegExpExecArray | null;
    while ((m = scanRe.exec(scanText)) !== null) {
        const id = parseInt(m[1], 10);
        const kind = m[2];
        const rawArgs = m[3];

        if (kind === "IFCPROPERTYSINGLEVALUE") {
            const args = splitTopLevelArgs(rawArgs, 4);
            const propName = parseOptionalString(args[0]);
            if (propName) {
                propValues.set(id, { name: propName, value: cleanTypedStepValue(args[2]) });
            }
        } else if (kind === "IFCPROPERTYENUMERATEDVALUE") {
            const args = splitTopLevelArgs(rawArgs, 4);
            const propName = parseOptionalString(args[0]);
            if (propName) {
                const listInner = (args[2] || "").replace(/^\(|\)$/g, "");
                const valStr = splitTopLevelArgs(listInner, 10).map(cleanTypedStepValue).filter(Boolean).join(", ");
                propValues.set(id, { name: propName, value: valStr });
            }
        } else if (
            kind === "IFCQUANTITYLENGTH" ||
            kind === "IFCQUANTITYAREA" ||
            kind === "IFCQUANTITYVOLUME" ||
            kind === "IFCQUANTITYWEIGHT" ||
            kind === "IFCQUANTITYCOUNT"
        ) {
            const args = splitTopLevelArgs(rawArgs, 5);
            const propName = parseOptionalString(args[0]);
            if (propName) {
                propValues.set(id, { name: propName, value: cleanTypedStepValue(args[3]) });
            }
        } else if (kind === "IFCPROPERTYSET" || kind === "IFCELEMENTQUANTITY") {
            const args = splitTopLevelArgs(rawArgs, 6);
            const setName = parseOptionalString(args[2]);
            const listArg = kind === "IFCPROPERTYSET" ? args[4] : args[5];
            if (setName) {
                psetDefs.set(id, { setName, childIds: parseRefs(listArg) });
            }
        } else if (kind === "IFCRELDEFINESBYPROPERTIES") {
            const args = splitTopLevelArgs(rawArgs, 6);
            if (args.length >= 6) {
                const psetMatch = args[5].match(/#(\d+)/);
                if (psetMatch) {
                    const psetId = parseInt(psetMatch[1], 10);
                    const elementIds = parseRefs(args[4]);
                    if (elementIds.length > 0) {
                        relProps.push({ elementIds, psetId });
                    }
                }
            }
        } else if (kind === "IFCRELDEFINESBYTYPE") {
            const args = splitTopLevelArgs(rawArgs, 6);
            if (args.length >= 6) {
                const typeMatch = args[5].match(/#(\d+)/);
                if (typeMatch) {
                    const typeId = parseInt(typeMatch[1], 10);
                    const elementIds = parseRefs(args[4]);
                    if (elementIds.length > 0) {
                        relTypes.push({ elementIds, typeId });
                    }
                }
            }
        } else if (kind.endsWith("TYPE") && rawArgs.includes("#")) {
            // IfcTypeObject subclasses hold HasPropertySets in args[5] (0-indexed)
            const args = splitTopLevelArgs(rawArgs, 7);
            if (args.length >= 6 && args[5].startsWith("(")) {
                const psetRefs = parseRefs(args[5]);
                if (psetRefs.length > 0) {
                    typeHasPsets.set(id, psetRefs);
                }
            }
        }
    }

    // 2. Materialize psetId -> Map<propName, value>
    const resolvedPsets = new Map<number, { setName: string; props: Map<string, string> }>();
    for (const [psetId, def] of psetDefs.entries()) {
        const props = new Map<string, string>();
        for (const cid of def.childIds) {
            const pv = propValues.get(cid);
            if (pv) {
                props.set(pv.name, pv.value);
            }
        }
        resolvedPsets.set(psetId, { setName: def.setName, props });
    }

    // 3. Attach properties to elements (type-inherited first, then instance overrides)
    const result = new Map<number, Map<string, Map<string, string>>>();
    const attachPset = (elId: number, psetId: number): void => {
        const pset = resolvedPsets.get(psetId);
        if (!pset) return;
        let elMap = result.get(elId);
        if (!elMap) {
            elMap = new Map<string, Map<string, string>>();
            result.set(elId, elMap);
        }
        let propMap = elMap.get(pset.setName);
        if (!propMap) {
            propMap = new Map<string, string>();
            elMap.set(pset.setName, propMap);
        }
        for (const [k, v] of pset.props.entries()) {
            propMap.set(k, v);
        }
    };

    for (const rt of relTypes) {
        const psetIds = typeHasPsets.get(rt.typeId);
        if (!psetIds) continue;
        for (const elId of rt.elementIds) {
            for (const psetId of psetIds) {
                attachPset(elId, psetId);
            }
        }
    }

    for (const rp of relProps) {
        for (const elId of rp.elementIds) {
            attachPset(elId, rp.psetId);
        }
    }

    return result;
}
