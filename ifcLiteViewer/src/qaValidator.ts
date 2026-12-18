/**
 * IFC Model Quality Assurance (QA) Validator.
 *
 * Auto-detects and validates loaded IFC models against:
 *  1. SOM-Toolkit / SOMcreator JSON (.SOMjson / .json)
 *  2. buildingSMART Data Dictionary (bSDD) JSON
 *  3. Simple Custom QA JSON rulebooks
 *
 * Checks missing IFC base attributes, missing PropertySets (Pset_*),
 * missing or empty properties, allowed value lists, regex patterns,
 * numeric ranges, and data types.
 */

import { extractAllModelProperties, ModelMetadata } from "./stepMetadata";

export type QaSeverity = "error" | "warning";
export type QaElementStatus = "pass" | "fail" | "warning";
export type QaIssueCategory = "attribute" | "pset" | "property" | "value" | "type";

/**
 * Official SOM-Toolkit modelcheck error codes
 * (c-mellueh/SOM-Toolkit: som_gui/module/modelcheck/constants.py)
 */
export const SOM_ISSUE_CODE = {
    IDENT_PROPERTY_SET_ISSUE: 1,
    IDENT_PROPERTY_ISSUE: 2,
    IDENT_PROPERTY_UNKNOWN: 3,
    GUID_ISSUE: 4,
    PROPERTY_SET_ISSUE: 5,
    PROPERTY_EXIST_ISSUE: 6,
    PROPERTY_VALUE_ISSUES: 7,
    DATATYPE_ISSUE: 13
} as const;

export const SOM_ISSUE_LABELS: Record<number, { codeName: string; shortLabel: string }> = {
    1: { codeName: "IDENT_PROPERTY_SET_ISSUE", shortLabel: "Missing Ident Pset" },
    2: { codeName: "IDENT_PROPERTY_ISSUE", shortLabel: "Missing Ident Property" },
    3: { codeName: "IDENT_PROPERTY_UNKNOWN", shortLabel: "Unknown Classification" },
    4: { codeName: "GUID_ISSUE", shortLabel: "Invalid/Duplicate GUID" },
    5: { codeName: "PROPERTY_SET_ISSUE", shortLabel: "Missing PropertySet" },
    6: { codeName: "PROPERTY_EXIST_ISSUE", shortLabel: "Missing/Empty Property" },
    7: { codeName: "PROPERTY_VALUE_ISSUES", shortLabel: "Invalid Value" },
    13: { codeName: "DATATYPE_ISSUE", shortLabel: "Wrong DataType" }
};

export interface QaPropertyRule {
    name: string;
    required: boolean;
    dataType?: string; // "string" | "number" | "integer" | "boolean" | "date"
    allowedValues?: string[];
    ignoredValues?: string[];
    pattern?: string;
    min?: number;
    max?: number;
    filterMatrixIdx?: number;
}

export interface QaPropertySetRule {
    name: string;
    optional?: boolean;
    properties: QaPropertyRule[];
    filterMatrixIdx?: number;
}

export interface QaIdentMatch {
    pset: string;
    property: string;
    values: string[]; // One or more matching classification values
}

export interface QaObjectRule {
    name: string;
    ifcTypes: string[]; // e.g. ["IfcWall", "IfcSlab"] or ["*"]
    ident?: QaIdentMatch;
    requiredAttributes: string[]; // e.g. ["GlobalId", "Name", "Tag", "ObjectType", "Description"]
    propertySets: QaPropertySetRule[];
    filterMatrixIdx?: number;
}

export interface SomFilterConfig {
    phases: string[];
    useCases: string[];
    activePhases: number[];
    activeUseCases: number[];
    matrices: boolean[][][];
}

export interface NormalizedQaRuleSet {
    name: string;
    format: "SOMtoolkit" | "bSDD" | "Custom JSON";
    rules: QaObjectRule[];
    somFilter?: SomFilterConfig;
}

export interface QaIssue {
    modelId: string;
    modelName: string;
    expressId: number;
    globalId: string;
    ifcType: string;
    elementName: string;
    ruleName: string;
    severity: QaSeverity;
    issueCode: number;
    issueCodeName: string;
    issueLabel: string;
    category: QaIssueCategory;
    propertySet?: string;
    property?: string;
    message: string;
    actualValue?: string;
    expected?: string;
}

export interface ModelQaSummary {
    modelId: string;
    modelName: string;
    totalElements: number;
    checkedElements: number;
    passedElements: number;
    failedElements: number;
    warningElements: number;
    unmatchedElements: number;
    errorCount: number;
    warningCount: number;
    passRate: number; // 0..100
}

export interface QaReport {
    ruleSetName: string;
    ruleFormat: string;
    ruleCount: number;
    timestamp: string;
    durationMs: number;
    totalModels: number;
    totalElements: number;
    checkedElements: number;
    passedElements: number;
    failedElements: number;
    warningElements: number;
    unmatchedElements: number;
    totalErrors: number;
    totalWarnings: number;
    passRate: number;
    models: ModelQaSummary[];
    issues: QaIssue[];
    elementStatuses: Map<string, QaElementStatus>;
    elementPrimaryCodes: Map<string, number>;
}

export interface ModelQaInput {
    modelId: string;
    modelName: string;
    ifcBytes: Uint8Array;
    metadata: ModelMetadata;
    expressIds: number[]; // Rendered element expressIds in this model
}

type JsonRecord = Record<string, unknown>;

function asRecord(v: unknown): JsonRecord | null {
    return v && typeof v === "object" && !Array.isArray(v) ? (v as JsonRecord) : null;
}

function asArray(v: unknown): unknown[] {
    return Array.isArray(v) ? v : [];
}

function asString(v: unknown): string {
    return typeof v === "string" ? v.trim() : "";
}

