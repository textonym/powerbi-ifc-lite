/**
 * Multi-model federated Three.js WebGL 3D BIM viewport for Power BI.
 * Supports adding/unloading/hiding multiple IFC models, OrbitControls,
 * raycasting selection, Power BI data color/ghost overlays, Y-axis section cut,
 * X-Ray, Wireframe, IFC class filtering, and per-model or global camera fitting.
 */

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { ParsedMesh } from "./ifcEngine";
import { ElementMetadata, ModelMetadata } from "./stepMetadata";

export type ColorMode = "ifc" | "type" | "pbi";

export interface PbiElementBinding {
    key: string;
    category?: string;
    measure?: number;
    isHighlighted?: boolean;
    selectionId?: unknown;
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
}

interface LoadedModelEntry {
    id: string;
    name: string;
    group: THREE.Group;
    meshes: THREE.Mesh[];
    meshesByExpressId: Map<number, THREE.Mesh[]>;
    metadata: ModelMetadata;
    bounds: THREE.Box3;
    visible: boolean;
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

function heatmapColor(t: number): THREE.Color {
    const clamped = Math.max(0, Math.min(1, t));
    const c = new THREE.Color();
    c.setHSL((1 - clamped) * 0.62, 0.85, 0.52);
    return c;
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
    private gridHelper: THREE.GridHelper | null = null;
    private clipPlane: THREE.Plane;
    private animFrameId: number | null = null;
    private disposed = false;

    private models = new Map<string, LoadedModelEntry>();
    private originalColors = new Map<THREE.Mesh, [number, number, number, number]>();
    private classCounts = new Map<string, number>();
    private hiddenClasses = new Set<string>(["IfcOpeningElement", "IfcSpace"]);

    private totalBounds = new THREE.Box3();
    private pbiByElemKey = new Map<string, PbiElementBinding>();
    private hasPbiFilter = false;
    private pbiMeasureRange: [number, number] = [0, 1];

    private selectedKey: string | null = null;
    private colorMode: ColorMode = "ifc";
    private xRayEnabled = false;
    private wireframeEnabled = false;
    private sectionEnabled = false;
    private sectionRatio = 1.0;

    private config: SceneConfig = {
        backgroundColor: "#0f172a",
        showGrid: true,
        highlightColor: "#38bdf8",
        ghostOpacity: 0.14,
        hideSpacesByDefault: true
    };

    private raycaster = new THREE.Raycaster();
    private pointerDownPos = { x: 0, y: 0 };
    private onSelectCallback: ((info: SelectedElementInfo | null) => void) | null = null;

    constructor(container: HTMLElement) {
        this.container = container;
        const w = Math.max(container.clientWidth, 1);
        const h = Math.max(container.clientHeight, 1);

        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color(this.config.backgroundColor);

        this.camera = new THREE.PerspectiveCamera(50, w / h, 0.05, 5000);
        this.camera.position.set(14, 12, 14);

        this.renderer = new THREE.WebGLRenderer({
            antialias: true,
            alpha: false,
            powerPreference: "high-performance"
        });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.setSize(w, h);
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.05;
        this.renderer.localClippingEnabled = false;

        this.renderer.domElement.style.display = "block";
        this.renderer.domElement.style.width = "100%";
        this.renderer.domElement.style.height = "100%";
        container.appendChild(this.renderer.domElement);

        this.controls = new OrbitControls(this.camera, this.renderer.domElement);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.08;
        this.controls.screenSpacePanning = true;
        this.controls.maxDistance = 8000;

        // Architectural 3-point studio lighting
        const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 0.9);
        this.scene.add(hemi);

        const keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
        keyLight.position.set(30, 50, 25);
        this.scene.add(keyLight);

        const fillLight = new THREE.DirectionalLight(0xcbd5e1, 0.45);
        fillLight.position.set(-25, 20, -30);
        this.scene.add(fillLight);

        this.rootModelGroup = new THREE.Group();
        this.scene.add(this.rootModelGroup);

        this.clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1000);

        this.renderer.domElement.addEventListener("pointerdown", this.handlePointerDown);
        this.renderer.domElement.addEventListener("pointerup", this.handlePointerUp);

