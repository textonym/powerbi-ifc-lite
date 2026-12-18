/**
 * High-performance, 60 FPS federated Three.js WebGL 3D BIM viewport for Power BI.
 *
 * Key fluidity optimizations:
 * 1. Merged geometry per model: collapses 10,000+ individual IFC elements into
 *    at most 2 WebGL draw calls per model (1 opaque + 1 transparent/ghost),
 *    reducing 12,000+ draw calls down to ~5-10 draw calls total.
 * 2. Per-element vertex color & dynamic index partitioning: supports instant
 *    selection highlight, Power BI heatmap/category coloring, ghosting, X-Ray,
 *    Classes, Storeys, and Isolate/Hide with zero material reallocations.
 * 3. Smooth cubic-eased camera fly-to animations for Fit / Top / Zoom / Auto-Focus.
 * 4. Render-on-demand loop: zero GPU burn when idle, instant response on orbit/pan/zoom.
 */

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { ParsedMesh } from "./ifcEngine";
import { ElementMetadata, ModelMetadata, uuidToIfcGuid } from "./stepMetadata";

export type ColorMode = "ifc" | "type" | "model" | "pbi" | "qa";
export type QaColorScheme = "status" | "code";

export interface QaColorPalette {
    fail: string;
    warning: string;
    pass: string;
    unchecked: string;
}

const SOM_CODE_COLOR_MAP: Record<number, { hex: string; label: string }> = {
    1: { hex: "#ef4444", label: "#1 Missing Ident Pset" },
    2: { hex: "#f97316", label: "#2 Missing Ident Prop" },
    3: { hex: "#e11d48", label: "#3 Unknown Class" },
    4: { hex: "#dc2626", label: "#4 GUID Issue" },
    5: { hex: "#a855f7", label: "#5 Missing Pset" },
    6: { hex: "#f59e0b", label: "#6 Missing/Empty Prop" },
    7: { hex: "#ec4899", label: "#7 Invalid Value" },
    13: { hex: "#06b6d4", label: "#13 Wrong DataType" }
};

export interface PbiElementBinding {
    key: string;
    category?: string;
    measure?: number;
    isHighlighted?: boolean;
    selectionId?: unknown;
}

export interface PbiLegendInfo {
    mode: "none" | "heatmap" | "category";
    min?: number;
    max?: number;
    categories?: Array<{ name: string; colorHex: string }>;
}

export interface SceneConfig {
    backgroundColor: string;
    showGrid: boolean;
    highlightColor: string;
    ghostOpacity: number; // 0..1
    hideSpacesByDefault: boolean;
}

export interface SelectedElementInfo {
    modelId: string;
    modelName: string;
    expressId: number;
    ifcType: string;
    meta?: ElementMetadata;
    pbi?: PbiElementBinding;
    multiSelect?: boolean;
}

export interface HoverElementInfo {
    clientX: number;
    clientY: number;
    modelId: string;
    modelName: string;
    expressId: number;
    ifcType: string;
    name: string;
    globalId?: string;
    pbi?: PbiElementBinding;
    qaStatus?: "pass" | "fail" | "warning";
}

export interface MeasurementResult {
    count: number;
    distance: number;
    dx: number;
    dy: number;
    dz: number;
    pendingFirstPoint: boolean;
}

export interface ElementSearchMatch {
    modelId: string;
    modelName: string;
    expressId: number;
    ifcType: string;
    name: string;
    globalId?: string;
    storey?: string;
}

export interface CameraBookmarkState {
    pos: [number, number, number];
    target: [number, number, number];
}

export type SectionAxis = "x" | "y" | "z";

interface ElementSlice {
    expressId: number;
    ifcType: string;
    storey: string;
    origColor: [number, number, number, number];
    vertexStart: number;
    vertexCount: number;
    indexStart: number;
    indexCount: number;
    bounds: THREE.Box3;
}

interface LoadedModelEntry {
    id: string;
    name: string;
    modelColorHex: number;
    group: THREE.Group;
    positions: Float32Array;
    normals: Float32Array;
    colors: Float32Array;
    allIndices: Uint32Array;
    slices: ElementSlice[];
    slicesByExpressId: Map<number, ElementSlice[]>;
    opaqueMesh: THREE.Mesh;
    opaqueMat: THREE.MeshStandardMaterial;
    opaqueTriToSlice: Int32Array;
    transparentMesh: THREE.Mesh;
    transparentMat: THREE.MeshStandardMaterial;
    transparentTriToSlice: Int32Array;
    overlayLines: THREE.LineSegments[];
    metadata: ModelMetadata;
    bounds: THREE.Box3;
    visible: boolean;
}

interface CameraAnimation {
    startPos: THREE.Vector3;
    endPos: THREE.Vector3;
    startTarget: THREE.Vector3;
    endTarget: THREE.Vector3;
    startTime: number;
    durationMs: number;
}

const IFC_TYPE_PALETTE: Record<string, number> = {
    IfcWall: 0xdbeafe,
    IfcWallStandardCase: 0xdbeafe,
    IfcSlab: 0x94a3b8,
    IfcRoof: 0x64748b,
    IfcColumn: 0xf59e0b,
    IfcBeam: 0xf97316,
    IfcWindow: 0x38bdf8,
    IfcDoor: 0xa78bfa,
    IfcStair: 0x10b981,
    IfcStairFlight: 0x10b981,
    IfcRailing: 0x2dd4bf,
    IfcCurtainWall: 0x0ea5e9,
    IfcSpace: 0x818cf8,
    IfcFurnishingElement: 0xf472b6,
    IfcFurniture: 0xf472b6,
    IfcFooting: 0x78716c,
    IfcPlate: 0x60a5fa,
    IfcMember: 0x34d399
};

const CATEGORY_PALETTE = [
    0x38bdf8, 0x34d399, 0xfbbf24, 0xf87171, 0xa78bfa,
    0xfb923c, 0x2dd4bf, 0xf472b6, 0x818cf8, 0xa3e635
];

function hashColor(str: string): number {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return CATEGORY_PALETTE[Math.abs(h) % CATEGORY_PALETTE.length];
}

function heatmapColor(t: number, target: THREE.Color): void {
    const clamped = Math.max(0, Math.min(1, t));
    target.setHSL((1 - clamped) * 0.62, 0.85, 0.52);
}

function elemKey(modelId: string, expressId: number): string {
    return `${modelId}:${expressId}`;
}

export class IfcScene {
    private container: HTMLElement;
    private renderer: THREE.WebGLRenderer;
    private scene: THREE.Scene;
    private camera: THREE.PerspectiveCamera;
    private controls: OrbitControls;
    private rootModelGroup: THREE.Group;
    private measureGroup: THREE.Group;
    private bcfPinsGroup: THREE.Group;
    private gridHelper: THREE.GridHelper | null = null;
    private clipPlanes: Record<SectionAxis, THREE.Plane>;
    private sectionAxes: Record<SectionAxis, { enabled: boolean; ratio: number; flip: boolean }> = {
        x: { enabled: false, ratio: 1.0, flip: false },
        y: { enabled: true, ratio: 1.0, flip: false },
        z: { enabled: false, ratio: 1.0, flip: false }
    };
    private animFrameId: number | null = null;
    private disposed = false;

    // Render-on-demand & smooth camera animation state
    private needsRender = true;
    private controlsActive = false;
    private cameraAnim: CameraAnimation | null = null;
    private dampFramesLeft = 0;

    private models = new Map<string, LoadedModelEntry>();
    private classCounts = new Map<string, number>();
    private hiddenClasses = new Set<string>(["IfcOpeningElement", "IfcSpace"]);
    private storeyCounts = new Map<string, number>();
    private hiddenStoreys = new Set<string>();
    private hiddenElementKeys = new Set<string>();
    private isolatedElementKey: string | null = null;
    private focusPbiOnly = false;
    private modelColorSeq = 0;

    private totalBounds = new THREE.Box3();
    private pbiByElemKey = new Map<string, PbiElementBinding>();
    private qaStatusByElemKey = new Map<string, "pass" | "fail" | "warning">();
    private qaCodeByElemKey = new Map<string, number>();
    private qaColorScheme: QaColorScheme = "status";
    private qaPalette: QaColorPalette = {
        fail: "#ef4444",
        warning: "#f59e0b",
        pass: "#22c55e",
        unchecked: "#64748b"
    };
    private hasPbiFilter = false;
    private pbiMeasureRange: [number, number] = [0, 1];