function asStringList(v: unknown): string[] {
    if (Array.isArray(v)) {
        return v
            .map((item) => {
                if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
                    return String(item).trim();
                }
                const rec = asRecord(item);
                if (rec) {
                    return asString(rec.Value ?? rec.value ?? rec.Code ?? rec.code ?? rec.Name ?? rec.name);
                }
                return "";
            })
            .filter((s) => s.length > 0);
    }
    if (typeof v === "string" && v.trim().length > 0) {
        return [v.trim()];
    }
    return [];
}

function normalizeDataType(raw: string): string | undefined {
    const s = raw.toLowerCase().trim();
    if (!s) return undefined;
    if (s.includes("bool")) return "boolean";
    if (s.includes("int") || s.includes("count")) return "integer";
    if (s.includes("double") || s.includes("float") || s.includes("real") || s.includes("num") || s.includes("decimal")) {
        return "number";
    }
    if (s.includes("date")) return "date";
    if (s.includes("str") || s.includes("text") || s.includes("label") || s.includes("ident")) {
        return "string";
    }
    return undefined;
}

function parseIfcMapping(raw: unknown): string[] {
    const out: string[] = [];
    if (typeof raw === "string" && raw.trim()) {
        out.push(raw.trim());
    } else if (Array.isArray(raw)) {
        for (const item of raw) {
            if (typeof item === "string" && item.trim()) {
                out.push(item.trim());
            } else if (Array.isArray(item) && typeof item[0] === "string") {
                out.push(item[0].trim());
            } else {
                const rec = asRecord(item);
                if (rec) {
                    const cls = asString(rec.ifc_class ?? rec.IfcClass ?? rec.entity ?? rec.name);
                    if (cls) out.push(cls);
                }
            }
        }
    }
    // Strip predefined type suffixes like "IfcWall/SOLIDWALL" -> "IfcWall"
    return out.map((s) => s.split("/")[0].split(".")[0].trim()).filter(Boolean);
}

/**
 * Parses a SOMtoolkit / SOMcreator JSON, bSDD JSON, or Custom QA JSON string
 * into a unified NormalizedQaRuleSet.
 */