        this.startLoop();
    }

    public setOnSelect(cb: (info: SelectedElementInfo | null) => void): void {
        this.onSelectCallback = cb;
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
            this.applyVisibilityAndStyles();
        } else {
            this.applyVisibilityAndStyles();
        }
    }

    public addModel(
        modelId: string,
        modelName: string,
        meshes: ParsedMesh[],
        metadata: ModelMetadata,
        visible = true
    ): void {
        // If reloading an existing modelId, clean up its previous GPU resources first
        if (this.models.has(modelId)) {
            this.unloadModel(modelId);
        }

        if (this.config.hideSpacesByDefault && this.models.size === 0) {
            this.hiddenClasses.add("IfcSpace");
        }
        this.hiddenClasses.add("IfcOpeningElement");

        const group = new THREE.Group();
        group.visible = visible;
        const entryMeshes: THREE.Mesh[] = [];
        const meshesByExpressId = new Map<number, THREE.Mesh[]>();

        for (const m of meshes) {
            const geom = new THREE.BufferGeometry();
            geom.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
            if (m.normals && m.normals.length === m.positions.length) {
                geom.setAttribute("normal", new THREE.BufferAttribute(m.normals, 3));
            } else {
                geom.setIndex(new THREE.BufferAttribute(m.indices, 1));
                geom.computeVertexNormals();
            }
            if (!geom.index) {
                geom.setIndex(new THREE.BufferAttribute(m.indices, 1));
            }

            const [r, g, b, a] = m.color;
            const mat = new THREE.MeshStandardMaterial({
                color: new THREE.Color(r, g, b),
                roughness: 0.68,
                metalness: 0.08,
                transparent: a < 0.99,
                opacity: a,
                side: THREE.DoubleSide,
                clippingPlanes: []
            });

            const threeMesh = new THREE.Mesh(geom, mat);
            if (m.origin[0] !== 0 || m.origin[1] !== 0 || m.origin[2] !== 0) {
                threeMesh.position.set(m.origin[0], m.origin[1], m.origin[2]);
            }

            const meta = metadata.byExpressId.get(m.expressId);
            const ifcType = m.ifcType || meta?.ifcType || "IfcProduct";
            threeMesh.userData = {
                modelId,
                modelName,
                expressId: m.expressId,
                ifcType
            };

            group.add(threeMesh);
            entryMeshes.push(threeMesh);
            this.originalColors.set(threeMesh, [r, g, b, a]);

            const list = meshesByExpressId.get(m.expressId);
            if (list) {
                list.push(threeMesh);
            } else {
                meshesByExpressId.set(m.expressId, [threeMesh]);
            }
        }

        const bounds = new THREE.Box3().setFromObject(group);
        this.rootModelGroup.add(group);
        this.models.set(modelId, {
            id: modelId,
            name: modelName,
            group,
            meshes: entryMeshes,
            meshesByExpressId,
            metadata,
            bounds,
            visible
        });

        this.rebuildClassCounts();
        this.rebuildBoundsAndGrid();
        if (this.sectionEnabled) {
            this.updateClipPlaneConstant();
        }
        this.applyVisibilityAndStyles();
    }

    public unloadModel(modelId: string): void {
        const entry = this.models.get(modelId);
        if (!entry) return;

        for (const m of entry.meshes) {
            m.geometry.dispose();
            (m.material as THREE.Material).dispose();
            this.originalColors.delete(m);
        }
        this.rootModelGroup.remove(entry.group);
        this.models.delete(modelId);

        if (this.selectedKey?.startsWith(`${modelId}:`)) {
            this.selectedKey = null;
        }

        this.rebuildClassCounts();
        this.rebuildBoundsAndGrid();
        this.applyVisibilityAndStyles();
    }

    public setModelVisible(modelId: string, visible: boolean): void {
        const entry = this.models.get(modelId);
        if (!entry) return;
        entry.visible = visible;
        entry.group.visible = visible;
        this.rebuildBoundsAndGrid();
    }

    public getLoadedModelCount(): number {
        return this.models.size;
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

            const key = b.key.trim();
            if (!key) continue;

            let matched = false;
            for (const entry of this.models.values()) {
                // 1. GlobalId match
                const byGuid = entry.metadata.byGlobalId.get(key);
                if (byGuid !== undefined) {
                    this.pbiByElemKey.set(elemKey(entry.id, byGuid), b);
                    matched = true;
                    continue;
                }

                // 2. ExpressId match ("123" or "#123")
                const numMatch = key.match(/^#?(\d+)$/);
                if (numMatch) {
                    const eid = parseInt(numMatch[1], 10);
                    if (entry.meshesByExpressId.has(eid)) {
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
                for (const mesh of entry.meshes) {
                    const t = String(mesh.userData.ifcType || "").toLowerCase();
                    if (t === lowerKey) {
                        this.pbiByElemKey.set(
                            elemKey(entry.id, mesh.userData.expressId as number),
                            b
                        );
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

    public setSectionCut(enabled: boolean, ratio?: number): void {
        this.sectionEnabled = enabled;
        if (ratio !== undefined) {
            this.sectionRatio = Math.max(0.02, Math.min(1.0, ratio));
        }
        this.renderer.localClippingEnabled = enabled;
        this.updateClipPlaneConstant();
        this.applyVisibilityAndStyles();
    }

    public fitToModel(preset: "iso" | "top" | "front" = "iso", modelId?: string): void {
        let box = this.totalBounds;
        if (modelId) {
            const entry = this.models.get(modelId);
            if (entry && !entry.bounds.isEmpty()) {
                box = entry.bounds;
            }
        }
        if (box.isEmpty()) return;

        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        box.getCenter(center);
        box.getSize(size);

        const maxDim = Math.max(size.x, size.y, size.z, 1);
        const fovRad = (this.camera.fov * Math.PI) / 180;
        const dist = (maxDim / (2 * Math.tan(fovRad / 2))) * 1.45;

        if (preset === "top") {
            this.camera.position.set(center.x, center.y + dist * 1.2, center.z + 0.01);
        } else if (preset === "front") {
            this.camera.position.set(center.x, center.y + maxDim * 0.15, center.z + dist * 1.15);
        } else {
            this.camera.position.set(
                center.x + dist * 0.72,
                center.y + dist * 0.58,
                center.z + dist * 0.72
            );
        }

        this.camera.near = Math.max(0.02, maxDim * 0.001);
        this.camera.far = Math.max(1000, maxDim * 40);
        this.camera.updateProjectionMatrix();

        this.controls.target.copy(center);
        this.controls.update();
    }

    public resize(width: number, height: number): void {
        const w = Math.max(width, 1);
        const h = Math.max(height, 1);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(w, h);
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

    private rebuildClassCounts(): void {
        this.classCounts.clear();
        for (const entry of this.models.values()) {
            for (const mesh of entry.meshes) {
                const t = mesh.userData.ifcType as string;
                this.classCounts.set(t, (this.classCounts.get(t) ?? 0) + 1);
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
            // Fall back to union of all loaded models if all are hidden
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

    private updateClipPlaneConstant(): void {
        if (!this.totalBounds.isEmpty()) {
            const minY = this.totalBounds.min.y;
            const maxY = this.totalBounds.max.y;
            this.clipPlane.constant = minY + (maxY - minY) * this.sectionRatio + 0.05;
        }
    }

    private applyVisibilityAndStyles(): void {
        const highlightCol = new THREE.Color(this.config.highlightColor);
        const clipPlanes = this.sectionEnabled ? [this.clipPlane] : [];
        const hasMatchedPbi = this.hasPbiFilter && this.pbiByElemKey.size > 0;
        const [minM, maxM] = this.pbiMeasureRange;
        const spanM = maxM > minM ? maxM - minM : 1;

        for (const entry of this.models.values()) {
            for (const mesh of entry.meshes) {
                const expressId = mesh.userData.expressId as number;
                const ifcType = mesh.userData.ifcType as string;
                const key = elemKey(entry.id, expressId);
                mesh.visible = !this.hiddenClasses.has(ifcType);

                const mat = mesh.material as THREE.MeshStandardMaterial;
                const orig = this.originalColors.get(mesh) ?? [0.78, 0.8, 0.84, 1.0];
                const isSelected = key === this.selectedKey;
                const pbiBinding = this.pbiByElemKey.get(key);

                mat.wireframe = this.wireframeEnabled;
                mat.clippingPlanes = clipPlanes;
                mat.emissive.setHex(0x000000);
                mat.emissiveIntensity = 0;

                if (isSelected) {
                    mat.color.copy(highlightCol);
                    mat.emissive.copy(highlightCol);
                    mat.emissiveIntensity = 0.35;
                    mat.transparent = false;
                    mat.opacity = 1.0;
                    mat.depthWrite = true;
                    continue;
                }

                if (this.colorMode === "type") {
                    const typeHex = IFC_TYPE_PALETTE[ifcType] ?? hashColor(ifcType);
                    mat.color.setHex(typeHex);
                } else if (this.colorMode === "pbi" && pbiBinding) {
                    if (typeof pbiBinding.measure === "number" && Number.isFinite(pbiBinding.measure)) {
                        const t = (pbiBinding.measure - minM) / spanM;
                        mat.color.copy(heatmapColor(t));
                    } else if (pbiBinding.category) {
                        mat.color.setHex(hashColor(pbiBinding.category));
                    } else {
                        mat.color.copy(highlightCol);
                    }
                } else {
                    mat.color.setRGB(orig[0], orig[1], orig[2]);
                }

                if (hasMatchedPbi && !pbiBinding) {
                    mat.transparent = true;
                    mat.opacity = this.config.ghostOpacity;
                    mat.depthWrite = false;
                } else if (this.xRayEnabled) {
                    mat.transparent = true;
                    mat.opacity = Math.min(orig[3], 0.25);
                    mat.depthWrite = false;
                } else {
                    mat.transparent = orig[3] < 0.99;
                    mat.opacity = orig[3];
                    mat.depthWrite = !mat.transparent;
                }
            }
        }
    }

    private handlePointerDown = (ev: PointerEvent): void => {
        this.pointerDownPos = { x: ev.clientX, y: ev.clientY };
    };

    private handlePointerUp = (ev: PointerEvent): void => {
        const dx = ev.clientX - this.pointerDownPos.x;
        const dy = ev.clientY - this.pointerDownPos.y;
        if (Math.hypot(dx, dy) > 5) return;

        const rect = this.renderer.domElement.getBoundingClientRect();
        const ndc = new THREE.Vector2(
            ((ev.clientX - rect.left) / rect.width) * 2 - 1,
            -((ev.clientY - rect.top) / rect.height) * 2 + 1
        );

        this.raycaster.setFromCamera(ndc, this.camera);
        const visibleMeshes: THREE.Mesh[] = [];
        for (const entry of this.models.values()) {
            if (!entry.visible) continue;
            for (const m of entry.meshes) {
                if (m.visible) visibleMeshes.push(m);
            }
        }

        const hits = this.raycaster.intersectObjects(visibleMeshes, false);
        const validHit = hits.find(
            (h) => !this.sectionEnabled || this.clipPlane.distanceToPoint(h.point) >= 0
        );

        if (!validHit) {
            this.selectedKey = null;
            this.applyVisibilityAndStyles();
            this.onSelectCallback?.(null);
            return;
        }

        const hitMesh = validHit.object as THREE.Mesh;
        const modelId = hitMesh.userData.modelId as string;
        const modelName = hitMesh.userData.modelName as string;
        const expressId = hitMesh.userData.expressId as number;
        const ifcType = hitMesh.userData.ifcType as string;
        const key = elemKey(modelId, expressId);

        this.selectedKey = key;
        this.applyVisibilityAndStyles();

        const entry = this.models.get(modelId);
        this.onSelectCallback?.({
            modelId,
            modelName,
            expressId,
            ifcType,
            meta: entry?.metadata.byExpressId.get(expressId),
            pbi: this.pbiByElemKey.get(key)
        });
    };

    private startLoop(): void {
        const tick = () => {
            if (this.disposed) return;
            this.animFrameId = requestAnimationFrame(tick);
            this.controls.update();
            this.renderer.render(this.scene, this.camera);
        };
        this.animFrameId = requestAnimationFrame(tick);
    }
}