    private selectedKey: string | null = null;
    private colorMode: ColorMode = "ifc";
    private xRayEnabled = false;
    private wireframeEnabled = false;
    private sectionEnabled = false;
    private measureMode = false;
    private measurePendingPoint: THREE.Vector3 | null = null;
    private measureCount = 0;

    private config: SceneConfig = {
        backgroundColor: "#0f172a",
        showGrid: true,
        highlightColor: "#38bdf8",
        ghostOpacity: 0.14,
        hideSpacesByDefault: true
    };

    private raycaster = new THREE.Raycaster();
    private pointerDownPos = { x: 0, y: 0 };
    private lastHoverTime = 0;
    private onSelectCallback: ((info: SelectedElementInfo | null) => void) | null = null;
    private onHoverCallback: ((info: HoverElementInfo | null) => void) | null = null;
    private onContextMenuCallback:
        | ((info: SelectedElementInfo | null, clientX: number, clientY: number) => void)
        | null = null;
    private onMeasureCallback: ((res: MeasurementResult | null) => void) | null = null;

    constructor(container: HTMLElement) {
        this.container = container;
        const w = Math.max(container.clientWidth, 1);
        const h = Math.max(container.clientHeight, 1);

        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color(this.config.backgroundColor);

        this.camera = new THREE.PerspectiveCamera(48, w / h, 0.05, 8000);
        this.camera.position.set(14, 12, 14);

        this.renderer = new THREE.WebGLRenderer({
            antialias: true,
            alpha: false,
            powerPreference: "high-performance"
        });
        // Cap DPR at 1.5 for crisp visuals without 4x HiDPI GPU tax in Power BI iframe
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
        this.renderer.setSize(w, h);
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.08;
        this.renderer.localClippingEnabled = false;

        this.renderer.domElement.style.display = "block";
        this.renderer.domElement.style.width = "100%";
        this.renderer.domElement.style.height = "100%";
        this.renderer.domElement.style.cursor = "grab";
        container.appendChild(this.renderer.domElement);

        this.controls = new OrbitControls(this.camera, this.renderer.domElement);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.12;
        this.controls.rotateSpeed = 0.85;
        this.controls.zoomSpeed = 1.15;
        this.controls.panSpeed = 0.9;
        this.controls.screenSpacePanning = true;
        this.controls.maxDistance = 12000;

        this.controls.addEventListener("start", () => {
            this.controlsActive = true;
            this.cameraAnim = null; // User interaction cancels fly-to immediately
            this.renderer.domElement.style.cursor = "grabbing";
            this.requestRender();
        });
        this.controls.addEventListener("change", () => {
            this.dampFramesLeft = 45;
            this.requestRender();
        });
        this.controls.addEventListener("end", () => {
            this.controlsActive = false;
            this.dampFramesLeft = 45;
            this.renderer.domElement.style.cursor = "grab";
            this.requestRender();
        });

        // Balanced architectural 3-point studio lighting
        const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 0.95);
        this.scene.add(hemi);

        const keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
        keyLight.position.set(40, 65, 35);
        this.scene.add(keyLight);

        const fillLight = new THREE.DirectionalLight(0xcbd5e1, 0.45);
        fillLight.position.set(-35, 25, -40);
        this.scene.add(fillLight);

        this.rootModelGroup = new THREE.Group();
        this.scene.add(this.rootModelGroup);

        this.measureGroup = new THREE.Group();
        this.scene.add(this.measureGroup);

        this.bcfPinsGroup = new THREE.Group();
        this.scene.add(this.bcfPinsGroup);

        this.clipPlanes = {
            x: new THREE.Plane(new THREE.Vector3(-1, 0, 0), 1000),
            y: new THREE.Plane(new THREE.Vector3(0, -1, 0), 1000),
            z: new THREE.Plane(new THREE.Vector3(0, 0, -1), 1000)
        };

        this.renderer.domElement.addEventListener("pointerdown", this.handlePointerDown);
        this.renderer.domElement.addEventListener("pointerup", this.handlePointerUp);
        this.renderer.domElement.addEventListener("pointermove", this.handlePointerMove);
        this.renderer.domElement.addEventListener("pointerleave", this.handlePointerLeave);
        this.renderer.domElement.addEventListener("dblclick", this.handleDoubleClick);
        this.renderer.domElement.addEventListener("contextmenu", this.handleContextMenu);