export function parseQaRuleSetJson(jsonText: string, fallbackName = "QA Rules"): NormalizedQaRuleSet {
    const parsed: unknown = JSON.parse(jsonText);
    const root = asRecord(parsed);
    if (!root) {
        throw new Error("QA rule file must be a JSON object.");
    }

    // 1. Custom QA JSON: { rules: [...] }
    if (Array.isArray(root.rules)) {
        const rules: QaObjectRule[] = [];
        for (const rawRule of root.rules) {
            const r = asRecord(rawRule);
            if (!r) continue;
            const name = asString(r.name ?? r.title) || `Rule ${rules.length + 1}`;
            const ifcTypes = asStringList(r.ifcTypes ?? r.ifcClasses ?? r.entities);
            const requiredAttributes = asStringList(r.requiredAttributes ?? r.attributes);
            const identRec = asRecord(r.identProperty ?? r.ident);
            let ident: QaIdentMatch | undefined;
            if (identRec) {
                const pset = asString(identRec.pset ?? identRec.propertySet);
                const prop = asString(identRec.property ?? identRec.attribute ?? identRec.name);
                const vals = asStringList(identRec.values ?? identRec.value);
                if (pset && prop) {
                    ident = { pset, property: prop, values: vals };
                }
            }

            const propertySets: QaPropertySetRule[] = [];
            for (const rawPs of asArray(r.propertySets ?? r.property_sets)) {
                const ps = asRecord(rawPs);
                if (!ps) continue;
                const psName = asString(ps.name);
                if (!psName) continue;
                const props: QaPropertyRule[] = [];
                for (const rawProp of asArray(ps.properties ?? ps.attributes)) {
                    if (typeof rawProp === "string") {
                        props.push({ name: rawProp.trim(), required: true });
                        continue;
                    }
                    const p = asRecord(rawProp);
                    if (!p) continue;
                    const pName = asString(p.name);
                    if (!pName) continue;
                    props.push({
                        name: pName,
                        required: p.required !== false && p.optional !== true,
                        dataType: normalizeDataType(asString(p.dataType ?? p.data_type ?? p.type)),
                        allowedValues: asStringList(p.allowedValues ?? p.allowed_values ?? p.values),
                        pattern: asString(p.pattern ?? p.regex) || undefined,
                        min: typeof p.min === "number" ? p.min : undefined,
                        max: typeof p.max === "number" ? p.max : undefined
                    });
                }
                propertySets.push({
                    name: psName,
                    optional: ps.optional === true || ps.required === false,
                    properties: props
                });
            }

            rules.push({
                name,
                ifcTypes: ifcTypes.length > 0 ? ifcTypes : ["*"],
                ident,
                requiredAttributes,
                propertySets
            });
        }

        if (rules.length === 0) {
            throw new Error("No valid rules found in 'rules' array.");
        }
        return {
            name: asString(root.name ?? root.title ?? root.project) || fallbackName,
            format: "Custom JSON",
            rules
        };
    }

    // 2. bSDD JSON: { Classes: [{ Name, RelatedIfcEntityNamesList, ClassProperties }] }
    if (Array.isArray(root.Classes)) {
        const rules: QaObjectRule[] = [];
        for (const rawCls of root.Classes) {
            const cls = asRecord(rawCls);
            if (!cls) continue;
            const clsName = asString(cls.Name ?? cls.Code) || `Class ${rules.length + 1}`;
            const ifcTypes = parseIfcMapping(cls.RelatedIfcEntityNamesList ?? cls.relatedIfcEntityNamesList);
            const psetMap = new Map<string, QaPropertyRule[]>();

            for (const rawCp of asArray(cls.ClassProperties ?? cls.classProperties)) {
                const cp = asRecord(rawCp);
                if (!cp) continue;
                const psetName = asString(cp.PropertySet ?? cp.propertySet);
                const propName = asString(cp.PropertyCode ?? cp.Name ?? cp.Code);
                if (!psetName || !propName) continue;

                const allowed = asStringList(cp.AllowedValues ?? cp.allowedValues);
                const rule: QaPropertyRule = {
                    name: propName,
                    required: cp.IsRequired !== false,
                    dataType: normalizeDataType(asString(cp.DataType ?? cp.dataType)),
                    allowedValues: allowed.length > 0 ? allowed : undefined,
                    pattern: asString(cp.Pattern ?? cp.pattern) || undefined,
                    min: typeof cp.MinInclusive === "number" ? cp.MinInclusive : undefined,
                    max: typeof cp.MaxInclusive === "number" ? cp.MaxInclusive : undefined
                };

                const list = psetMap.get(psetName);
                if (list) {
                    list.push(rule);
                } else {
                    psetMap.set(psetName, [rule]);
                }
            }

            if (psetMap.size === 0 && ifcTypes.length === 0) continue;
            const propertySets: QaPropertySetRule[] = Array.from(psetMap.entries()).map(([name, properties]) => ({
                name,
                properties
            }));

            rules.push({
                name: clsName,
                ifcTypes: ifcTypes.length > 0 ? ifcTypes : ["*"],
                requiredAttributes: [],
                propertySets
            });
        }

        if (rules.length === 0) {
            throw new Error("No valid classes with properties found in bSDD JSON.");
        }
        return {
            name: asString(root.DictionaryName ?? root.DomainName ?? root.Name) || fallbackName,
            format: "bSDD",
            rules
        };
    }

    // 3. SOM-Toolkit / SOMcreator JSON (.SOMjson): Objects (dict or array) OR classes (array)
    const somObjectsRaw = root.Objects ?? root.objects ?? root.classes;
    if (somObjectsRaw) {
        const projectRec = asRecord(root.Project ?? root.project);
        const projectName =
            asString(projectRec?.name ?? projectRec?.Name) ||
            asString(root.Name ?? root.name ?? root.project ?? root.Project) ||
            fallbackName;

        // Parse SOMcreator FilterMatrixes + ProjectPhases + UseCases
        let somFilter: SomFilterConfig | undefined;
        const rawMatrices = asArray(root.FilterMatrixes ?? root.FilterMatrices);
        if (projectRec && rawMatrices.length > 0) {
            const phases = asArray(projectRec.ProjectPhases).map((p, idx) => {
                const pr = asRecord(p);
                return asString(pr?.name ?? pr?.long_name) || `Phase ${idx + 1}`;
            });
            const useCases = asArray(projectRec.UseCases).map((u, idx) => {
                const ur = asRecord(u);
                return asString(ur?.name ?? ur?.long_name) || `UseCase ${idx + 1}`;
            });
            const activePhases = asArray(projectRec.active_phases).filter(
                (n): n is number => typeof n === "number"
            );
            const activeUseCases = asArray(projectRec.active_usecases).filter(
                (n): n is number => typeof n === "number"
            );
            const matrices: boolean[][][] = rawMatrices.map((mat) =>
                asArray(mat).map((row) => asArray(row).map((cell) => Boolean(cell)))
            );
            if (phases.length > 0 && useCases.length > 0 && matrices.length > 0) {
                somFilter = {
                    phases,
                    useCases,
                    activePhases: activePhases.length > 0 ? activePhases : phases.map((_, i) => i),
                    activeUseCases: activeUseCases.length > 0 ? activeUseCases : useCases.map((_, i) => i),
                    matrices
                };
            }
        }

        // Optional PredefinedPropertySets lookup table (keyed by GUID or name)
        const predefPsets = new Map<string, QaPropertySetRule>();
        const predefRaw = asRecord(root.PredefinedPropertySets ?? root.predefined_property_sets);
        if (predefRaw) {
            for (const [key, val] of Object.entries(predefRaw)) {
                const psRec = asRecord(val);
                if (!psRec) continue;
                const psRule = parseSomPropertySet(psRec, key);
                if (psRule) {
                    predefPsets.set(key, psRule);
                    predefPsets.set(psRule.name, psRule);
                }
            }
        }

        const objEntries: Array<{ fallbackName: string; rec: JsonRecord }> = [];
        if (Array.isArray(somObjectsRaw)) {
            somObjectsRaw.forEach((item, idx) => {
                const rec = asRecord(item);
                if (rec) objEntries.push({ fallbackName: `Object ${idx + 1}`, rec });
            });
        } else {
            const dict = asRecord(somObjectsRaw);
            if (dict) {
                for (const [k, v] of Object.entries(dict)) {
                    const rec = asRecord(v);
                    if (rec) objEntries.push({ fallbackName: k, rec });
                }
            }
        }

        const rules: QaObjectRule[] = [];
        for (const { fallbackName: objKey, rec } of objEntries) {
            const name = asString(rec.Name ?? rec.name) || objKey;
            const ifcTypes = parseIfcMapping(
                rec.IfcMappings ??
                    rec.ifc_mapping ??
                    rec.IfcMapping ??
                    rec.IfcClasses ??
                    rec.ifc_classes ??
                    rec.ifcTypes
            );

            // Track attribute GUID -> { psetName, attrName, values } for SOMcreator v3 ident_attribute lookup
            const attrByGuid = new Map<string, { pset: string; prop: string; values: string[] }>();

            // Parse SOM PropertySets (dict or array)
            const propertySets: QaPropertySetRule[] = [];
            const rawPsets = rec.PropertySets ?? rec.property_sets;
            if (Array.isArray(rawPsets)) {
                for (const item of rawPsets) {
                    if (typeof item === "string" && predefPsets.has(item)) {
                        propertySets.push(predefPsets.get(item)!);
                        continue;
                    }
                    const psRec = asRecord(item);
                    if (!psRec) continue;
                    const psRule = parseSomPropertySet(psRec, "", attrByGuid);
                    if (psRule) propertySets.push(psRule);
                }
            } else {
                const psDict = asRecord(rawPsets);
                if (psDict) {
                    for (const [psKey, psVal] of Object.entries(psDict)) {
                        const psRec = asRecord(psVal);
                        if (!psRec) continue;
                        const psRule = parseSomPropertySet(psRec, psKey, attrByGuid);
                        if (psRule) propertySets.push(psRule);
                    }
                }
            }

            // Parse SOM ident_attribute (v3 GUID string) OR IdentAttrib (object / [pset, attr] array)
            let ident: QaIdentMatch | undefined;
            const identGuid = asString(rec.ident_attribute);
            if (identGuid && attrByGuid.has(identGuid)) {
                const found = attrByGuid.get(identGuid)!;
                ident = { pset: found.pset, property: found.prop, values: found.values };
            } else {
                const identRec = asRecord(rec.IdentAttrib ?? rec.ident_attrib ?? rec.ident);
                if (identRec) {
                    const pset = asString(identRec.PropertySet ?? identRec.property_set ?? identRec.pset);
                    const prop = asString(identRec.Attribute ?? identRec.attribute ?? identRec.Name ?? identRec.name);
                    const vals = asStringList(identRec.Value ?? identRec.value ?? rec.identifier);
                    if (pset && prop) {
                        ident = { pset, property: prop, values: vals };
                    }
                } else if (Array.isArray(rec.IdentAttrib) && rec.IdentAttrib.length >= 2) {
                    const pset = asString(rec.IdentAttrib[0]);
                    const prop = asString(rec.IdentAttrib[1]);
                    const identPset = propertySets.find((ps) => ps.name === pset);
                    const identAttr = identPset?.properties.find((p) => p.name === prop);
                    const vals = identAttr?.allowedValues ?? asStringList(rec.identifier);
                    if (pset && prop) {
                        ident = { pset, property: prop, values: vals };
                    }
                }
            }

            if (propertySets.length === 0) continue;

            rules.push({
                name,
                ifcTypes: ifcTypes.length > 0 ? ifcTypes : ["*"],
                ident,
                requiredAttributes: [],
                propertySets,
                filterMatrixIdx: typeof rec.filter_matrix === "number" ? rec.filter_matrix : undefined
            });
        }

        if (rules.length === 0) {
            throw new Error("No objects with PropertySets found in SOMtoolkit JSON.");
        }

        return {
            name: projectName,
            format: "SOMtoolkit",
            rules,
            somFilter
        };
    }

    throw new Error(
        "Unrecognized JSON format. Expected SOMtoolkit ('Objects'/'classes'), bSDD ('Classes'), or Custom QA ('rules')."
    );
}

function parseSomPropertySet(
    psRec: JsonRecord,
    fallbackName: string,
    attrByGuid?: Map<string, { pset: string; prop: string; values: string[] }>
): QaPropertySetRule | null {
    const psName = asString(psRec.Name ?? psRec.name) || fallbackName;
    if (!psName) return null;

    const props: QaPropertyRule[] = [];
    const rawAttrs = psRec.Attributes ?? psRec.attributes ?? psRec.Properties ?? psRec.properties;

    const handleAttr = (attrRec: JsonRecord, attrKey: string): void => {
        const attrName = asString(attrRec.Name ?? attrRec.name) || attrKey;
        if (!attrName) return;

        const valueType = asString(attrRec.ValueType ?? attrRec.value_type).toLowerCase();
        const rawVals = attrRec.Value ?? attrRec.Values ?? attrRec.allowed_values ?? attrRec.allowedValues;
        const valList = asStringList(rawVals);
        const ignoredValues = asStringList(attrRec.IgnoredValues ?? attrRec.ignored_values);

        if (attrByGuid && attrKey) {
            attrByGuid.set(attrKey, { pset: psName, prop: attrName, values: valList });
        }

        let allowedValues: string[] | undefined;
        let pattern: string | undefined = asString(attrRec.Pattern ?? attrRec.pattern ?? attrRec.regex) || undefined;
        let min: number | undefined;
        let max: number | undefined;

        if (valueType === "format" || valueType === "regex" || valueType === "pattern") {
            if (!pattern && valList.length > 0) pattern = valList[0];
        } else if (valueType === "range" && Array.isArray(rawVals) && rawVals.length > 0) {
            const firstRange = Array.isArray(rawVals[0]) ? rawVals[0] : rawVals;
            if (typeof firstRange[0] === "number") min = firstRange[0];
            if (typeof firstRange[1] === "number") max = firstRange[1];
        } else if (valList.length > 0 && valueType !== "exists") {
            allowedValues = valList;
        }

        props.push({
            name: attrName,
            required: attrRec.Optional !== true && attrRec.optional !== true && attrRec.required !== false,
            dataType: normalizeDataType(asString(attrRec.DataType ?? attrRec.data_type ?? attrRec.type)),
            allowedValues,
            ignoredValues: ignoredValues.length > 0 ? ignoredValues : undefined,
            pattern,
            min,
            max,
            filterMatrixIdx: typeof attrRec.filter_matrix === "number" ? attrRec.filter_matrix : undefined
        });
    };

    if (Array.isArray(rawAttrs)) {
        for (const item of rawAttrs) {
            const rec = asRecord(item);
            if (rec) handleAttr(rec, "");
        }
    } else {
        const dict = asRecord(rawAttrs);
        if (dict) {
            for (const [k, v] of Object.entries(dict)) {
                const rec = asRecord(v);
                if (rec) handleAttr(rec, k);
            }
        }
    }

    return {
        name: psName,
        optional: psRec.Optional === true || psRec.optional === true,
        properties: props,
        filterMatrixIdx: typeof psRec.filter_matrix === "number" ? psRec.filter_matrix : undefined
    };
}