        this.startLoop();
    }

    public setOnSelect(cb: (info: SelectedElementInfo | null) => void): void {
        this.onSelectCallback = cb;
    }

    public setOnHover(cb: (info: HoverElementInfo | null) => void): void {
        this.onHoverCallback = cb;
    }

    public setOnContextMenu(
        cb: (info: SelectedElementInfo | null, clientX: number, clientY: number) => void
    ): void {
        this.onContextMenuCallback = cb;
    }

    public setOnMeasure(cb: (res: MeasurementResult | null) => void): void {
        this.onMeasureCallback = cb;
    }

    public updateConfig(next: Partial<SceneConfig>): void {
        const prevBg = this.config.backgroundColor;
        const prevGrid = this.config.showGrid;
        const prevSpaces = this.config.hideSpacesByDefault;
        this.config = { ...this.config, ...next };

        if (this.config.backgroundColor !== prevBg) {
            this.scene.background = new THREE.Color(this.config.backgroundColor);
        }
        if (this.gridHelper && this.config.showGrid !== prevGrid) {
            this.gridHelper.visible = this.config.showGrid;
        }
        if (this.config.hideSpacesByDefault !== prevSpaces) {
            if (this.config.hideSpacesByDefault) {
                this.hiddenClasses.add("IfcSpace");
            } else {
                this.hiddenClasses.delete("IfcSpace");
            }
        }
        this.applyVisibilityAndStyles();
    }

    public addModel(
        modelId: string,
        modelName: string,
        meshes: ParsedMesh[],
        metadata: ModelMetadata,
        visible = true,
        alignmentLines?: Float32Array,
        gridLines?: Float32Array
    ): void {
        if (this.models.has(modelId)) {
            this.unloadModel(modelId);
        }

        if (this.config.hideSpacesByDefault && this.models.size === 0) {
            this.hiddenClasses.add("IfcSpace");
        }
        this.hiddenClasses.add("IfcOpeningElement");

        const modelColorHex = CATEGORY_PALETTE[this.modelColorSeq++ % CATEGORY_PALETTE.length];
        const group = new THREE.Group();
        group.visible = visible;

        // 1. Pre-compute total vertex and index counts for single-allocation merged buffers
        let totalVerts = 0;
        let totalIndices = 0;
        for (const m of meshes) {
            totalVerts += m.positions.length / 3;
            totalIndices += m.indices.length;
        }

        const positions = new Float32Array(totalVerts * 3);
        const normals = new Float32Array(totalVerts * 3);
        const colors = new Float32Array(totalVerts * 3);
        const allIndices = new Uint32Array(totalIndices);

        const slices: ElementSlice[] = [];
        const slicesByExpressId = new Map<number, ElementSlice[]>();
        const modelBounds = new THREE.Box3();

        let vCursor = 0;
        let iCursor = 0;
        const tmpColor = new THREE.Color();

        for (const m of meshes) {
            const vCount = m.positions.length / 3;
            const iCount = m.indices.length;
            const ox = m.origin[0] || 0;
            const oy = m.origin[1] || 0;
            const oz = m.origin[2] || 0;

            const sliceBox = new THREE.Box3();
            let minX = Infinity, minY = Infinity, minZ = Infinity;
            let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

            // Copy positions (baking per-mesh origin offset) & compute tight element AABB
            for (let v = 0; v < vCount; v++) {
                const px = m.positions[v * 3] + ox;
                const py = m.positions[v * 3 + 1] + oy;
                const pz = m.positions[v * 3 + 2] + oz;
                const dst = (vCursor + v) * 3;
                positions[dst] = px;
                positions[dst + 1] = py;
                positions[dst + 2] = pz;

                if (px < minX) minX = px;
                if (py < minY) minY = py;
                if (pz < minZ) minZ = pz;
                if (px > maxX) maxX = px;
                if (py > maxY) maxY = py;
                if (pz > maxZ) maxZ = pz;
            }
            if (vCount > 0) {
                sliceBox.min.set(minX, minY, minZ);
                sliceBox.max.set(maxX, maxY, maxZ);
                modelBounds.union(sliceBox);
            }

            // Copy or compute normals
            if (m.normals && m.normals.length === m.positions.length) {
                normals.set(m.normals, vCursor * 3);
            } else {
                // Compute flat/smooth vertex normals for this slice
                const tmpGeom = new THREE.BufferGeometry();
                tmpGeom.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
                tmpGeom.setIndex(new THREE.BufferAttribute(m.indices, 1));
                tmpGeom.computeVertexNormals();
                const compN = tmpGeom.getAttribute("normal").array as Float32Array;
                normals.set(compN, vCursor * 3);
                tmpGeom.dispose();
            }

            // Initial vertex colors (original IFC RGB)
            const [r, g, b, a] = m.color;
            tmpColor.setRGB(r, g, b);
            for (let v = 0; v < vCount; v++) {
                const dst = (vCursor + v) * 3;
                colors[dst] = tmpColor.r;
                colors[dst + 1] = tmpColor.g;
                colors[dst + 2] = tmpColor.b;
            }

            // Copy indices shifted by vCursor
            for (let k = 0; k < iCount; k++) {
                allIndices[iCursor + k] = m.indices[k] + vCursor;
            }

            const meta = metadata.byExpressId.get(m.expressId);
            const ifcType = m.ifcType || meta?.ifcType || "IfcProduct";
            const storey = meta?.storey || "Unassigned";

            const slice: ElementSlice = {
                expressId: m.expressId,
                ifcType,
                storey,
                origColor: [r, g, b, a],
                vertexStart: vCursor,
                vertexCount: vCount,
                indexStart: iCursor,
                indexCount: iCount,
                bounds: sliceBox
            };
            slices.push(slice);

            const list = slicesByExpressId.get(m.expressId);
            if (list) {
                list.push(slice);
            } else {
                slicesByExpressId.set(m.expressId, [slice]);
            }

            vCursor += vCount;
            iCursor += iCount;
        }

        // Shared vertex buffer attributes for both opaque and transparent draw calls
        const posAttr = new THREE.BufferAttribute(positions, 3);
        const normAttr = new THREE.BufferAttribute(normals, 3);
        const colAttr = new THREE.BufferAttribute(colors, 3);

        const opaqueGeom = new THREE.BufferGeometry();
        opaqueGeom.setAttribute("position", posAttr);
        opaqueGeom.setAttribute("normal", normAttr);
        opaqueGeom.setAttribute("color", colAttr);
        opaqueGeom.setIndex(new THREE.BufferAttribute(new Uint32Array(0), 1));

        const opaqueMat = new THREE.MeshStandardMaterial({
            vertexColors: true,
            roughness: 0.68,
            metalness: 0.08,
            side: THREE.DoubleSide,
            clippingPlanes: []
        });
        const opaqueMesh = new THREE.Mesh(opaqueGeom, opaqueMat);
        opaqueMesh.frustumCulled = false;
        opaqueMesh.userData = { modelId, isOpaqueBatch: true };
        group.add(opaqueMesh);

        const transGeom = new THREE.BufferGeometry();
        transGeom.setAttribute("position", posAttr);
        transGeom.setAttribute("normal", normAttr);
        transGeom.setAttribute("color", colAttr);
        transGeom.setIndex(new THREE.BufferAttribute(new Uint32Array(0), 1));

        const transparentMat = new THREE.MeshStandardMaterial({
            vertexColors: true,
            roughness: 0.55,
            metalness: 0.05,
            transparent: true,
            opacity: 0.22,
            depthWrite: false,
            side: THREE.DoubleSide,
            clippingPlanes: []
        });
        const transparentMesh = new THREE.Mesh(transGeom, transparentMat);
        transparentMesh.frustumCulled = false;
        transparentMesh.userData = { modelId, isOpaqueBatch: false };
        group.add(transparentMesh);

        // Add 3D IfcAlignment centerline & IfcGrid axes overlays
        const overlayLines: THREE.LineSegments[] = [];
        if (alignmentLines && alignmentLines.length >= 6) {
            const alignGeom = new THREE.BufferGeometry();
            alignGeom.setAttribute("position", new THREE.BufferAttribute(alignmentLines, 3));
            const alignMat = new THREE.LineBasicMaterial({ color: 0xfbbf24 });
            const lineSegs = new THREE.LineSegments(alignGeom, alignMat);
            group.add(lineSegs);
            overlayLines.push(lineSegs);
            alignGeom.computeBoundingBox();
            if (alignGeom.boundingBox) modelBounds.union(alignGeom.boundingBox);
        }

        if (gridLines && gridLines.length >= 6) {
            const gridGeom = new THREE.BufferGeometry();
            gridGeom.setAttribute("position", new THREE.BufferAttribute(gridLines, 3));
            const gridMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.65 });
            const gridSegs = new THREE.LineSegments(gridGeom, gridMat);
            group.add(gridSegs);
            overlayLines.push(gridSegs);
            gridGeom.computeBoundingBox();
            if (gridGeom.boundingBox) modelBounds.union(gridGeom.boundingBox);
        }

        this.rootModelGroup.add(group);
        this.models.set(modelId, {
            id: modelId,
            name: modelName,
            modelColorHex,
            group,
            positions,
            normals,
            colors,
            allIndices,
            slices,
            slicesByExpressId,
            opaqueMesh,
            opaqueMat,
            opaqueTriToSlice: new Int32Array(0),
            transparentMesh,
            transparentMat,
            transparentTriToSlice: new Int32Array(0),
            overlayLines,
            metadata,
            bounds: modelBounds,
            visible
        });

        this.rebuildClassCounts();
        this.rebuildStoreyCounts();
        this.rebuildBoundsAndGrid();
        if (this.sectionEnabled) {
            this.updateClipPlaneConstant();
        }
        this.applyVisibilityAndStyles();
    }

    public unloadModel(modelId: string): void {
        const entry = this.models.get(modelId);
        if (!entry) return;

        entry.opaqueMesh.geometry.dispose();
        entry.opaqueMat.dispose();
        entry.transparentMesh.geometry.dispose();
        entry.transparentMat.dispose();
        for (const l of entry.overlayLines) {
            l.geometry.dispose();
            (l.material as THREE.Material).dispose();
        }
        this.rootModelGroup.remove(entry.group);
        this.models.delete(modelId);

        if (this.selectedKey?.startsWith(`${modelId}:`)) {
            this.selectedKey = null;
        }
        if (this.isolatedElementKey?.startsWith(`${modelId}:`)) {
            this.isolatedElementKey = null;
        }

        this.rebuildClassCounts();
        this.rebuildStoreyCounts();
        this.rebuildBoundsAndGrid();
        this.applyVisibilityAndStyles();
    }

    public setModelVisible(modelId: string, visible: boolean): void {
        const entry = this.models.get(modelId);
        if (!entry) return;
        entry.visible = visible;
        entry.group.visible = visible;
        this.rebuildBoundsAndGrid();
        this.requestRender();
    }

    public getLoadedModelCount(): number {
        return this.models.size;
    }

    public getModelQaSnapshot(
        modelId: string
    ): { metadata: ModelMetadata; expressIds: number[] } | null {
        const entry = this.models.get(modelId);
        if (!entry) return null;
        return {
            metadata: entry.metadata,
            expressIds: Array.from(entry.slicesByExpressId.keys())
        };
    }

    public setQaStatuses(
        statuses: Map<string, "pass" | "fail" | "warning"> | null,
        primaryCodes?: Map<string, number> | null
    ): void {
        this.qaStatusByElemKey.clear();
        this.qaCodeByElemKey.clear();
        if (statuses) {
            for (const [k, v] of statuses.entries()) {
                this.qaStatusByElemKey.set(k, v);
            }
        }
        if (primaryCodes) {
            for (const [k, v] of primaryCodes.entries()) {
                this.qaCodeByElemKey.set(k, v);
            }
        }
        this.applyVisibilityAndStyles();
    }

    public setQaColorOptions(
        palette?: Partial<QaColorPalette>,
        scheme?: QaColorScheme
    ): void {
        if (palette) {
            this.qaPalette = { ...this.qaPalette, ...palette };
        }
        if (scheme) {
            this.qaColorScheme = scheme;
        }
        this.applyVisibilityAndStyles();
    }

    public selectAndZoomElement(modelId: string, expressId: number): boolean {
        const entry = this.models.get(modelId);
        if (!entry) return false;
        const slices = entry.slicesByExpressId.get(expressId);
        if (!slices || slices.length === 0) return false;

        if (!entry.visible) {
            entry.visible = true;
            entry.group.visible = true;
        }

        const key = elemKey(modelId, expressId);
        this.selectedKey = key;
        this.hiddenElementKeys.delete(key);
        if (this.isolatedElementKey && this.isolatedElementKey !== key) {
            this.isolatedElementKey = null;
        }
        this.applyVisibilityAndStyles();

        const box = this.getSelectedBounds();
        if (box) {
            this.fitToBox(box, "current", 1.6, true);
        }

        const firstSlice = slices[0];
        this.onSelectCallback?.({
            modelId,
            modelName: entry.name,
            expressId,
            ifcType: firstSlice.ifcType,
            meta: entry.metadata.byExpressId.get(expressId),
            pbi: this.pbiByElemKey.get(key)
        });
        return true;
    }

    public applyPowerBiBindings(bindings: PbiElementBinding[]): number {
        this.pbiByElemKey.clear();
        this.hasPbiFilter = bindings.length > 0;

        if (this.models.size === 0 || bindings.length === 0) {
            this.applyVisibilityAndStyles();
            return 0;
        }

        let minVal = Infinity;
        let maxVal = -Infinity;

        for (const b of bindings) {
            if (typeof b.measure === "number" && Number.isFinite(b.measure)) {
                if (b.measure < minVal) minVal = b.measure;
                if (b.measure > maxVal) maxVal = b.measure;
            }

            const rawKey = b.key.trim();
            if (!rawKey) continue;

            const tokens = rawKey.split(/[,;|\s]+/).filter((t) => t.length > 0);
            for (const rawToken of tokens) {
                const key = rawToken.trim();
                const convertedGuid = key.length === 36 || key.length === 32 ? uuidToIfcGuid(key) : null;
                let matched = false;
                for (const entry of this.models.values()) {
                    // 1. Direct 22-char IFC GlobalId or converted 36-char UUID match
                    const byGuid =
                        entry.metadata.byGlobalId.get(key) ??
                        (convertedGuid ? entry.metadata.byGlobalId.get(convertedGuid) : undefined);
                    if (byGuid !== undefined) {
                        this.pbiByElemKey.set(elemKey(entry.id, byGuid), b);
                        matched = true;
                        continue;
                    }

                    // 2. ExpressId match ("123" or "#123")
                    const numMatch = key.match(/^#?(\d+)$/);
                    if (numMatch) {
                        const eid = parseInt(numMatch[1], 10);
                        if (entry.slicesByExpressId.has(eid)) {
                            this.pbiByElemKey.set(elemKey(entry.id, eid), b);
                            matched = true;
                            continue;
                        }
                    }
                }

                if (matched) continue;

                // 3. IFC Type match across all models
                const lowerKey = key.toLowerCase();
                for (const entry of this.models.values()) {
                    for (const slice of entry.slices) {
                        if (slice.ifcType.toLowerCase() === lowerKey) {
                            this.pbiByElemKey.set(elemKey(entry.id, slice.expressId), b);
                        }
                    }
                }
            }
        }

        this.pbiMeasureRange =
            minVal <= maxVal && Number.isFinite(minVal) ? [minVal, maxVal] : [0, 1];

        this.applyVisibilityAndStyles();
        return this.pbiByElemKey.size;
    }

    public getClassList(): Array<{ ifcType: string; count: number; visible: boolean }> {
        return Array.from(this.classCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .map(([ifcType, count]) => ({
                ifcType,
                count,
                visible: !this.hiddenClasses.has(ifcType)
            }));
    }

    public toggleClassVisibility(ifcType: string): boolean {
        if (this.hiddenClasses.has(ifcType)) {
            this.hiddenClasses.delete(ifcType);
        } else {
            this.hiddenClasses.add(ifcType);
        }
        this.applyVisibilityAndStyles();
        return !this.hiddenClasses.has(ifcType);
    }

    public getStoreyList(): Array<{ storey: string; count: number; visible: boolean }> {
        return Array.from(this.storeyCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .map(([storey, count]) => ({
                storey,
                count,
                visible: !this.hiddenStoreys.has(storey)
            }));
    }

    public toggleStoreyVisibility(storey: string): boolean {
        if (this.hiddenStoreys.has(storey)) {
            this.hiddenStoreys.delete(storey);
        } else {
            this.hiddenStoreys.add(storey);
        }
        this.applyVisibilityAndStyles();
        return !this.hiddenStoreys.has(storey);
    }

    public isolateSelected(): void {
        if (!this.selectedKey) return;
        this.isolatedElementKey = this.isolatedElementKey === this.selectedKey ? null : this.selectedKey;
        this.applyVisibilityAndStyles();
    }

    public hideSelected(): void {
        if (!this.selectedKey) return;
        this.hiddenElementKeys.add(this.selectedKey);
        if (this.isolatedElementKey === this.selectedKey) {
            this.isolatedElementKey = null;
        }
        this.selectedKey = null;
        this.applyVisibilityAndStyles();
    }

    public resetElementVisibility(): void {
        this.hiddenElementKeys.clear();
        this.isolatedElementKey = null;
        this.focusPbiOnly = false;
        this.applyVisibilityAndStyles();
    }

    public isFocusActive(): boolean {
        return this.isolatedElementKey !== null || this.focusPbiOnly;
    }

    public getHiddenElementCount(): number {
        return this.hiddenElementKeys.size + (this.isolatedElementKey ? 1 : 0) + (this.focusPbiOnly ? 1 : 0);
    }

    public setColorMode(mode: ColorMode): void {
        this.colorMode = mode;
        this.applyVisibilityAndStyles();
    }

    public setXRay(enabled: boolean): void {
        this.xRayEnabled = enabled;
        this.applyVisibilityAndStyles();
    }

    public setWireframe(enabled: boolean): void {
        this.wireframeEnabled = enabled;
        this.applyVisibilityAndStyles();
    }

    public setSectionCut(
        enabled: boolean,
        axis?: SectionAxis,
        ratio?: number,
        flip?: boolean,
        axisEnabled?: boolean
    ): void {
        this.sectionEnabled = enabled;
        if (axis) {
            const st = this.sectionAxes[axis];
            if (ratio !== undefined) st.ratio = Math.max(0.02, Math.min(1.0, ratio));
            if (flip !== undefined) st.flip = flip;
            if (axisEnabled !== undefined) st.enabled = axisEnabled;
        }
        this.renderer.localClippingEnabled = enabled;
        this.updateClipPlaneConstant();
        this.applyVisibilityAndStyles();
    }

    public resetSectionBox(): void {
        this.sectionAxes = {
            x: { enabled: false, ratio: 1.0, flip: false },
            y: { enabled: true, ratio: 1.0, flip: false },
            z: { enabled: false, ratio: 1.0, flip: false }
        };
        this.updateClipPlaneConstant();
        this.applyVisibilityAndStyles();
    }

    public setMeasureMode(enabled: boolean): void {
        this.measureMode = enabled;
        this.measurePendingPoint = null;
        this.renderer.domElement.style.cursor = enabled ? "crosshair" : "grab";
        if (!enabled) {
            this.onMeasureCallback?.(null);
        }
    }

    public clearMeasurements(): void {
        this.measurePendingPoint = null;
        this.measureCount = 0;
        while (this.measureGroup.children.length > 0) {
            const child = this.measureGroup.children.pop()!;
            const obj = child as THREE.Mesh | THREE.Line;
            obj.geometry?.dispose();
            if (Array.isArray(obj.material)) {
                obj.material.forEach((m) => m.dispose());
            } else {
                obj.material?.dispose();
            }
        }
        this.onMeasureCallback?.(null);
        this.requestRender();
    }

    public searchElements(query: string, limit = 120): ElementSearchMatch[] {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        const matches: ElementSearchMatch[] = [];

        for (const entry of this.models.values()) {
            const seen = new Set<number>();
            for (const slice of entry.slices) {
                if (seen.has(slice.expressId)) continue;
                seen.add(slice.expressId);
                const meta = entry.metadata.byExpressId.get(slice.expressId);
                const name = meta?.name || slice.ifcType;
                const gid = meta?.globalId || "";
                const hay = `${name} ${slice.ifcType} ${gid} #${slice.expressId} ${meta?.tag || ""} ${meta?.objectType || ""} ${slice.storey}`.toLowerCase();
                if (hay.includes(q)) {
                    matches.push({
                        modelId: entry.id,
                        modelName: entry.name,
                        expressId: slice.expressId,
                        ifcType: slice.ifcType,
                        name,
                        globalId: gid || undefined,
                        storey: slice.storey !== "Unassigned" ? slice.storey : undefined
                    });
                    if (matches.length >= limit) return matches;
                }
            }
        }
        return matches;
    }

    public getCameraState(): CameraBookmarkState {
        return {
            pos: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
            target: [this.controls.target.x, this.controls.target.y, this.controls.target.z]
        };
    }

    public setCameraState(state: CameraBookmarkState, animate = true): void {
        const endPos = new THREE.Vector3(state.pos[0], state.pos[1], state.pos[2]);
        const endTarget = new THREE.Vector3(state.target[0], state.target[1], state.target[2]);
        if (animate) {
            this.cameraAnim = {
                startPos: this.camera.position.clone(),
                endPos,
                startTarget: this.controls.target.clone(),
                endTarget,
                startTime: performance.now(),
                durationMs: 380
            };
        } else {
            this.cameraAnim = null;
            this.camera.position.copy(endPos);
            this.controls.target.copy(endTarget);
            this.controls.update();
        }
        this.requestRender();
    }

    public setBcfPins(
        pins: Array<{ id: string; pos: [number, number, number]; active?: boolean }>
    ): void {
        this.clearBcfPins();
        if (pins.length === 0) return;

        const sceneSize = new THREE.Vector3();
        const span = !this.totalBounds.isEmpty()
            ? (this.totalBounds.getSize(sceneSize), Math.max(sceneSize.x, sceneSize.y, sceneSize.z, 10))
            : 25;
        const radius = Math.max(0.18, Math.min(span * 0.012, 1.5));

        for (const pin of pins) {
            const geom = new THREE.SphereGeometry(radius, 14, 14);
            const mat = new THREE.MeshBasicMaterial({
                color: pin.active ? 0xfbbf24 : 0xef4444,
                depthTest: false
            });
            const mesh = new THREE.Mesh(geom, mat);
            mesh.position.set(pin.pos[0], pin.pos[1], pin.pos[2]);
            mesh.renderOrder = 999;
            this.bcfPinsGroup.add(mesh);
        }
        this.requestRender();
    }

    public clearBcfPins(): void {
        while (this.bcfPinsGroup.children.length > 0) {
            const child = this.bcfPinsGroup.children.pop() as THREE.Mesh;
            child.geometry?.dispose();
            (child.material as THREE.Material)?.dispose();
        }
        this.requestRender();
    }

    public fitToModel(preset: "iso" | "top" | "front" = "iso", modelId?: string): void {
        let box = this.totalBounds;
        if (modelId) {
            const entry = this.models.get(modelId);
            if (entry && !entry.bounds.isEmpty()) {
                box = entry.bounds;
            }
        }
        this.fitToBox(box, preset, 1.45, true);
    }

    public fitToMatchedPbi(): boolean {
        const box = this.getMatchedPbiBounds();
        if (!box) return false;
        this.fitToBox(box, "iso", 1.85, true);
        return true;
    }

    /**
     * Smoothly re-centers the orbit pivot on the currently selected 3D element,
     * matched Power BI elements, or full model while preserving current zoom & angle.
     */
    public centerOnTarget(): boolean {
        const box = this.getActiveTargetBox();
        if (!box) return false;

        const newTarget = new THREE.Vector3();
        box.getCenter(newTarget);
        const delta = newTarget.clone().sub(this.controls.target);
        const endPos = this.camera.position.clone().add(delta);

        this.cameraAnim = {
            startPos: this.camera.position.clone(),
            endPos,
            startTarget: this.controls.target.clone(),
            endTarget: newTarget,
            startTime: performance.now(),
            durationMs: 300
        };
        this.requestRender();
        return true;
    }

    /**
     * Smoothly zooms tightly onto the currently selected 3D element, matched Power BI
     * elements, or all visible models, preserving the current viewing direction.
     */
    public zoomToTarget(): boolean {
        const selectedBox = this.getSelectedBounds();
        if (selectedBox) {
            this.fitToBox(selectedBox, "current", 1.55, true);
            return true;
        }
        const pbiBox = this.getMatchedPbiBounds();
        if (pbiBox) {
            this.fitToBox(pbiBox, "current", 1.75, true);
            return true;
        }
        if (!this.totalBounds.isEmpty()) {
            this.fitToBox(this.totalBounds, "iso", 1.45, true);
            return true;
        }
        return false;
    }

    /**
     * Toggles Focus mode: isolates the selected 3D element (or matched PBI elements)
     * and smoothly zooms tightly onto it. Calling again restores full context.
     * Returns true if focus mode is now active, false if exited.
     */
    public toggleFocusOnTarget(): boolean {
        if (this.selectedKey) {
            if (this.isolatedElementKey === this.selectedKey) {
                this.isolatedElementKey = null;
                this.focusPbiOnly = false;
                this.applyVisibilityAndStyles();
                return false;
            }
            this.focusPbiOnly = false;
            this.isolatedElementKey = this.selectedKey;
            this.applyVisibilityAndStyles();
            const box = this.getSelectedBounds();
            if (box) {
                this.fitToBox(box, "current", 1.55, true);
            }
            return true;
        }

        if (this.pbiByElemKey.size > 0) {
            if (this.focusPbiOnly) {
                this.focusPbiOnly = false;
                this.applyVisibilityAndStyles();
                return false;
            }
            this.isolatedElementKey = null;
            this.focusPbiOnly = true;
            this.applyVisibilityAndStyles();
            const box = this.getMatchedPbiBounds();
            if (box) {
                this.fitToBox(box, "current", 1.75, true);
            }
            return true;
        }

        // If already focused on something that was deselected, exit focus
        if (this.isolatedElementKey || this.focusPbiOnly) {
            this.isolatedElementKey = null;
            this.focusPbiOnly = false;
            this.applyVisibilityAndStyles();
            return false;
        }

        this.fitToModel("iso");
        return false;
    }

    public getTotalElementCount(): number {
        let total = 0;
        for (const entry of this.models.values()) {
            total += entry.slicesByExpressId.size;
        }
        return total;
    }

    public getPbiLegendInfo(): PbiLegendInfo {
        if (this.colorMode === "qa" && this.qaStatusByElemKey.size > 0) {
            if (this.qaColorScheme === "code") {
                const presentCodes = new Set<number>(this.qaCodeByElemKey.values());
                const cats: Array<{ name: string; colorHex: string }> = [];
                for (const code of Array.from(presentCodes).sort((a, b) => a - b)) {
                    const entry = SOM_CODE_COLOR_MAP[code] ?? { hex: this.qaPalette.fail, label: `#${code} Error` };
                    cats.push({ name: entry.label, colorHex: entry.hex });
                }
                cats.push({ name: "QA Passed", colorHex: this.qaPalette.pass });
                return { mode: "category", categories: cats };
            }
            return {
                mode: "category",
                categories: [
                    { name: "QA Failed (Error)", colorHex: this.qaPalette.fail },
                    { name: "QA Warning", colorHex: this.qaPalette.warning },
                    { name: "QA Passed", colorHex: this.qaPalette.pass }
                ]
            };
        }
        if (this.colorMode !== "pbi" || this.pbiByElemKey.size === 0) {
            return { mode: "none" };
        }
        let hasMeasure = false;
        const cats = new Map<string, string>();

        for (const b of this.pbiByElemKey.values()) {
            if (typeof b.measure === "number" && Number.isFinite(b.measure)) {
                hasMeasure = true;
            }
            if (b.category && !cats.has(b.category) && cats.size < 10) {
                const hex = hashColor(b.category).toString(16).padStart(6, "0");
                cats.set(b.category, `#${hex}`);
            }
        }

        if (hasMeasure) {
            return {
                mode: "heatmap",
                min: this.pbiMeasureRange[0],
                max: this.pbiMeasureRange[1]
            };
        }
        if (cats.size > 0) {
            return {
                mode: "category",
                categories: Array.from(cats.entries()).map(([name, colorHex]) => ({ name, colorHex }))
            };
        }
        return { mode: "none" };
    }

    public resize(width: number, height: number): void {
        const w = Math.max(width, 1);
        const h = Math.max(height, 1);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(w, h);
        this.requestRender();
    }

    public clearSelection(): void {
        this.selectedKey = null;
        this.applyVisibilityAndStyles();
    }

    public clearAllModels(): void {
        for (const id of Array.from(this.models.keys())) {
            this.unloadModel(id);
        }
        this.pbiByElemKey.clear();
    }

    public dispose(): void {
        this.disposed = true;
        if (this.animFrameId !== null) {
            cancelAnimationFrame(this.animFrameId);
        }
        this.renderer.domElement.removeEventListener("pointerdown", this.handlePointerDown);
        this.renderer.domElement.removeEventListener("pointerup", this.handlePointerUp);
        this.renderer.domElement.removeEventListener("pointermove", this.handlePointerMove);
        this.renderer.domElement.removeEventListener("pointerleave", this.handlePointerLeave);
        this.renderer.domElement.removeEventListener("dblclick", this.handleDoubleClick);
        this.renderer.domElement.removeEventListener("contextmenu", this.handleContextMenu);
        this.clearMeasurements();
        this.clearBcfPins();
        this.clearAllModels();
        if (this.gridHelper) {
            this.scene.remove(this.gridHelper);
            this.gridHelper.dispose();
        }
        this.controls.dispose();
        this.renderer.dispose();
        if (this.renderer.domElement.parentElement === this.container) {
            this.container.removeChild(this.renderer.domElement);
        }
    }

    // ------------------------------------------------------------------
    // Internal Helpers
    // ------------------------------------------------------------------

    private requestRender(): void {
        this.needsRender = true;
    }

    private getSelectedBounds(): THREE.Box3 | null {
        if (!this.selectedKey) return null;
        const sep = this.selectedKey.indexOf(":");
        if (sep <= 0) return null;
        const modelId = this.selectedKey.slice(0, sep);
        const expressId = Number(this.selectedKey.slice(sep + 1));
        const entry = this.models.get(modelId);
        if (!entry || !entry.visible) return null;

        const slices = entry.slicesByExpressId.get(expressId);
        if (!slices || slices.length === 0) return null;

        const box = new THREE.Box3();
        for (const s of slices) {
            if (!s.bounds.isEmpty()) {
                box.union(s.bounds);
            }
        }
        return box.isEmpty() ? null : box;
    }

    private getMatchedPbiBounds(): THREE.Box3 | null {
        if (this.pbiByElemKey.size === 0) return null;
        const box = new THREE.Box3();
        let count = 0;

        for (const entry of this.models.values()) {
            if (!entry.visible) continue;
            for (const slice of entry.slices) {
                if (this.hiddenClasses.has(slice.ifcType) || this.hiddenStoreys.has(slice.storey)) {
                    continue;
                }
                const key = elemKey(entry.id, slice.expressId);
                if (this.pbiByElemKey.has(key) && !slice.bounds.isEmpty()) {
                    box.union(slice.bounds);
                    count++;
                }
            }
        }

        return count > 0 && !box.isEmpty() ? box : null;
    }

    private getActiveTargetBox(): THREE.Box3 | null {
        return (
            this.getSelectedBounds() ??
            this.getMatchedPbiBounds() ??
            (!this.totalBounds.isEmpty() ? this.totalBounds : null)
        );
    }

    private fitToBox(
        box: THREE.Box3,
        preset: "iso" | "top" | "front" | "current" = "iso",
        padding = 1.45,
        animate = true
    ): void {
        if (box.isEmpty()) return;

        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        box.getCenter(center);
        box.getSize(size);

        const maxDim = Math.max(size.x, size.y, size.z, 0.5);
        const fovRad = (this.camera.fov * Math.PI) / 180;
        const dist = (maxDim / (2 * Math.tan(fovRad / 2))) * padding;

        const endPos = new THREE.Vector3();
        if (preset === "current") {
            const viewDir = this.camera.position.clone().sub(this.controls.target);
            if (viewDir.lengthSq() < 1e-6) {
                viewDir.set(0.72, 0.58, 0.72);
            }
            viewDir.normalize();
            endPos.copy(center).addScaledVector(viewDir, dist);
        } else if (preset === "top") {
            endPos.set(center.x, center.y + dist * 1.2, center.z + 0.01);
        } else if (preset === "front") {
            endPos.set(center.x, center.y + maxDim * 0.15, center.z + dist * 1.15);
        } else {
            endPos.set(
                center.x + dist * 0.72,
                center.y + dist * 0.58,
                center.z + dist * 0.72
            );
        }

        const sceneSize = new THREE.Vector3();
        const sceneSpan = !this.totalBounds.isEmpty()
            ? (this.totalBounds.getSize(sceneSize), Math.max(sceneSize.x, sceneSize.y, sceneSize.z, maxDim))
            : maxDim;

        this.camera.near = Math.max(0.02, Math.min(maxDim * 0.002, 0.5));
        this.camera.far = Math.max(2000, sceneSpan * 45);
        this.camera.updateProjectionMatrix();

        if (animate) {
            this.cameraAnim = {
                startPos: this.camera.position.clone(),
                endPos,
                startTarget: this.controls.target.clone(),
                endTarget: center.clone(),
                startTime: performance.now(),
                durationMs: 360
            };
        } else {
            this.cameraAnim = null;
            this.camera.position.copy(endPos);
            this.controls.target.copy(center);
            this.controls.update();
        }
        this.requestRender();
    }

    private rebuildClassCounts(): void {
        this.classCounts.clear();
        for (const entry of this.models.values()) {
            for (const slice of entry.slices) {
                this.classCounts.set(slice.ifcType, (this.classCounts.get(slice.ifcType) ?? 0) + 1);
            }
        }
    }

    private rebuildStoreyCounts(): void {
        this.storeyCounts.clear();
        for (const entry of this.models.values()) {
            for (const slice of entry.slices) {
                this.storeyCounts.set(slice.storey, (this.storeyCounts.get(slice.storey) ?? 0) + 1);
            }
        }
    }

    private rebuildBoundsAndGrid(): void {
        this.totalBounds.makeEmpty();
        for (const entry of this.models.values()) {
            if (entry.visible && !entry.bounds.isEmpty()) {
                this.totalBounds.union(entry.bounds);
            }
        }
        if (this.totalBounds.isEmpty()) {
            for (const entry of this.models.values()) {
                if (!entry.bounds.isEmpty()) {
                    this.totalBounds.union(entry.bounds);
                }
            }
        }

        if (this.gridHelper) {
            this.scene.remove(this.gridHelper);
            this.gridHelper.dispose();
            this.gridHelper = null;
        }
        if (this.totalBounds.isEmpty()) return;

        const size = new THREE.Vector3();
        const center = new THREE.Vector3();
        this.totalBounds.getSize(size);
        this.totalBounds.getCenter(center);

        const span = Math.max(size.x, size.z, 10) * 2.4;
        const grid = new THREE.GridHelper(span, 24, 0x334155, 0x1e293b);
        grid.position.set(center.x, this.totalBounds.min.y - 0.01, center.z);
        grid.visible = this.config.showGrid;
        this.scene.add(grid);
        this.gridHelper = grid;
    }

    private getActiveClipPlanes(): THREE.Plane[] {
        if (!this.sectionEnabled) return [];
        const active: THREE.Plane[] = [];
        if (this.sectionAxes.x.enabled) active.push(this.clipPlanes.x);
        if (this.sectionAxes.y.enabled) active.push(this.clipPlanes.y);
        if (this.sectionAxes.z.enabled) active.push(this.clipPlanes.z);
        return active;
    }

    private updateClipPlaneConstant(): void {
        if (this.totalBounds.isEmpty()) return;
        const axes: SectionAxis[] = ["x", "y", "z"];
        for (const axis of axes) {
            const st = this.sectionAxes[axis];
            const minV = this.totalBounds.min[axis];
            const maxV = this.totalBounds.max[axis];
            const cutPos = minV + (maxV - minV) * st.ratio;
            const plane = this.clipPlanes[axis];
            const dir = st.flip ? 1 : -1;
            plane.normal.set(
                axis === "x" ? dir : 0,
                axis === "y" ? dir : 0,
                axis === "z" ? dir : 0
            );
            plane.constant = st.flip ? -cutPos + 0.05 : cutPos + 0.05;
        }
    }

    /**
     * Re-colors merged vertex buffers and partitions element indices into
     * opaque vs. transparent/ghost batches (2 draw calls per model total!).
     */
    private applyVisibilityAndStyles(): void {
        const highlightCol = new THREE.Color(this.config.highlightColor);
        const tmpCol = new THREE.Color();
        const clipPlanes = this.getActiveClipPlanes();
        const hasMatchedPbi = this.hasPbiFilter && this.pbiByElemKey.size > 0;
        const [minM, maxM] = this.pbiMeasureRange;
        const spanM = maxM > minM ? maxM - minM : 1;

        for (const entry of this.models.values()) {
            entry.opaqueMat.wireframe = this.wireframeEnabled;
            entry.opaqueMat.clippingPlanes = clipPlanes;
            entry.transparentMat.wireframe = this.wireframeEnabled;
            entry.transparentMat.clippingPlanes = clipPlanes;
            entry.transparentMat.opacity = hasMatchedPbi
                ? this.config.ghostOpacity
                : this.xRayEnabled
                ? 0.24
                : 0.35;

            let opaqueIdxCount = 0;
            let transIdxCount = 0;

            // Pass 1: update vertex colors & count opaque vs. transparent indices
            const sliceRoute = new Uint8Array(entry.slices.length); // 0=hidden, 1=opaque, 2=transparent
            for (let sIdx = 0; sIdx < entry.slices.length; sIdx++) {
                const slice = entry.slices[sIdx];
                const key = elemKey(entry.id, slice.expressId);

                const isVisible =
                    !this.hiddenClasses.has(slice.ifcType) &&
                    !this.hiddenStoreys.has(slice.storey) &&
                    !this.hiddenElementKeys.has(key) &&
                    (!this.isolatedElementKey || this.isolatedElementKey === key) &&
                    (!this.focusPbiOnly || !hasMatchedPbi || this.pbiByElemKey.has(key));

                if (!isVisible) {
                    sliceRoute[sIdx] = 0;
                    continue;
                }

                const isSelected = key === this.selectedKey;
                const pbiBinding = this.pbiByElemKey.get(key);
                const isNarrowPbiHighlight =
                    hasMatchedPbi &&
                    Boolean(pbiBinding) &&
                    this.pbiByElemKey.size <= 50 &&
                    this.colorMode !== "pbi";

                if (isSelected || isNarrowPbiHighlight) {
                    tmpCol.copy(highlightCol);
                    sliceRoute[sIdx] = 1;
                    opaqueIdxCount += slice.indexCount;
                } else {
                    if (this.colorMode === "type") {
                        tmpCol.setHex(IFC_TYPE_PALETTE[slice.ifcType] ?? hashColor(slice.ifcType));
                    } else if (this.colorMode === "model") {
                        tmpCol.setHex(entry.modelColorHex);
                    } else if (this.colorMode === "qa") {
                        const qaStatus = this.qaStatusByElemKey.get(key);
                        if (this.qaColorScheme === "code" && (qaStatus === "fail" || qaStatus === "warning")) {
                            const code = this.qaCodeByElemKey.get(key);
                            const hex = (code !== undefined ? SOM_CODE_COLOR_MAP[code]?.hex : undefined) ?? this.qaPalette.fail;
                            tmpCol.set(hex);
                        } else if (qaStatus === "fail") {
                            tmpCol.set(this.qaPalette.fail);
                        } else if (qaStatus === "warning") {
                            tmpCol.set(this.qaPalette.warning);
                        } else if (qaStatus === "pass") {
                            tmpCol.set(this.qaPalette.pass);
                        } else {
                            tmpCol.set(this.qaPalette.unchecked);
                        }
                    } else if (this.colorMode === "pbi" && pbiBinding) {
                        if (typeof pbiBinding.measure === "number" && Number.isFinite(pbiBinding.measure)) {
                            heatmapColor((pbiBinding.measure - minM) / spanM, tmpCol);
                        } else if (pbiBinding.category) {
                            tmpCol.setHex(hashColor(pbiBinding.category));
                        } else {
                            tmpCol.copy(highlightCol);
                        }
                    } else {
                        tmpCol.setRGB(slice.origColor[0], slice.origColor[1], slice.origColor[2]);
                    }

                    const qaUncheckedGhost =
                        this.colorMode === "qa" &&
                        this.qaStatusByElemKey.size > 0 &&
                        !this.qaStatusByElemKey.has(key);

                    const isGhosted =
                        (hasMatchedPbi && !pbiBinding) ||
                        qaUncheckedGhost ||
                        this.xRayEnabled ||
                        slice.origColor[3] < 0.99;

                    if (isGhosted) {
                        sliceRoute[sIdx] = 2;
                        transIdxCount += slice.indexCount;
                    } else {
                        sliceRoute[sIdx] = 1;
                        opaqueIdxCount += slice.indexCount;
                    }
                }

                const r = tmpCol.r;
                const g = tmpCol.g;
                const b = tmpCol.b;
                const vEnd = slice.vertexStart + slice.vertexCount;
                for (let v = slice.vertexStart; v < vEnd; v++) {
                    const o = v * 3;
                    entry.colors[o] = r;
                    entry.colors[o + 1] = g;
                    entry.colors[o + 2] = b;
                }
            }

            // Pass 2: pack opaque & transparent index buffers + O(1) triangle->slice maps
            const opaqueIdx = new Uint32Array(opaqueIdxCount);
            const transIdx = new Uint32Array(transIdxCount);
            const opaqueTriMap = new Int32Array(Math.floor(opaqueIdxCount / 3));
            const transTriMap = new Int32Array(Math.floor(transIdxCount / 3));

            let opPos = 0;
            let trPos = 0;
            for (let sIdx = 0; sIdx < entry.slices.length; sIdx++) {
                const route = sliceRoute[sIdx];
                if (route === 0) continue;
                const slice = entry.slices[sIdx];
                const srcEnd = slice.indexStart + slice.indexCount;
                const triCount = Math.floor(slice.indexCount / 3);

                if (route === 1) {
                    const triStart = Math.floor(opPos / 3);
                    opaqueIdx.set(entry.allIndices.subarray(slice.indexStart, srcEnd), opPos);
                    opaqueTriMap.fill(sIdx, triStart, triStart + triCount);
                    opPos += slice.indexCount;
                } else {
                    const triStart = Math.floor(trPos / 3);
                    transIdx.set(entry.allIndices.subarray(slice.indexStart, srcEnd), trPos);
                    transTriMap.fill(sIdx, triStart, triStart + triCount);
                    trPos += slice.indexCount;
                }
            }

            entry.opaqueTriToSlice = opaqueTriMap;
            entry.transparentTriToSlice = transTriMap;

            const colAttr = entry.opaqueMesh.geometry.getAttribute("color") as THREE.BufferAttribute;
            colAttr.needsUpdate = true;

            entry.opaqueMesh.geometry.setIndex(new THREE.BufferAttribute(opaqueIdx, 1));
            entry.opaqueMesh.visible = opaqueIdxCount > 0;

            entry.transparentMesh.geometry.setIndex(new THREE.BufferAttribute(transIdx, 1));
            entry.transparentMesh.visible = transIdxCount > 0;
        }

        this.requestRender();
    }

    private raycastAtClientPoint(clientX: number, clientY: number): {
        modelId: string;
        entry: LoadedModelEntry;
        slice: ElementSlice;
        key: string;
        point: THREE.Vector3;
    } | null {
        const rect = this.renderer.domElement.getBoundingClientRect();
        const ndc = new THREE.Vector2(
            ((clientX - rect.left) / rect.width) * 2 - 1,
            -((clientY - rect.top) / rect.height) * 2 + 1
        );

        this.raycaster.setFromCamera(ndc, this.camera);
        const pickTargets: THREE.Mesh[] = [];
        for (const entry of this.models.values()) {
            if (!entry.visible) continue;
            if (entry.opaqueMesh.visible) pickTargets.push(entry.opaqueMesh);
            if (entry.transparentMesh.visible) pickTargets.push(entry.transparentMesh);
        }

        const activePlanes = this.getActiveClipPlanes();
        const hits = this.raycaster.intersectObjects(pickTargets, false);
        const validHit = hits.find(
            (h) =>
                h.faceIndex !== undefined &&
                activePlanes.every((p) => p.distanceToPoint(h.point) >= 0)
        );
        if (!validHit || validHit.faceIndex === undefined) return null;

        const hitMesh = validHit.object as THREE.Mesh;
        const modelId = hitMesh.userData.modelId as string;
        const isOpaque = Boolean(hitMesh.userData.isOpaqueBatch);
        const entry = this.models.get(modelId);
        if (!entry) return null;

        const triMap = isOpaque ? entry.opaqueTriToSlice : entry.transparentTriToSlice;
        const sIdx = triMap[validHit.faceIndex];
        const slice = entry.slices[sIdx];
        if (!slice) return null;

        return {
            modelId,
            entry,
            slice,
            key: elemKey(modelId, slice.expressId),
            point: validHit.point
        };
    }

    private addMeasureMarker(point: THREE.Vector3, colorHex: number): void {
        const sceneSize = new THREE.Vector3();
        const span = !this.totalBounds.isEmpty()
            ? (this.totalBounds.getSize(sceneSize), Math.max(sceneSize.x, sceneSize.y, sceneSize.z, 5))
            : 15;
        const r = Math.max(0.06, Math.min(span * 0.005, 0.45));
        const geom = new THREE.SphereGeometry(r, 12, 12);
        const mat = new THREE.MeshBasicMaterial({ color: colorHex, depthTest: false });
        const dot = new THREE.Mesh(geom, mat);
        dot.position.copy(point);
        dot.renderOrder = 999;
        this.measureGroup.add(dot);
    }

    private handleMeasureClick(point: THREE.Vector3): void {
        if (!this.measurePendingPoint) {
            this.measurePendingPoint = point.clone();
            this.addMeasureMarker(point, 0x38bdf8);
            this.onMeasureCallback?.({
                count: this.measureCount,
                distance: 0,
                dx: 0,
                dy: 0,
                dz: 0,
                pendingFirstPoint: true
            });
            this.requestRender();
            return;
        }

        const p1 = this.measurePendingPoint;
        const p2 = point.clone();
        this.measurePendingPoint = null;
        this.measureCount++;

        this.addMeasureMarker(p2, 0xfbbf24);
        const lineGeom = new THREE.BufferGeometry().setFromPoints([p1, p2]);
        const lineMat = new THREE.LineBasicMaterial({ color: 0xfbbf24, depthTest: false });
        const line = new THREE.Line(lineGeom, lineMat);
        line.renderOrder = 998;
        this.measureGroup.add(line);

        this.onMeasureCallback?.({
            count: this.measureCount,
            distance: p1.distanceTo(p2),
            dx: Math.abs(p2.x - p1.x),
            dy: Math.abs(p2.y - p1.y),
            dz: Math.abs(p2.z - p1.z),
            pendingFirstPoint: false
        });
        this.requestRender();
    }

    private handlePointerDown = (ev: PointerEvent): void => {
        if (ev.button !== 0) return;
        this.pointerDownPos = { x: ev.clientX, y: ev.clientY };
    };

    private handlePointerUp = (ev: PointerEvent): void => {
        if (ev.button !== 0) return;
        const dx = ev.clientX - this.pointerDownPos.x;
        const dy = ev.clientY - this.pointerDownPos.y;
        if (Math.hypot(dx, dy) > 5) return;

        const hit = this.raycastAtClientPoint(ev.clientX, ev.clientY);
        if (this.measureMode) {
            if (hit) {
                this.handleMeasureClick(hit.point);
            }
            return;
        }

        if (!hit) {
            this.selectedKey = null;
            this.applyVisibilityAndStyles();
            this.onSelectCallback?.(null);
            return;
        }

        this.selectedKey = hit.key;
        this.applyVisibilityAndStyles();

        this.onSelectCallback?.({
            modelId: hit.modelId,
            modelName: hit.entry.name,
            expressId: hit.slice.expressId,
            ifcType: hit.slice.ifcType,
            meta: hit.entry.metadata.byExpressId.get(hit.slice.expressId),
            pbi: this.pbiByElemKey.get(hit.key),
            multiSelect: ev.ctrlKey || ev.metaKey
        });
    };

    private handlePointerMove = (ev: PointerEvent): void => {
        if (this.controlsActive || !this.onHoverCallback || this.models.size === 0) return;
        const now = performance.now();
        if (now - this.lastHoverTime < 65) return;
        this.lastHoverTime = now;

        const hit = this.raycastAtClientPoint(ev.clientX, ev.clientY);
        if (!hit) {
            this.onHoverCallback(null);
            return;
        }
        const meta = hit.entry.metadata.byExpressId.get(hit.slice.expressId);
        this.onHoverCallback({
            clientX: ev.clientX,
            clientY: ev.clientY,
            modelId: hit.modelId,
            modelName: hit.entry.name,
            expressId: hit.slice.expressId,
            ifcType: hit.slice.ifcType,
            name: meta?.name || hit.slice.ifcType,
            globalId: meta?.globalId,
            pbi: this.pbiByElemKey.get(hit.key),
            qaStatus: this.qaStatusByElemKey.get(hit.key)
        });
    };

    private handlePointerLeave = (): void => {
        this.onHoverCallback?.(null);
    };

    private handleContextMenu = (ev: MouseEvent): void => {
        ev.preventDefault();
        if (!this.onContextMenuCallback) return;
        const hit = this.raycastAtClientPoint(ev.clientX, ev.clientY);
        if (!hit) {
            this.onContextMenuCallback(null, ev.clientX, ev.clientY);
            return;
        }
        this.selectedKey = hit.key;
        this.applyVisibilityAndStyles();
        const info: SelectedElementInfo = {
            modelId: hit.modelId,
            modelName: hit.entry.name,
            expressId: hit.slice.expressId,
            ifcType: hit.slice.ifcType,
            meta: hit.entry.metadata.byExpressId.get(hit.slice.expressId),
            pbi: this.pbiByElemKey.get(hit.key)
        };
        this.onContextMenuCallback(info, ev.clientX, ev.clientY);
    };

    private handleDoubleClick = (ev: MouseEvent): void => {
        const hit = this.raycastAtClientPoint(ev.clientX, ev.clientY);
        if (!hit) {
            this.fitToModel("iso");
            return;
        }

        this.selectedKey = hit.key;
        this.applyVisibilityAndStyles();
        this.onSelectCallback?.({
            modelId: hit.modelId,
            modelName: hit.entry.name,
            expressId: hit.slice.expressId,
            ifcType: hit.slice.ifcType,
            meta: hit.entry.metadata.byExpressId.get(hit.slice.expressId),
            pbi: this.pbiByElemKey.get(hit.key),
            multiSelect: ev.ctrlKey || ev.metaKey
        });

        const box = this.getSelectedBounds();
        if (box) {
            this.fitToBox(box, "current", 1.55, true);
        }
    };

    private startLoop(): void {
        const tick = (now: number) => {
            if (this.disposed) return;
            this.animFrameId = requestAnimationFrame(tick);

            // Smooth cubic ease-out camera fly-to animation
            if (this.cameraAnim) {
                const elapsed = now - this.cameraAnim.startTime;
                const rawT = Math.min(1, elapsed / this.cameraAnim.durationMs);
                const ease = 1 - Math.pow(1 - rawT, 3);

                this.camera.position.lerpVectors(this.cameraAnim.startPos, this.cameraAnim.endPos, ease);
                this.controls.target.lerpVectors(this.cameraAnim.startTarget, this.cameraAnim.endTarget, ease);
                this.controls.update();
                this.needsRender = true;

                if (rawT >= 1) {
                    this.cameraAnim = null;
                }
            } else if (this.controlsActive || this.dampFramesLeft > 0) {
                this.controls.update();
                this.needsRender = true;
                if (!this.controlsActive && this.dampFramesLeft > 0) {
                    this.dampFramesLeft--;
                }
            }

            if (this.needsRender) {
                this.renderer.render(this.scene, this.camera);
                this.needsRender = false;
            }
        };
        this.animFrameId = requestAnimationFrame(tick);
    }
}