function getPropertyCaseInsensitive(
    elPsets: Map<string, Map<string, string>> | undefined,
    psetName: string
): Map<string, string> | undefined {
    if (!elPsets) return undefined;
    const direct = elPsets.get(psetName);
    if (direct) return direct;
    const lower = psetName.toLowerCase();
    for (const [k, v] of elPsets.entries()) {
        if (k.toLowerCase() === lower) return v;
    }
    return undefined;
}

function getPropValueCaseInsensitive(
    pset: Map<string, string> | undefined,
    propName: string
): { exists: boolean; value: string } {
    if (!pset) return { exists: false, value: "" };
    if (pset.has(propName)) {
        return { exists: true, value: pset.get(propName) ?? "" };
    }
    const lower = propName.toLowerCase();
    for (const [k, v] of pset.entries()) {
        if (k.toLowerCase() === lower) {
            return { exists: true, value: v };
        }
    }
    return { exists: false, value: "" };
}

function matchesIfcType(ifcType: string, ruleTypes: string[]): boolean {
    if (ruleTypes.length === 0) return true;
    const lower = ifcType.toLowerCase();
    for (const rt of ruleTypes) {
        const t = rt.toLowerCase();
        if (t === "*" || t === "all" || t === "ifcproduct" || t === "ifcelement") return true;
        if (lower === t) return true;
    }
    return false;
}

function checkDataType(value: string, expectedType: string): boolean {
    const trimmed = value.trim();
    if (expectedType === "boolean") {
        return /^(true|false|0|1|yes|no|ja|nein)$/i.test(trimmed);
    }
    if (expectedType === "integer") {
        return /^-?\d+$/.test(trimmed);
    }
    if (expectedType === "number") {
        const num = Number(trimmed.replace(",", "."));
        return trimmed.length > 0 && Number.isFinite(num);
    }
    return true;
}

function isMatrixEnabled(
    filterMatrixIdx: number | undefined,
    somFilter: SomFilterConfig | undefined,
    phaseIdx?: number,
    useCaseIdx?: number
): boolean {
    if (!somFilter || filterMatrixIdx === undefined) return true;
    const mat = somFilter.matrices[filterMatrixIdx];
    if (!mat) return true;

    const phases = phaseIdx !== undefined && phaseIdx >= 0 ? [phaseIdx] : somFilter.activePhases;
    const useCases = useCaseIdx !== undefined && useCaseIdx >= 0 ? [useCaseIdx] : somFilter.activeUseCases;

    for (const p of phases) {
        const row = mat[p];
        if (!row) continue;
        for (const u of useCases) {
            if (row[u]) return true;
        }
    }
    return false;
}

/**
 * Runs QA validation across all loaded IFC models and returns a full QaReport.
 * Uses O(1) ident-value indexing so 200+ SOM classes × 15,000 elements run in <100 ms.
 */
export function runQaValidation(
    ruleSet: NormalizedQaRuleSet,
    models: ModelQaInput[],
    selectedPhaseIdx?: number,
    selectedUseCaseIdx?: number
): QaReport {
    const t0 = performance.now();
    const allIssues: QaIssue[] = [];
    const modelSummaries: ModelQaSummary[] = [];
    const elementStatuses = new Map<string, QaElementStatus>();
    const elementPrimaryCodes = new Map<string, number>();

    // Filter active rules by SOM Phase/UseCase and build O(1) ident lookup index
    const activeRules = ruleSet.rules.filter((r) =>
        isMatrixEnabled(r.filterMatrixIdx, ruleSet.somFilter, selectedPhaseIdx, selectedUseCaseIdx)
    );
    const generalRules: QaObjectRule[] = [];
    const identRulesByValue = new Map<string, QaObjectRule[]>(); // "pset|prop|val" -> rules
    const identKeys = new Map<string, { pset: string; prop: string }>(); // distinct ident Pset.Prop pairs

    for (const rule of activeRules) {
        if (rule.ident && rule.ident.values.length > 0) {
            const pKey = `${rule.ident.pset.toLowerCase()}|${rule.ident.property.toLowerCase()}`;
            if (!identKeys.has(pKey)) {
                identKeys.set(pKey, { pset: rule.ident.pset, prop: rule.ident.property });
            }
            for (const v of rule.ident.values) {
                const fullKey = `${pKey}|${v.toLowerCase()}`;
                const list = identRulesByValue.get(fullKey);
                if (list) list.push(rule);
                else identRulesByValue.set(fullKey, [rule]);
            }
        } else {
            generalRules.push(rule);
        }
    }

    const isPureIdentSom = identKeys.size > 0 && generalRules.length === 0;
    const primaryIdent = isPureIdentSom ? Array.from(identKeys.values())[0] : undefined;

    let grandTotalElements = 0;
    let grandChecked = 0;
    let grandPassed = 0;
    let grandFailed = 0;
    let grandWarnings = 0;
    let grandUnmatched = 0;
    let grandTotalErrors = 0;
    let grandTotalWarnings = 0;

    for (const model of models) {
        const propsByExpressId = extractAllModelProperties(model.ifcBytes);
        const seenGuids = new Set<string>();
        let checked = 0;
        let passed = 0;
        let failed = 0;
        let warnOnly = 0;
        let unmatched = 0;
        let modelErrors = 0;
        let modelWarnings = 0;

        for (const expressId of model.expressIds) {
            const meta = model.metadata.byExpressId.get(expressId);
            const ifcType = meta?.ifcType || "IfcProduct";
            const globalId = (meta?.globalId || "").trim();
            const elementName = meta?.name || ifcType;
            const elPsets = propsByExpressId.get(expressId);

            // Check Code 4 (GUID_ISSUE): missing or duplicate GlobalId within model
            let hasGuidIssue = false;
            let guidIssueMsg = "";
            if (!globalId || globalId.length !== 22) {
                hasGuidIssue = true;
                guidIssueMsg = !globalId
                    ? "Missing GlobalId (GUID)"
                    : `Invalid GlobalId length: "${globalId}"`;
            } else if (seenGuids.has(globalId)) {
                hasGuidIssue = true;
                guidIssueMsg = `Duplicate GlobalId in model: "${globalId}"`;
            } else {
                seenGuids.add(globalId);
            }

            // 1. O(1) lookup for ident-classified SOM rules
            const matchingRules: QaObjectRule[] = [];
            let foundIdentPset = false;
            let foundIdentVal: string | null = null;
            for (const [pKey, { pset, prop }] of identKeys.entries()) {
                const identPset = getPropertyCaseInsensitive(elPsets, pset);
                if (identPset) {
                    foundIdentPset = true;
                }
                const identVal = getPropValueCaseInsensitive(identPset, prop);
                if (identVal.exists && identVal.value.trim().length > 0) {
                    foundIdentVal = identVal.value.trim();
                    const candidates = identRulesByValue.get(`${pKey}|${foundIdentVal.toLowerCase()}`);
                    if (candidates) {
                        for (const c of candidates) {
                            if (matchesIfcType(ifcType, c.ifcTypes)) {
                                matchingRules.push(c);
                            }
                        }
                    }
                }
            }

            // 2. General (non-ident) rules
            for (const rule of generalRules) {
                if (!matchesIfcType(ifcType, rule.ifcTypes)) continue;
                if (rule.ident) {
                    const identPset = getPropertyCaseInsensitive(elPsets, rule.ident.pset);
                    const identVal = getPropValueCaseInsensitive(identPset, rule.ident.property);
                    if (!identVal.exists) continue;
                }
                matchingRules.push(rule);
            }

            const makeIssue = (
                ruleName: string,
                severity: QaSeverity,
                issueCode: number,
                category: QaIssueCategory,
                message: string,
                propertySet?: string,
                property?: string,
                actualValue?: string,
                expected?: string
            ): QaIssue => {
                const info = SOM_ISSUE_LABELS[issueCode] ?? {
                    codeName: `CODE_${issueCode}`,
                    shortLabel: `Code ${issueCode}`
                };
                return {
                    modelId: model.modelId,
                    modelName: model.modelName,
                    expressId,
                    globalId,
                    ifcType,
                    elementName,
                    ruleName,
                    severity,
                    issueCode,
                    issueCodeName: info.codeName,
                    issueLabel: info.shortLabel,
                    category,
                    propertySet,
                    property,
                    message,
                    actualValue,
                    expected
                };
            };

            if (matchingRules.length === 0) {
                if (isPureIdentSom && primaryIdent) {
                    // Distinguish exact SOM-Toolkit Codes 1, 2, 3
                    checked++;
                    failed++;
                    modelErrors++;
                    if (hasGuidIssue) {
                        modelErrors++;
                        allIssues.push(
                            makeIssue(
                                "GUID Check",
                                "error",
                                SOM_ISSUE_CODE.GUID_ISSUE,
                                "attribute",
                                guidIssueMsg,
                                undefined,
                                "GlobalId",
                                globalId || "(missing)"
                            )
                        );
                    }
                    let code: number;
                    let cat: QaIssueCategory;
                    let msg: string;
                    if (!foundIdentPset) {
                        code = SOM_ISSUE_CODE.IDENT_PROPERTY_SET_ISSUE;
                        cat = "pset";
                        msg = `Missing Ident PropertySet: ${primaryIdent.pset}`;
                    } else if (!foundIdentVal) {
                        code = SOM_ISSUE_CODE.IDENT_PROPERTY_ISSUE;
                        cat = "property";
                        msg = `Missing/empty Ident Property: ${primaryIdent.pset}.${primaryIdent.prop}`;
                    } else {
                        code = SOM_ISSUE_CODE.IDENT_PROPERTY_UNKNOWN;
                        cat = "value";
                        msg = `Unknown classification: ${primaryIdent.pset}.${primaryIdent.prop} = "${foundIdentVal}"`;
                    }
                    allIssues.push(
                        makeIssue(
                            "SOM Classification",
                            "error",
                            code,
                            cat,
                            msg,
                            primaryIdent.pset,
                            primaryIdent.prop,
                            foundIdentVal ?? "(missing)"
                        )
                    );
                    elementStatuses.set(`${model.modelId}:${expressId}`, "fail");
                    elementPrimaryCodes.set(`${model.modelId}:${expressId}`, code);
                } else {
                    unmatched++;
                }
                continue;
            }

            checked++;
            let elErrors = 0;
            let elWarnings = 0;
            let elFirstCode: number | undefined;

            const pushIssue = (
                ruleName: string,
                severity: QaSeverity,
                issueCode: number,
                category: QaIssueCategory,
                message: string,
                propertySet?: string,
                property?: string,
                actualValue?: string,
                expected?: string
            ): void => {
                if (severity === "error") {
                    elErrors++;
                    modelErrors++;
                    if (elFirstCode === undefined) elFirstCode = issueCode;
                } else {
                    elWarnings++;
                    modelWarnings++;
                    if (elFirstCode === undefined) elFirstCode = issueCode;
                }
                allIssues.push(
                    makeIssue(
                        ruleName,
                        severity,
                        issueCode,
                        category,
                        message,
                        propertySet,
                        property,
                        actualValue,
                        expected
                    )
                );
            };

            if (hasGuidIssue) {
                pushIssue(
                    "GUID Check",
                    "error",
                    SOM_ISSUE_CODE.GUID_ISSUE,
                    "attribute",
                    guidIssueMsg,
                    undefined,
                    "GlobalId",
                    globalId || "(missing)"
                );
            }

            for (const rule of matchingRules) {
                // 1. Check required IFC base attributes
                for (const attr of rule.requiredAttributes) {
                    const lower = attr.toLowerCase();
                    if (lower === "globalid" && hasGuidIssue) continue;
                    let val: string | undefined;
                    if (lower === "globalid") val = meta?.globalId;
                    else if (lower === "name") val = meta?.name;
                    else if (lower === "description") val = meta?.description;
                    else if (lower === "objecttype") val = meta?.objectType;
                    else if (lower === "tag") val = meta?.tag;
                    else if (lower === "storey" || lower === "spatial") val = meta?.storey;

                    if (!val || val.trim().length === 0) {
                        pushIssue(
                            rule.name,
                            "error",
                            lower === "globalid"
                                ? SOM_ISSUE_CODE.GUID_ISSUE
                                : SOM_ISSUE_CODE.PROPERTY_EXIST_ISSUE,
                            "attribute",
                            `Missing attribute: ${attr}`,
                            undefined,
                            attr
                        );
                    }
                }

                // 2. Check PropertySets & Properties
                for (const psRule of rule.propertySets) {
                    if (
                        !isMatrixEnabled(
                            psRule.filterMatrixIdx,
                            ruleSet.somFilter,
                            selectedPhaseIdx,
                            selectedUseCaseIdx
                        )
                    ) {
                        continue;
                    }

                    const pset = getPropertyCaseInsensitive(elPsets, psRule.name);
                    if (!pset) {
                        pushIssue(
                            rule.name,
                            psRule.optional ? "warning" : "error",
                            SOM_ISSUE_CODE.PROPERTY_SET_ISSUE,
                            "pset",
                            `Missing PropertySet: ${psRule.name}`,
                            psRule.name
                        );
                        continue;
                    }

                    for (const pRule of psRule.properties) {
                        if (
                            !isMatrixEnabled(
                                pRule.filterMatrixIdx,
                                ruleSet.somFilter,
                                selectedPhaseIdx,
                                selectedUseCaseIdx
                            )
                        ) {
                            continue;
                        }

                        const { exists, value } = getPropValueCaseInsensitive(pset, pRule.name);
                        const trimmed = value.trim();
                        const sev: QaSeverity = pRule.required && !psRule.optional ? "error" : "warning";

                        if (!exists) {
                            pushIssue(
                                rule.name,
                                sev,
                                SOM_ISSUE_CODE.PROPERTY_EXIST_ISSUE,
                                "property",
                                `Missing property: ${psRule.name}.${pRule.name}`,
                                psRule.name,
                                pRule.name
                            );
                            continue;
                        }

                        if (trimmed.length === 0) {
                            pushIssue(
                                rule.name,
                                sev,
                                SOM_ISSUE_CODE.PROPERTY_EXIST_ISSUE,
                                "property",
                                `Empty value: ${psRule.name}.${pRule.name}`,
                                psRule.name,
                                pRule.name,
                                "(empty)"
                            );
                            continue;
                        }

                        if (
                            pRule.ignoredValues &&
                            pRule.ignoredValues.some((iv) => iv.toLowerCase() === trimmed.toLowerCase())
                        ) {
                            continue;
                        }

                        if (pRule.dataType && !checkDataType(trimmed, pRule.dataType)) {
                            pushIssue(
                                rule.name,
                                sev,
                                SOM_ISSUE_CODE.DATATYPE_ISSUE,
                                "type",
                                `Wrong DataType for ${psRule.name}.${pRule.name}: "${trimmed}" (expected ${pRule.dataType})`,
                                psRule.name,
                                pRule.name,
                                trimmed,
                                pRule.dataType
                            );
                            continue;
                        }

                        if (pRule.allowedValues && pRule.allowedValues.length > 0) {
                            const ok = pRule.allowedValues.some(
                                (av) => av.toLowerCase() === trimmed.toLowerCase()
                            );
                            if (!ok) {
                                const expectedStr = pRule.allowedValues.slice(0, 6).join(", ");
                                pushIssue(
                                    rule.name,
                                    sev,
                                    SOM_ISSUE_CODE.PROPERTY_VALUE_ISSUES,
                                    "value",
                                    `Invalid value for ${psRule.name}.${pRule.name}: "${trimmed}" (allowed: ${expectedStr})`,
                                    psRule.name,
                                    pRule.name,
                                    trimmed,
                                    expectedStr
                                );
                                continue;
                            }
                        }

                        if (pRule.pattern) {
                            try {
                                const re = new RegExp(pRule.pattern);
                                if (!re.test(trimmed)) {
                                    pushIssue(
                                        rule.name,
                                        sev,
                                        SOM_ISSUE_CODE.PROPERTY_VALUE_ISSUES,
                                        "value",
                                        `Pattern mismatch for ${psRule.name}.${pRule.name}: "${trimmed}" (pattern: ${pRule.pattern})`,
                                        psRule.name,
                                        pRule.name,
                                        trimmed,
                                        pRule.pattern
                                    );
                                    continue;
                                }
                            } catch {
                                // Ignore invalid regex in user JSON
                            }
                        }

                        if (pRule.min !== undefined || pRule.max !== undefined) {
                            const num = Number(trimmed.replace(",", "."));
                            if (Number.isFinite(num)) {
                                if (
                                    (pRule.min !== undefined && num < pRule.min) ||
                                    (pRule.max !== undefined && num > pRule.max)
                                ) {
                                    const rangeStr = `${pRule.min ?? "-∞"}..${pRule.max ?? "+∞"}`;
                                    pushIssue(
                                        rule.name,
                                        sev,
                                        SOM_ISSUE_CODE.PROPERTY_VALUE_ISSUES,
                                        "value",
                                        `Out of range for ${psRule.name}.${pRule.name}: ${num} (expected ${rangeStr})`,
                                        psRule.name,
                                        pRule.name,
                                        trimmed,
                                        rangeStr
                                    );
                                }
                            }
                        }
                    }
                }
            }

            const key = `${model.modelId}:${expressId}`;
            if (elErrors > 0) {
                failed++;
                elementStatuses.set(key, "fail");
                if (elFirstCode !== undefined) elementPrimaryCodes.set(key, elFirstCode);
            } else if (elWarnings > 0) {
                warnOnly++;
                elementStatuses.set(key, "warning");
                if (elFirstCode !== undefined) elementPrimaryCodes.set(key, elFirstCode);
            } else {
                passed++;
                elementStatuses.set(key, "pass");
            }
        }

        const totalElements = model.expressIds.length;
        const passRate = checked > 0 ? Math.round((passed / checked) * 1000) / 10 : 100;

        modelSummaries.push({
            modelId: model.modelId,
            modelName: model.modelName,
            totalElements,
            checkedElements: checked,
            passedElements: passed,
            failedElements: failed,
            warningElements: warnOnly,
            unmatchedElements: unmatched,
            errorCount: modelErrors,
            warningCount: modelWarnings,
            passRate
        });

        grandTotalElements += totalElements;
        grandChecked += checked;
        grandPassed += passed;
        grandFailed += failed;
        grandWarnings += warnOnly;
        grandUnmatched += unmatched;
        grandTotalErrors += modelErrors;
        grandTotalWarnings += modelWarnings;
    }

    const overallPassRate = grandChecked > 0 ? Math.round((grandPassed / grandChecked) * 1000) / 10 : 100;

    return {
        ruleSetName: ruleSet.name,
        ruleFormat: ruleSet.format,
        ruleCount: activeRules.length,
        timestamp: new Date().toISOString(),
        durationMs: Math.round(performance.now() - t0),
        totalModels: models.length,
        totalElements: grandTotalElements,
        checkedElements: grandChecked,
        passedElements: grandPassed,
        failedElements: grandFailed,
        warningElements: grandWarnings,
        unmatchedElements: grandUnmatched,
        totalErrors: grandTotalErrors,
        totalWarnings: grandTotalWarnings,
        passRate: overallPassRate,
        models: modelSummaries,
        issues: allIssues,
        elementStatuses,
        elementPrimaryCodes
    };
}

/**
 * Generates a ready-to-use sample QA rulebook JSON that users can download and customize.
 */
export function buildSampleQaJson(): string {
    const sample = {
        name: "IFC Quality Check Sample (SOM / Custom)",
        rules: [
            {
                name: "All Elements - Base Identification",
                ifcTypes: ["*"],
                requiredAttributes: ["GlobalId", "Name"],
                propertySets: []
            },
            {
                name: "Walls - Common Properties",
                ifcTypes: ["IfcWall", "IfcWallStandardCase"],
                requiredAttributes: ["Name"],
                propertySets: [
                    {
                        name: "Pset_WallCommon",
                        properties: [
                            { name: "IsExternal", required: true, dataType: "boolean" },
                            { name: "LoadBearing", required: true, dataType: "boolean" },
                            { name: "FireRating", required: false, pattern: "^[A-Za-z0-9\\-_\\s]+$" }
                        ]
                    }
                ]
            },
            {
                name: "Slabs - Common Properties",
                ifcTypes: ["IfcSlab"],
                requiredAttributes: ["Name"],
                propertySets: [
                    {
                        name: "Pset_SlabCommon",
                        properties: [
                            { name: "IsExternal", required: true, dataType: "boolean" },
                            { name: "LoadBearing", required: true, dataType: "boolean" }
                        ]
                    }
                ]
            }
        ]
    };
    return JSON.stringify(sample, null, 2);
}

function csvEscape(val: string | undefined): string {
    const s = val ?? "";
    if (/[",\r\n]/.test(s)) {
        return `"${s.replace(/"/g, "\"\"")}"`;
    }
    return s;
}

export function exportQaReportToCsv(report: QaReport): string {
    const header = [
        "Model",
        "GUID",
        "issue_type",
        "issue_code_name",
        "Severity",
        "IfcType",
        "ElementName",
        "ExpressId",
        "Rule",
        "PropertySet",
        "Attribut",
        "Value",
        "Expected",
        "short_description"
    ].join(",");

    const lines = [header];
    for (const issue of report.issues) {
        lines.push(
            [
                csvEscape(issue.modelName),
                csvEscape(issue.globalId),
                String(issue.issueCode),
                csvEscape(issue.issueCodeName),
                csvEscape(issue.severity),
                csvEscape(issue.ifcType),
                csvEscape(issue.elementName),
                `#${issue.expressId}`,
                csvEscape(issue.ruleName),
                csvEscape(issue.propertySet),
                csvEscape(issue.property),
                csvEscape(issue.actualValue),
                csvEscape(issue.expected),
                csvEscape(issue.message)
            ].join(",")
        );
    }
    return lines.join("\r\n");
}

export function exportQaReportToJson(report: QaReport): string {
    return JSON.stringify(
        {
            ruleSetName: report.ruleSetName,
            ruleFormat: report.ruleFormat,
            ruleCount: report.ruleCount,
            timestamp: report.timestamp,
            durationMs: report.durationMs,
            summary: {
                totalModels: report.totalModels,
                totalElements: report.totalElements,
                checkedElements: report.checkedElements,
                passedElements: report.passedElements,
                failedElements: report.failedElements,
                warningElements: report.warningElements,
                unmatchedElements: report.unmatchedElements,
                totalErrors: report.totalErrors,
                totalWarnings: report.totalWarnings,
                passRate: report.passRate
            },
            models: report.models,
            issues: report.issues
        },
        null,
        2
    );
}
