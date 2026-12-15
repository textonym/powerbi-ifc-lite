/*
 * IFC-Lite 3D BIM Viewer — Power BI Custom Visual
 * Federated multi-IFC / .ifczip loader + BIMcollab Nexus Documents API v1
 * Powered by @ifc-lite/wasm (Rust/WASM) + Three.js
 */
"use strict";

import powerbi from "powerbi-visuals-api";
import { FormattingSettingsService } from "powerbi-visuals-utils-formattingmodel";
import "./../style/visual.less";

import VisualConstructorOptions = powerbi.extensibility.visual.VisualConstructorOptions;
import VisualUpdateOptions = powerbi.extensibility.visual.VisualUpdateOptions;
import IVisual = powerbi.extensibility.visual.IVisual;
import IVisualHost = powerbi.extensibility.visual.IVisualHost;
import IVisualEventService = powerbi.extensibility.IVisualEventService;
import ISelectionManager = powerbi.extensibility.ISelectionManager;
import ISelectionId = powerbi.visuals.ISelectionId;
import DataView = powerbi.DataView;

import { VisualFormattingSettingsModel } from "./settings";
import { parseIfcGeometry } from "./ifcEngine";
import { extractElementPropertiesOnDemand, extractStepMetadata } from "./stepMetadata";
import { ColorMode, IfcScene, PbiElementBinding, SelectedElementInfo } from "./ifcScene";
import { buildDemoIfcBytes } from "./demoIfc";
import { unwrapIfcBytes } from "./ifczip";
import {
    BimcollabConfig,
    BimcollabDocument,
    BimcollabProject,
    downloadBimcollabDocument,
    extractSpaceGuidFromJwt,
    listBimcollabProjects,
    listProjectIfcDocuments
} from "./bimcollabClient";

type ModelStatus = "queued" | "loading" | "loaded" | "unloaded" | "error";

interface ManagedModel {
    id: string;
    name: string;
    projectName?: string;
    relativePath: string;
    source: "local" | "bimcollab" | "powerquery" | "demo";
    pqFingerprint?: string;
    fileSizeBytes: number;
    file?: File;
    bimcollabDocId?: string;
    bimcollabConfig?: BimcollabConfig;
    cachedBytes?: Uint8Array;
    unwrappedIfcBytes?: Uint8Array;
    status: ModelStatus;
    visible: boolean;
    progressPercent: number;
    progressMessage: string;
    loadTimeMs: number | null;
    elementCount: number;
    meshCount: number;
    triangleCount: number;
    schema: string;
    rtcSummary?: string;
    alignmentSegments?: number;
    gridSegments?: number;
    errorMessage?: string;
}

interface ModelRowDom {
    card: HTMLDivElement;
    statusBadge: HTMLSpanElement;
    progressWrap: HTMLDivElement;
    progressBar: HTMLDivElement;
    progressMsg: HTMLDivElement;
    metricsRow: HTMLDivElement;
    rtcRow: HTMLDivElement;
    hideBtn: HTMLButtonElement;
    loadBtn: HTMLButtonElement;
    fitBtn: HTMLButtonElement;
}

interface FsEntryLike {
    isFile: boolean;
    isDirectory: boolean;
    name: string;
    fullPath?: string;
    file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
    createReader?: () => { readEntries: (cb: (entries: FsEntryLike[]) => void, err?: (e: unknown) => void) => void };
}

function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function formatBytes(bytes: number): string {
    if (bytes <= 0) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms: number): string {
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(2)} s`;
}

function isIfcFileName(name: string): boolean {
    return /\.(ifc|ifczip)$/i.test(name);
}

export class Visual implements IVisual {
    private host: IVisualHost;
    private events: IVisualEventService;
    private selectionManager: ISelectionManager;
    private target: HTMLElement;
    private formattingSettings: VisualFormattingSettingsModel;
    private formattingSettingsService: FormattingSettingsService;

    private rootEl: HTMLDivElement;
    private viewportEl: HTMLDivElement;
    private toolbarEl: HTMLDivElement;
    private modelsBtnEl: HTMLButtonElement;
    private dropOverlayEl: HTMLDivElement;
    private emptyStateEl: HTMLDivElement;
    private statsBadgeEl: HTMLDivElement;
    private legendEl: HTMLDivElement;
    private inspectorEl: HTMLDivElement;
    private classPanelEl: HTMLDivElement;
    private storeyPanelEl: HTMLDivElement;
    private sectionSliderWrapEl: HTMLDivElement;

    // Multi-file / folder inputs
    private multiFileInputEl: HTMLInputElement;
    private folderInputEl: HTMLInputElement;

    // Load & Federation Manager Dialog (with Models + BIMcollab Nexus tabs)
    private modelsDialogEl: HTMLDivElement;
    private tabModelsBtnEl: HTMLButtonElement;
    private tabNexusBtnEl: HTMLButtonElement;
    private modelsPaneEl: HTMLDivElement;
    private nexusPaneEl: HTMLDivElement;
    private modelsSummaryEl: HTMLDivElement;
    private projectBannerEl: HTMLDivElement;
    private modelsListEl: HTMLDivElement;
    private syncPbiBtnEl: HTMLButtonElement;
    private modelRowDoms = new Map<string, ModelRowDom>();

    // BIMcollab Nexus browser DOM & state
    private nexusTokenInputEl: HTMLInputElement;
    private nexusSpaceInputEl: HTMLInputElement;
    private nexusStatusEl: HTMLDivElement;
    private nexusProjectSelectEl: HTMLSelectElement;
    private nexusSearchInputEl: HTMLInputElement;
    private nexusDocsListEl: HTMLDivElement;
    private nexusLoadBtnEl: HTMLButtonElement;
    private nexusProjects: BimcollabProject[] = [];
    private nexusDocs: BimcollabDocument[] = [];
    private nexusSelectedDocIds = new Set<string>();

    private scene: IfcScene;
    private managedModels: ManagedModel[] = [];
    private nextModelSeq = 1;
    private sharedRtcOffset: [number, number, number] | null = null;
    private loadQueue: string[] = [];
    private isProcessingQueue = false;
    private currentBindings: PbiElementBinding[] = [];
    private lastDataView: DataView | undefined;
    private activePqProjects: string[] = [];
    private hasAutoOpenedPqDialog = false;
    private loadedPqFingerprints = new Map<string, string>();
    private lastMatchedPbi = 0;

    private xRayOn = false;
    private wireframeOn = false;
    private sectionOn = false;
    private autoFocusOn = true;
    private lastPbiFocusSig = "";
    private activeMeasureLabel = "Value";
    private colorMode: ColorMode = "ifc";

    constructor(options: VisualConstructorOptions) {
        this.host = options.host;
        this.events = options.host.eventService;
        this.selectionManager = options.host.createSelectionManager();
        this.formattingSettingsService = new FormattingSettingsService();
        this.formattingSettings = new VisualFormattingSettingsModel();
        this.target = options.element;

        // Root container
        this.rootEl = el("div", "ifc-root");
        this.viewportEl = el("div", "ifc-viewport");
        this.rootEl.appendChild(this.viewportEl);

        // Hidden multi-file picker (.ifc / .ifczip)
        this.multiFileInputEl = el("input", "ifc-hidden-input");
        this.multiFileInputEl.type = "file";
        this.multiFileInputEl.accept = ".ifc,.ifczip,.IFC,.IFCZIP";
        this.multiFileInputEl.multiple = true;
        this.multiFileInputEl.addEventListener("change", () => {
            const files = this.multiFileInputEl.files ? Array.from(this.multiFileInputEl.files) : [];
            if (files.length > 0) {
                this.enqueueFiles(files);
                this.multiFileInputEl.value = "";
            }
        });
        this.rootEl.appendChild(this.multiFileInputEl);

        // Hidden folder picker (webkitdirectory)
        this.folderInputEl = el("input", "ifc-hidden-input");
        this.folderInputEl.type = "file";
        this.folderInputEl.multiple = true;
        this.folderInputEl.setAttribute("webkitdirectory", "");
        this.folderInputEl.setAttribute("directory", "");
        this.folderInputEl.addEventListener("change", () => {
            const files = this.folderInputEl.files ? Array.from(this.folderInputEl.files) : [];
            const ifcFiles = files.filter((f) => isIfcFileName(f.name));
            if (ifcFiles.length > 0) {
                this.enqueueFiles(ifcFiles);
            } else if (files.length > 0) {
                this.showToast("No .ifc or .ifczip files found in the selected folder.", true);
            }
            this.folderInputEl.value = "";
        });
        this.rootEl.appendChild(this.folderInputEl);

        // Build UI layers
        this.modelsBtnEl = el("button", "ifc-btn", "Models (0)");
        this.syncPbiBtnEl = el("button", "ifc-btn ifc-btn-nexus", "Sync PBI");
        this.toolbarEl = this.buildToolbar();
        this.sectionSliderWrapEl = this.buildSectionSlider();
        this.classPanelEl = el("div", "ifc-class-panel ifc-hidden");
        this.storeyPanelEl = el("div", "ifc-class-panel ifc-hidden");
        this.inspectorEl = el("div", "ifc-inspector ifc-hidden");
        this.statsBadgeEl = el("div", "ifc-stats-badge ifc-hidden");
        this.legendEl = el("div", "ifc-legend ifc-hidden");
        this.emptyStateEl = this.buildEmptyState();
        this.dropOverlayEl = this.buildDropOverlay();

        // Models + BIMcollab Nexus Dialog
        this.tabModelsBtnEl = el("button", "ifc-tab-btn ifc-tab-active", "Models");
        this.tabNexusBtnEl = el("button", "ifc-tab-btn", "BIMcollab Nexus");
        this.modelsPaneEl = el("div", "ifc-tab-pane");
        this.nexusPaneEl = el("div", "ifc-tab-pane ifc-hidden");
        this.projectBannerEl = el("div", "ifc-project-banner ifc-hidden");
        this.modelsSummaryEl = el("div", "ifc-models-summary");
        this.modelsListEl = el("div", "ifc-models-list");

        this.nexusTokenInputEl = el("input", "ifc-input");
        this.nexusSpaceInputEl = el("input", "ifc-input");
        this.nexusStatusEl = el("div", "ifc-nexus-status", "Paste your BIMcollab Bearer token to browse projects & IFC/IFCZIP files.");
        this.nexusProjectSelectEl = el("select", "ifc-select ifc-full-width");
        this.nexusSearchInputEl = el("input", "ifc-input");
        this.nexusDocsListEl = el("div", "ifc-nexus-docs");
        this.nexusLoadBtnEl = el("button", "ifc-btn ifc-btn-primary ifc-full-width", "Load Selected (0)");

        this.modelsDialogEl = this.buildModelsDialog();

        this.rootEl.appendChild(this.toolbarEl);
        this.rootEl.appendChild(this.sectionSliderWrapEl);
        this.rootEl.appendChild(this.modelsDialogEl);
        this.rootEl.appendChild(this.classPanelEl);
        this.rootEl.appendChild(this.storeyPanelEl);
        this.rootEl.appendChild(this.inspectorEl);
        this.rootEl.appendChild(this.legendEl);
        this.rootEl.appendChild(this.statsBadgeEl);
        this.rootEl.appendChild(this.emptyStateEl);
        this.rootEl.appendChild(this.dropOverlayEl);
        this.target.appendChild(this.rootEl);

        // Initialize 3D Three.js scene
        this.scene = new IfcScene(this.viewportEl);
        this.scene.setOnSelect((info) => this.handleElementSelected(info));

        // Drag-and-drop support for multiple .ifc/.ifczip files & folders
        this.wireDragAndDrop();
    }

    public update(options: VisualUpdateOptions): void {
        this.events.renderingStarted(options);

        try {
            if (options.viewport) {
                this.scene.resize(options.viewport.width, options.viewport.height);
            }

            const dataView: DataView | undefined = options.dataViews?.[0];
            this.lastDataView = dataView;
            if (dataView) {
                this.formattingSettings = this.formattingSettingsService.populateFormattingSettingsModel(
                    VisualFormattingSettingsModel,
                    dataView
                );
            }

            // If Power BI segmented the dataset (e.g. >1,000 chunk rows across many models),
            // request the next segment before decoding so no .ifczip model is truncated!
            if (dataView?.metadata?.segment) {
                const moreRequested = this.host.fetchMoreData(true);
                if (moreRequested) {
                    const rowCount = dataView.categorical?.categories?.[0]?.values?.length ?? 0;
                    this.projectBannerEl.textContent = `Receiving Power BI data... (${rowCount.toLocaleString()} chunks)`;
                    this.projectBannerEl.classList.remove("ifc-hidden");
                    this.events.renderingFinished(options);
                    return;
                }
            }

            const vp = this.formattingSettings.viewportCard;
            const ap = this.formattingSettings.appearanceCard;
            const ghostPct = Math.max(2, Math.min(100, Number(ap.ghostOpacity.value) || 14));

            this.toolbarEl.classList.toggle("ifc-hidden", !vp.showToolbar.value);
            this.scene.updateConfig({
                backgroundColor: vp.backgroundColor.value.value || "#0f172a",
                showGrid: Boolean(vp.showGrid.value),
                highlightColor: ap.highlightColor.value.value || "#38bdf8",
                ghostOpacity: ghostPct / 100,
                hideSpacesByDefault: Boolean(ap.hideSpacesByDefault.value)
            });

            this.currentBindings = this.extractPbiBindings(dataView);
            this.syncPowerQueryModels(dataView);
            if (this.scene.getLoadedModelCount() > 0) {
                this.lastMatchedPbi = this.scene.applyPowerBiBindings(this.currentBindings);
                this.renderLegend();
                this.maybeAutoFocusMatchedPbi();
                this.updateAggregateMetrics();
            }

            this.events.renderingFinished(options);
        } catch (error) {
            this.events.renderingFailed(options, String(error));
        }
    }

    public getFormattingModel(): powerbi.visuals.FormattingModel {
        return this.formattingSettingsService.buildFormattingModel(this.formattingSettings);
    }

    public destroy(): void {
        this.scene.dispose();
    }

    // ------------------------------------------------------------------
    // Multi-File, Folder & BIMcollab Nexus Queue + Federation Loading
    // ------------------------------------------------------------------

    private enqueueFiles(files: File[]): void {
        const ifcFiles = files
            .filter((f) => isIfcFileName(f.name))
            .sort((a, b) => a.name.localeCompare(b.name));

        if (ifcFiles.length === 0) {
            this.showToast("Please select one or more .ifc or .ifczip files.", true);
            return;
        }

        this.emptyStateEl.classList.add("ifc-hidden");
        this.openModelsDialog(true, "models");

        for (const file of ifcFiles) {
            const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
            const id = `m_${this.nextModelSeq++}`;
            const entry: ManagedModel = {
                id,
                name: file.name,
                relativePath: rel,
                source: "local",
                fileSizeBytes: file.size,
                file,
                status: "queued",
                visible: true,
                progressPercent: 0,
                progressMessage: "Queued...",
                loadTimeMs: null,
                elementCount: 0,
                meshCount: 0,
                triangleCount: 0,
                schema: ""
            };
            this.managedModels.push(entry);
            this.loadQueue.push(id);
        }

        this.renderModelsList();
        this.updateAggregateMetrics();
        void this.processLoadQueue();
    }

    private enqueueBimcollabDocuments(docs: BimcollabDocument[], cfg: BimcollabConfig): void {
        if (docs.length === 0) return;

        this.emptyStateEl.classList.add("ifc-hidden");
        this.openModelsDialog(true, "models");

        for (const doc of docs) {
            const id = `m_${this.nextModelSeq++}`;
            const entry: ManagedModel = {
                id,
                name: doc.fileName,
                relativePath: `BIMcollab Nexus / ${doc.fileName}`,
                source: "bimcollab",
                fileSizeBytes: 0,
                bimcollabDocId: doc.documentId,
                bimcollabConfig: { ...cfg },
                status: "queued",
                visible: true,
                progressPercent: 0,
                progressMessage: "Queued for BIMcollab download...",
                loadTimeMs: null,
                elementCount: 0,
                meshCount: 0,
                triangleCount: 0,
                schema: ""
            };
            this.managedModels.push(entry);
            this.loadQueue.push(id);
        }

        this.renderModelsList();
        this.updateAggregateMetrics();
        void this.processLoadQueue();
    }

    private enqueueDemoModel(): void {
        const bytes = buildDemoIfcBytes();
        const id = `m_${this.nextModelSeq++}`;
        const entry: ManagedModel = {
            id,
            name: "demo_pavilion.ifc",
            relativePath: "demo_pavilion.ifc",
            source: "demo",
            fileSizeBytes: bytes.byteLength,
            cachedBytes: bytes,
            status: "queued",
            visible: true,
            progressPercent: 0,
            progressMessage: "Queued...",
            loadTimeMs: null,
            elementCount: 0,
            meshCount: 0,
            triangleCount: 0,
            schema: ""
        };
        this.emptyStateEl.classList.add("ifc-hidden");
        this.openModelsDialog(true, "models");
        this.managedModels.push(entry);
        this.loadQueue.push(id);
        this.renderModelsList();
        this.updateAggregateMetrics();
        void this.processLoadQueue();
    }

    private async processLoadQueue(): Promise<void> {
        if (this.isProcessingQueue) return;
        this.isProcessingQueue = true;
        let loadedAny = false;

        try {
            while (this.loadQueue.length > 0) {
                const modelId = this.loadQueue.shift()!;
                const model = this.managedModels.find((m) => m.id === modelId);
                if (!model) continue;

                const ok = await this.loadSingleModel(model);
                if (ok) loadedAny = true;
            }
        } finally {
            this.isProcessingQueue = false;
            if (loadedAny) {
                this.scene.fitToModel("iso");
            }
            this.updateAggregateMetrics();
        }
    }

    private async loadSingleModel(model: ManagedModel): Promise<boolean> {
        const tStart = performance.now();
        model.status = "loading";
        model.errorMessage = undefined;
        model.progressPercent = 2;
        model.progressMessage =
            model.source === "bimcollab"
                ? "Connecting to BIMcollab Nexus..."
                : `Reading ${formatBytes(model.fileSizeBytes)}...`;
        this.updateModelRowDom(model);
        this.updateAggregateMetrics();

        try {
            let rawBytes = model.cachedBytes;

            if (!rawBytes) {
                if (model.source === "bimcollab" && model.bimcollabDocId && model.bimcollabConfig) {
                    const dl = await downloadBimcollabDocument(
                        model.bimcollabConfig,
                        model.bimcollabDocId,
                        (pct, msg) => {
                            model.progressPercent = pct;
                            model.progressMessage = msg;
                            this.updateModelRowDom(model);
                        }
                    );
                    rawBytes = dl.bytes;
                    model.fileSizeBytes = rawBytes.byteLength;
                    model.cachedBytes = rawBytes;
                } else if (model.file) {
                    const buf = await model.file.arrayBuffer();
                    rawBytes = new Uint8Array(buf);
                    model.fileSizeBytes = rawBytes.byteLength;
                    model.cachedBytes = rawBytes;
                } else {
                    throw new Error("File source is no longer available.");
                }
            }

            // Automatically unpack .ifczip or .ifc.gz if compressed
            model.progressPercent = 22;
            model.progressMessage = /\.ifczip$/i.test(model.name)
                ? "Decompressing .ifczip archive..."
                : "Preparing IFC bytes...";
            this.updateModelRowDom(model);

            const unwrapped = await unwrapIfcBytes(rawBytes);
            const ifcBytes = unwrapped.bytes;
            model.unwrappedIfcBytes = ifcBytes;

            const [geomResult, metadata] = await Promise.all([
                parseIfcGeometry(
                    ifcBytes,
                    (p) => {
                        // Scale geometry progress 25% -> 98%
                        model.progressPercent = 25 + Math.round((p.percent / 100) * 73);
                        model.progressMessage = p.message;
                        this.updateModelRowDom(model);
                    },
                    this.sharedRtcOffset
                ),
                Promise.resolve().then(() => extractStepMetadata(ifcBytes))
            ]);

            if (!this.sharedRtcOffset && geomResult.needsShift) {
                this.sharedRtcOffset = geomResult.rtcOffset;
            }

            this.scene.addModel(
                model.id,
                model.name,
                geomResult.meshes,
                metadata,
                model.visible,
                geomResult.alignmentLines,
                geomResult.gridLines
            );

            model.status = "loaded";
            model.progressPercent = 100;
            model.progressMessage = "Loaded";
            model.loadTimeMs = Math.round(performance.now() - tStart);
            model.elementCount = geomResult.elementCount;
            model.meshCount = geomResult.meshes.length;
            model.triangleCount = geomResult.totalTriangles;
            model.schema = metadata.schema || "IFC";
            model.alignmentSegments = Math.floor((geomResult.alignmentLines?.length ?? 0) / 6);
            model.gridSegments = Math.floor((geomResult.gridLines?.length ?? 0) / 6);
            if (geomResult.needsShift) {
                const [rx, ry, rz] = geomResult.rtcOffset;
                const tag = geomResult.usedSharedRtc ? "shared RTC" : "own RTC";
                model.rtcSummary = `Origin: (${Math.round(rx).toLocaleString()}, ${Math.round(ry).toLocaleString()}, ${Math.round(rz).toLocaleString()}) m • ${tag}`;
            } else {
                model.rtcSummary = "Origin: Local (0, 0, 0)";
            }

            this.lastMatchedPbi = this.scene.applyPowerBiBindings(this.currentBindings);
            this.renderLegend();
            this.rebuildClassPanel();
            this.rebuildStoreyPanel();
            this.updateModelRowDom(model);
            this.updateAggregateMetrics();
            return true;
        } catch (err) {
            model.status = "error";
            model.progressPercent = 0;
            model.errorMessage = String(err);
            model.progressMessage = `Error: ${String(err)}`;
            this.updateModelRowDom(model);
            this.updateAggregateMetrics();
            return false;
        }
    }

    private unloadSingleModel(model: ManagedModel): void {
        if (model.status === "loading") return;
        this.loadQueue = this.loadQueue.filter((id) => id !== model.id);
        this.scene.unloadModel(model.id);
        model.status = "unloaded";
        model.progressPercent = 0;
        model.progressMessage = "Unloaded (in list)";

        if (this.scene.getLoadedModelCount() === 0) {
            this.sharedRtcOffset = null;
        }
        this.lastMatchedPbi = this.scene.applyPowerBiBindings(this.currentBindings);
        this.rebuildClassPanel();
        this.updateModelRowDom(model);
        this.updateAggregateMetrics();
    }

    private reloadSingleModel(model: ManagedModel): void {
        if (model.status === "loading" || model.status === "queued") return;
        model.status = "queued";
        model.progressPercent = 0;
        model.progressMessage = "Queued...";
        this.loadQueue.push(model.id);
        this.updateModelRowDom(model);
        void this.processLoadQueue();
    }

    private toggleModelVisibility(model: ManagedModel): void {
        model.visible = !model.visible;
        if (model.status === "loaded") {
            this.scene.setModelVisible(model.id, model.visible);
        }
        this.updateModelRowDom(model);
        this.updateAggregateMetrics();
    }

    private removeSingleModel(model: ManagedModel): void {
        if (model.status === "loading") return;
        this.loadQueue = this.loadQueue.filter((id) => id !== model.id);
        this.scene.unloadModel(model.id);
        model.cachedBytes = undefined;
        model.file = undefined;
        this.managedModels = this.managedModels.filter((m) => m.id !== model.id);
        this.modelRowDoms.delete(model.id);

        if (this.scene.getLoadedModelCount() === 0) {
            this.sharedRtcOffset = null;
        }
        if (this.managedModels.length === 0) {
            this.emptyStateEl.classList.remove("ifc-hidden");
            this.inspectorEl.classList.add("ifc-hidden");
        }
        this.lastMatchedPbi = this.scene.applyPowerBiBindings(this.currentBindings);
        this.rebuildClassPanel();
        this.renderModelsList();
        this.updateAggregateMetrics();
    }

    private loadAllModels(): void {
        let queued = false;
        for (const m of this.managedModels) {
            if (m.status === "unloaded" || m.status === "error") {
                m.status = "queued";
                m.progressPercent = 0;
                m.progressMessage = "Queued...";
                this.loadQueue.push(m.id);
                this.updateModelRowDom(m);
                queued = true;
            }
        }
        if (queued) {
            void this.processLoadQueue();
        }
    }

    private unloadAllModels(): void {
        for (const m of this.managedModels) {
            if (m.status === "loaded" || m.status === "queued") {
                this.unloadSingleModel(m);
            }
        }
    }

    // ------------------------------------------------------------------
    // BIMcollab Nexus Interactive Browser
    // ------------------------------------------------------------------

    private getActiveNexusConfig(): BimcollabConfig {
        return {
            apiOrigin: "https://api.eu.bimcollab.com",
            spaceGuid: this.nexusSpaceInputEl.value.trim(),
            bearerToken: this.nexusTokenInputEl.value.trim()
        };
    }

    private async handleNexusConnect(): Promise<void> {
        const cfg = this.getActiveNexusConfig();
        if (!cfg.bearerToken) {
            this.setNexusStatus("Please paste your BIMcollab Bearer token.", true);
            return;
        }
        if (!cfg.spaceGuid) {
            const autoGuid = extractSpaceGuidFromJwt(cfg.bearerToken);
            if (autoGuid) {
                this.nexusSpaceInputEl.value = autoGuid;
                cfg.spaceGuid = autoGuid;
            } else {
                this.setNexusStatus("Please enter your Space GUID.", true);
                return;
            }
        }

        this.setNexusStatus("Connecting to BIMcollab Nexus...");
        this.nexusProjects = [];
        this.nexusDocs = [];
        this.nexusSelectedDocIds.clear();
        this.renderNexusDocs();

        try {
            this.nexusProjects = await listBimcollabProjects(cfg);
            this.nexusProjectSelectEl.replaceChildren();

            if (this.nexusProjects.length === 0) {
                this.setNexusStatus("Connected, but no projects were returned for this user.");
                return;
            }

            for (const p of this.nexusProjects) {
                const opt = el("option", undefined, p.name || p.projectId);
                opt.value = p.projectId;
                this.nexusProjectSelectEl.appendChild(opt);
            }

            this.setNexusStatus(`Connected • ${this.nexusProjects.length} projects found.`);
            await this.handleNexusProjectChange();
        } catch (err) {
            const msg = String(err);
            const hint = msg.includes("Failed to fetch")
                ? " (CORS blocked by BIMcollab server — use Power Query script to load via Model Data Chunk wells instead!)"
                : "";
            this.setNexusStatus(`Connection failed: ${msg}${hint}`, true);
        }
    }

    private async handleNexusProjectChange(): Promise<void> {
        const projectId = this.nexusProjectSelectEl.value;
        if (!projectId) return;

        const cfg = this.getActiveNexusConfig();
        this.setNexusStatus("Loading IFC / IFCZIP documents...");
        this.nexusDocs = [];
        this.nexusSelectedDocIds.clear();
        this.renderNexusDocs();

        try {
            this.nexusDocs = await listProjectIfcDocuments(cfg, projectId);
            this.setNexusStatus(`${this.nexusDocs.length} IFC / IFCZIP models found in project.`);
            this.renderNexusDocs();
        } catch (err) {
            this.setNexusStatus(`Failed to load documents: ${String(err)}`, true);
        }
    }

    private renderNexusDocs(): void {
        this.nexusDocsListEl.replaceChildren();
        const filter = this.nexusSearchInputEl.value.trim().toLowerCase();
        const filtered = filter
            ? this.nexusDocs.filter(
                  (d) =>
                      d.fileName.toLowerCase().includes(filter) ||
                      (d.discipline || "").toLowerCase().includes(filter)
              )
            : this.nexusDocs;

        if (filtered.length === 0) {
            const msg =
                this.nexusDocs.length === 0
                    ? "Connect and select a project to list IFC / IFCZIP models."
                    : "No documents match your filter.";
            this.nexusDocsListEl.appendChild(el("div", "ifc-models-empty", msg));
        } else {
            for (const doc of filtered) {
                const row = el("label", "ifc-nexus-doc-row");
                const cb = el("input");
                cb.type = "checkbox";
                cb.checked = this.nexusSelectedDocIds.has(doc.documentId);
                cb.addEventListener("change", () => {
                    if (cb.checked) {
                        this.nexusSelectedDocIds.add(doc.documentId);
                    } else {
                        this.nexusSelectedDocIds.delete(doc.documentId);
                    }
                    this.updateNexusLoadButton();
                });

                const info = el("div", "ifc-nexus-doc-info");
                const nameEl = el("div", "ifc-nexus-doc-name", doc.fileName);
                nameEl.title = doc.fileName;
                info.appendChild(nameEl);
                if (doc.discipline) {
                    info.appendChild(el("div", "ifc-nexus-doc-sub", doc.discipline));
                }

                row.appendChild(cb);
                row.appendChild(info);
                this.nexusDocsListEl.appendChild(row);
            }
        }

        this.updateNexusLoadButton();
    }

    private updateNexusLoadButton(): void {
        const count = this.nexusSelectedDocIds.size;
        this.nexusLoadBtnEl.textContent = `Load Selected (${count})`;
        this.nexusLoadBtnEl.disabled = count === 0;
    }

    private setNexusStatus(msg: string, isError = false): void {
        this.nexusStatusEl.textContent = msg;
        this.nexusStatusEl.classList.toggle("ifc-text-error", isError);
    }

    // ------------------------------------------------------------------
    // Power BI DataView Extraction & Cross-Filtering
    // ------------------------------------------------------------------

    private extractPbiBindings(dataView?: DataView): PbiElementBinding[] {
        const cat = dataView?.categorical;
        const idCol = cat?.categories?.find((c) => Boolean(c.source?.roles?.elementId));
        if (!idCol || !idCol.values || idCol.values.length === 0) {
            return [];
        }

        const valueGroups = cat?.values?.grouped?.() ?? [];
        const firstMeasureCol = cat?.values?.[0];
        this.activeMeasureLabel = firstMeasureCol?.source?.displayName || "Value";
        const bindings: PbiElementBinding[] = [];

        for (let i = 0; i < idCol.values.length; i++) {
            const rawKey = idCol.values[i];
            if (rawKey === null || rawKey === undefined) continue;
            const key = String(rawKey).trim();
            if (!key) continue;

            let categoryName: string | undefined;
            let measureVal: number | undefined;
            let isHighlighted = false;

            for (const grp of valueGroups) {
                for (const valCol of grp.values) {
                    const v = valCol.values[i];
                    if (v !== null && v !== undefined) {
                        if (grp.name !== undefined && grp.name !== null && String(grp.name) !== "") {
                            categoryName = String(grp.name);
                        }
                        const num = Number(v);
                        if (Number.isFinite(num)) {
                            measureVal = num;
                        }
                        if (valCol.highlights && valCol.highlights[i] !== null && valCol.highlights[i] !== undefined) {
                            isHighlighted = true;
                        }
                        break;
                    }
                }
                if (measureVal !== undefined || categoryName !== undefined) break;
            }

            const selectionId: ISelectionId = this.host
                .createSelectionIdBuilder()
                .withCategory(idCol, i)
                .createSelectionId();

            bindings.push({
                key,
                category: categoryName,
                measure: measureVal,
                isHighlighted,
                selectionId
            });
        }

        return bindings;
    }

    /**
     * Reassembles chunked Base64 .ifc / .ifczip models passed in via Power Query
     * (Project Name + Model Name + Chunk Index + Model Data Chunk) and auto-loads them.
     */
    private syncPowerQueryModels(dataView?: DataView, forceRefresh = false): void {
        const categories = dataView?.categorical?.categories;
        if (!categories || categories.length === 0) {
            if (forceRefresh) {
                this.showToast("Bind ModelName, ChunkIndex & ChunkData from the BIMcollab connector first.", true);
            }
            return;
        }

        const projCol = categories.find((c) => Boolean(c.source?.roles?.projectName));
        const nameCol = categories.find((c) => Boolean(c.source?.roles?.modelName));
        const idxCol = categories.find((c) => Boolean(c.source?.roles?.chunkIndex));
        const chunkCol = categories.find((c) => Boolean(c.source?.roles?.modelChunk));
        if (!chunkCol || !chunkCol.values || chunkCol.values.length === 0) {
            if (forceRefresh) {
                this.showToast("No Power Query model chunks found in the current filter.", true);
            }
            return;
        }

        // Infer fallback project/table label from Power BI queryName (e.g. "NBS_Models.ChunkData")
        const queryTableLabel = (chunkCol.source?.queryName || "").split(".")[0] || "BIMcollab Nexus";

        const grouped = new Map<string, { projectName: string; parts: Array<{ idx: number; chunk: string }> }>();
        const detectedProjects = new Set<string>();
        const rowCount = chunkCol.values.length;

        for (let i = 0; i < rowCount; i++) {
            const rawChunk = chunkCol.values[i];
            if (rawChunk === null || rawChunk === undefined) continue;
            const chunkStr = String(rawChunk).trim();
            if (!chunkStr) continue;

            const projName =
                projCol && projCol.values[i] !== null && projCol.values[i] !== undefined
                    ? String(projCol.values[i]).trim() || queryTableLabel
                    : queryTableLabel;
            detectedProjects.add(projName);

            const name =
                nameCol && nameCol.values[i] !== null && nameCol.values[i] !== undefined
                    ? String(nameCol.values[i]).trim() || "PowerQuery_Model.ifc"
                    : "PowerQuery_Model.ifc";
            const parsedIdx =
                idxCol && idxCol.values[i] !== null && idxCol.values[i] !== undefined
                    ? Number(idxCol.values[i])
                    : NaN;
            const idx = Number.isFinite(parsedIdx) ? parsedIdx : i;

            const existingGrp = grouped.get(name);
            if (existingGrp) {
                existingGrp.parts.push({ idx, chunk: chunkStr });
            } else {
                grouped.set(name, { projectName: projName, parts: [{ idx, chunk: chunkStr }] });
            }
        }

        this.activePqProjects = Array.from(detectedProjects);
        this.updateProjectBanner(grouped.size);

        // Remove any previously loaded Power Query models that were filtered out by slicers
        const stalePq = this.managedModels.filter(
            (m) => m.source === "powerquery" && !grouped.has(m.name)
        );
        for (const stale of stalePq) {
            this.loadedPqFingerprints.delete(stale.name);
            this.removeSingleModel(stale);
        }

        if (forceRefresh) {
            this.loadedPqFingerprints.clear();
        }

        let enqueuedAny = false;
        for (const [modelName, info] of grouped.entries()) {
            info.parts.sort((a, b) => a.idx - b.idx);
            const joined = info.parts.map((p) => p.chunk).join("");
            const fp = `${info.projectName}:${info.parts.length}:${joined.length}:${joined.slice(0, 24)}:${joined.slice(-24)}`;

            if (!forceRefresh && this.loadedPqFingerprints.get(modelName) === fp) {
                continue;
            }
            this.loadedPqFingerprints.set(modelName, fp);

            try {
                const binary = atob(joined);
                const bytes = new Uint8Array(binary.length);
                for (let j = 0; j < binary.length; j++) {
                    bytes[j] = binary.charCodeAt(j);
                }

                const existing = this.managedModels.find(
                    (m) => m.source === "powerquery" && m.name === modelName
                );
                if (existing) {
                    this.removeSingleModel(existing);
                }

                const id = `m_${this.nextModelSeq++}`;
                const entry: ManagedModel = {
                    id,
                    name: modelName,
                    projectName: info.projectName,
                    relativePath: `${info.projectName} / ${modelName}`,
                    source: "powerquery",
                    pqFingerprint: fp,
                    fileSizeBytes: bytes.byteLength,
                    cachedBytes: bytes,
                    status: "queued",
                    visible: true,
                    progressPercent: 0,
                    progressMessage: "Queued from BIMcollab connector...",
                    loadTimeMs: null,
                    elementCount: 0,
                    meshCount: 0,
                    triangleCount: 0,
                    schema: ""
                };
                this.managedModels.push(entry);
                this.loadQueue.push(id);
                enqueuedAny = true;
            } catch (err) {
                this.showToast(`Failed to decode Power Query model "${modelName}": ${String(err)}`, true);
            }
        }

        if (enqueuedAny || forceRefresh) {
            this.emptyStateEl.classList.add("ifc-hidden");
            if (forceRefresh || !this.hasAutoOpenedPqDialog) {
                this.hasAutoOpenedPqDialog = true;
                this.openModelsDialog(true, "models");
            }
            this.renderModelsList();
            this.updateAggregateMetrics();
            if (enqueuedAny) {
                void this.processLoadQueue();
            }
        }
    }

    private updateProjectBanner(modelCount: number): void {
        if (this.activePqProjects.length === 0 || modelCount === 0) {
            this.projectBannerEl.classList.add("ifc-hidden");
            return;
        }
        const label =
            this.activePqProjects.length === 1
                ? this.activePqProjects[0]
                : `${this.activePqProjects.length} Projects (${this.activePqProjects.slice(0, 2).join(", ")})`;
        this.projectBannerEl.textContent = `Project: ${label}  •  ${modelCount} model${modelCount === 1 ? "" : "s"}`;
        this.projectBannerEl.title = this.activePqProjects.join(", ");
        this.projectBannerEl.classList.remove("ifc-hidden");
    }

    private handleElementSelected(info: SelectedElementInfo | null): void {
        if (!info) {
            this.inspectorEl.classList.add("ifc-hidden");
            void this.selectionManager.clear();
            return;
        }

        if (info.pbi?.selectionId) {
            void this.selectionManager.select(info.pbi.selectionId as ISelectionId, false);
        }

        this.renderInspector(info);
    }

    // ------------------------------------------------------------------
    // UI Builders (DOM-only, zero innerHTML)
    // ------------------------------------------------------------------

    private buildToolbar(): HTMLDivElement {
        const bar = el("div", "ifc-toolbar");

        const addFilesBtn = el("button", "ifc-btn ifc-btn-primary", "+ Files");
        addFilesBtn.title = "Add one or more local .ifc / .ifczip files";
        addFilesBtn.addEventListener("click", () => this.multiFileInputEl.click());
        bar.appendChild(addFilesBtn);

        const addFolderBtn = el("button", "ifc-btn ifc-btn-primary", "+ Folder");
        addFolderBtn.title = "Load all .ifc / .ifczip files from a local folder";
        addFolderBtn.addEventListener("click", () => this.folderInputEl.click());
        bar.appendChild(addFolderBtn);

        this.syncPbiBtnEl.title = "Auto-detect & refresh all IFC models from the Power BI BIMcollab connector";
        this.syncPbiBtnEl.addEventListener("click", () => {
            this.syncPowerQueryModels(this.lastDataView, true);
        });
        bar.appendChild(this.syncPbiBtnEl);

        this.modelsBtnEl.title = "Open Models & Load Progress Dialog";
        this.modelsBtnEl.addEventListener("click", () => {
            const willOpen = this.modelsDialogEl.classList.contains("ifc-hidden");
            this.openModelsDialog(willOpen, "models");
        });
        bar.appendChild(this.modelsBtnEl);

        const fitBtn = el("button", "ifc-btn", "Fit");
        fitBtn.title = "Reset camera to fit all visible models";
        fitBtn.addEventListener("click", () => this.scene.fitToModel("iso"));
        bar.appendChild(fitBtn);

        const autoFocusBtn = el("button", "ifc-btn ifc-btn-active", "Auto-Focus");
        autoFocusBtn.title = "Automatically zoom to matched Power BI elements when filtering/selecting";
        autoFocusBtn.addEventListener("click", () => {
            this.autoFocusOn = !this.autoFocusOn;
            autoFocusBtn.classList.toggle("ifc-btn-active", this.autoFocusOn);
            if (this.autoFocusOn && this.lastMatchedPbi > 0) {
                this.scene.fitToMatchedPbi();
            }
        });
        bar.appendChild(autoFocusBtn);

        const topBtn = el("button", "ifc-btn", "Top");
        topBtn.title = "Top plan view";
        topBtn.addEventListener("click", () => this.scene.fitToModel("top"));
        bar.appendChild(topBtn);

        const sectionBtn = el("button", "ifc-btn", "Section");
        sectionBtn.title = "Toggle horizontal Y-axis section cut";
        sectionBtn.addEventListener("click", () => {
            this.sectionOn = !this.sectionOn;
            sectionBtn.classList.toggle("ifc-btn-active", this.sectionOn);
            this.sectionSliderWrapEl.classList.toggle("ifc-hidden", !this.sectionOn);
            this.scene.setSectionCut(this.sectionOn);
        });
        bar.appendChild(sectionBtn);

        const xrayBtn = el("button", "ifc-btn", "X-Ray");
        xrayBtn.title = "Toggle X-Ray transparency";
        xrayBtn.addEventListener("click", () => {
            this.xRayOn = !this.xRayOn;
            xrayBtn.classList.toggle("ifc-btn-active", this.xRayOn);
            this.scene.setXRay(this.xRayOn);
        });
        bar.appendChild(xrayBtn);

        const wireBtn = el("button", "ifc-btn", "Wire");
        wireBtn.title = "Toggle wireframe mode";
        wireBtn.addEventListener("click", () => {
            this.wireframeOn = !this.wireframeOn;
            wireBtn.classList.toggle("ifc-btn-active", this.wireframeOn);
            this.scene.setWireframe(this.wireframeOn);
        });
        bar.appendChild(wireBtn);

        const colorSelect = el("select", "ifc-select");
        colorSelect.title = "Element coloring mode";
        const modes: Array<{ value: ColorMode; label: string }> = [
            { value: "ifc", label: "Color: IFC" },
            { value: "model", label: "Color: Model" },
            { value: "type", label: "Color: Type" },
            { value: "pbi", label: "Color: PBI Data" }
        ];
        for (const m of modes) {
            const opt = el("option", undefined, m.label);
            opt.value = m.value;
            colorSelect.appendChild(opt);
        }
        colorSelect.addEventListener("change", () => {
            this.colorMode = colorSelect.value as ColorMode;
            this.scene.setColorMode(this.colorMode);
            this.renderLegend();
        });
        bar.appendChild(colorSelect);

        const storeysBtn = el("button", "ifc-btn", "Storeys");
        storeysBtn.title = "Toggle visibility by storey / spatial part";
        storeysBtn.addEventListener("click", () => {
            this.classPanelEl.classList.add("ifc-hidden");
            this.storeyPanelEl.classList.toggle("ifc-hidden");
            storeysBtn.classList.toggle("ifc-btn-active", !this.storeyPanelEl.classList.contains("ifc-hidden"));
        });
        bar.appendChild(storeysBtn);

        const classesBtn = el("button", "ifc-btn", "Classes");
        classesBtn.title = "Toggle visibility by IFC class";
        classesBtn.addEventListener("click", () => {
            this.storeyPanelEl.classList.add("ifc-hidden");
            storeysBtn.classList.remove("ifc-btn-active");
            this.classPanelEl.classList.toggle("ifc-hidden");
            classesBtn.classList.toggle("ifc-btn-active", !this.classPanelEl.classList.contains("ifc-hidden"));
        });
        bar.appendChild(classesBtn);

        return bar;
    }

    private buildModelsDialog(): HTMLDivElement {
        const dlg = el("div", "ifc-models-dialog ifc-hidden");

        // Header with Tabs + Close
        const header = el("div", "ifc-models-header");
        const tabs = el("div", "ifc-tabs");
        this.tabModelsBtnEl.addEventListener("click", () => this.switchDialogTab("models"));
        this.tabNexusBtnEl.addEventListener("click", () => this.switchDialogTab("nexus"));
        tabs.appendChild(this.tabModelsBtnEl);
        tabs.appendChild(this.tabNexusBtnEl);

        const closeBtn = el("button", "ifc-inspector-close", "×");
        closeBtn.title = "Close dialog";
        closeBtn.addEventListener("click", () => this.openModelsDialog(false));

        header.appendChild(tabs);
        header.appendChild(closeBtn);
        dlg.appendChild(header);

        // --- Pane 1: Models & Load Progress ---
        const actions = el("div", "ifc-models-actions");
        const addFiles = el("button", "ifc-btn ifc-btn-primary", "+ Files");
        addFiles.addEventListener("click", () => this.multiFileInputEl.click());
        const addFolder = el("button", "ifc-btn ifc-btn-primary", "+ Folder");
        addFolder.addEventListener("click", () => this.folderInputEl.click());
        const syncBtn = el("button", "ifc-btn ifc-btn-nexus", "↻ Sync PBI");
        syncBtn.title = "Refresh models from Power BI connector table";
        syncBtn.addEventListener("click", () => this.syncPowerQueryModels(this.lastDataView, true));
        const loadAll = el("button", "ifc-btn", "Load All");
        loadAll.addEventListener("click", () => this.loadAllModels());
        const unloadAll = el("button", "ifc-btn", "Unload All");
        unloadAll.addEventListener("click", () => this.unloadAllModels());

        actions.appendChild(syncBtn);
        actions.appendChild(addFiles);
        actions.appendChild(addFolder);
        actions.appendChild(loadAll);
        actions.appendChild(unloadAll);

        this.modelsPaneEl.appendChild(actions);
        this.modelsPaneEl.appendChild(this.projectBannerEl);
        this.modelsPaneEl.appendChild(this.modelsSummaryEl);
        this.modelsPaneEl.appendChild(this.modelsListEl);

        // --- Pane 2: BIMcollab Nexus Documents Browser ---
        const form = el("div", "ifc-nexus-form");

        this.nexusTokenInputEl.type = "password";
        this.nexusTokenInputEl.placeholder = "Paste Bearer token (spaceGuid auto-detected)";
        this.nexusTokenInputEl.addEventListener("input", () => {
            const detected = extractSpaceGuidFromJwt(this.nexusTokenInputEl.value);
            if (detected) {
                this.nexusSpaceInputEl.value = detected;
            }
        });

        this.nexusSpaceInputEl.type = "text";
        this.nexusSpaceInputEl.placeholder = "Space GUID (auto-filled from JWT)";

        const connectRow = el("div", "ifc-nexus-row");
        connectRow.appendChild(this.nexusSpaceInputEl);
        const connectBtn = el("button", "ifc-btn ifc-btn-nexus", "Connect");
        connectBtn.addEventListener("click", () => void this.handleNexusConnect());
        connectRow.appendChild(connectBtn);

        this.nexusProjectSelectEl.addEventListener("change", () => void this.handleNexusProjectChange());
        const defaultOpt = el("option", undefined, "— Select Project —");
        defaultOpt.value = "";
        this.nexusProjectSelectEl.appendChild(defaultOpt);

        const filterRow = el("div", "ifc-nexus-row");
        this.nexusSearchInputEl.type = "text";
        this.nexusSearchInputEl.placeholder = "Filter .ifc / .ifczip files...";
        this.nexusSearchInputEl.addEventListener("input", () => this.renderNexusDocs());

        const selectAllBtn = el("button", "ifc-mini-btn ifc-fit-btn", "All");
        selectAllBtn.title = "Select all visible IFC files";
        selectAllBtn.addEventListener("click", () => {
            const filter = this.nexusSearchInputEl.value.trim().toLowerCase();
            for (const d of this.nexusDocs) {
                if (!filter || d.fileName.toLowerCase().includes(filter)) {
                    this.nexusSelectedDocIds.add(d.documentId);
                }
            }
            this.renderNexusDocs();
        });

        const clearSelBtn = el("button", "ifc-mini-btn ifc-fit-btn", "None");
        clearSelBtn.addEventListener("click", () => {
            this.nexusSelectedDocIds.clear();
            this.renderNexusDocs();
        });

        filterRow.appendChild(this.nexusSearchInputEl);
        filterRow.appendChild(selectAllBtn);
        filterRow.appendChild(clearSelBtn);

        form.appendChild(this.nexusTokenInputEl);
        form.appendChild(connectRow);
        form.appendChild(this.nexusStatusEl);
        form.appendChild(this.nexusProjectSelectEl);
        form.appendChild(filterRow);

        const footer = el("div", "ifc-nexus-footer");
        this.nexusLoadBtnEl.disabled = true;
        this.nexusLoadBtnEl.addEventListener("click", () => {
            const chosen = this.nexusDocs.filter((d) => this.nexusSelectedDocIds.has(d.documentId));
            this.enqueueBimcollabDocuments(chosen, this.getActiveNexusConfig());
        });
        footer.appendChild(this.nexusLoadBtnEl);

        this.nexusPaneEl.appendChild(form);
        this.nexusPaneEl.appendChild(this.nexusDocsListEl);
        this.nexusPaneEl.appendChild(footer);

        dlg.appendChild(this.modelsPaneEl);
        dlg.appendChild(this.nexusPaneEl);

        return dlg;
    }

    private switchDialogTab(tab: "models" | "nexus"): void {
        const isModels = tab === "models";
        this.modelsPaneEl.classList.toggle("ifc-hidden", !isModels);
        this.nexusPaneEl.classList.toggle("ifc-hidden", isModels);
        this.tabModelsBtnEl.classList.toggle("ifc-tab-active", isModels);
        this.tabNexusBtnEl.classList.toggle("ifc-tab-active", !isModels);
    }

    private openModelsDialog(open: boolean, tab?: "models" | "nexus"): void {
        this.modelsDialogEl.classList.toggle("ifc-hidden", !open);
        this.modelsBtnEl.classList.toggle("ifc-btn-active", open);
        if (open && tab) {
            this.switchDialogTab(tab);
        }
    }

    private renderModelsList(): void {
        this.modelsListEl.replaceChildren();
        this.modelRowDoms.clear();

        if (this.managedModels.length === 0) {
            const empty = el(
                "div",
                "ifc-models-empty",
                "No IFC models added yet. Use + Files, + Folder, BIMcollab Nexus, or drag & drop."
            );
            this.modelsListEl.appendChild(empty);
            return;
        }

        for (const model of this.managedModels) {
            const card = el("div", "ifc-model-card");

            const top = el("div", "ifc-model-top");
            const nameWrap = el("div", "ifc-model-name-wrap");
            const nameEl = el("div", "ifc-model-name", model.name);
            nameEl.title = model.relativePath;
            nameWrap.appendChild(nameEl);

            const statusBadge = el("span", "ifc-status-badge", "");
            top.appendChild(nameWrap);
            top.appendChild(statusBadge);
            card.appendChild(top);

            const progressWrap = el("div", "ifc-model-progress-wrap");
            const track = el("div", "ifc-progress-track");
            const progressBar = el("div", "ifc-progress-bar");
            track.appendChild(progressBar);
            const progressMsg = el("div", "ifc-model-progress-msg", "");
            progressWrap.appendChild(track);
            progressWrap.appendChild(progressMsg);
            card.appendChild(progressWrap);

            const metricsRow = el("div", "ifc-model-metrics");
            card.appendChild(metricsRow);

            const rtcRow = el("div", "ifc-model-rtc ifc-hidden");
            card.appendChild(rtcRow);

            const ctrlRow = el("div", "ifc-model-controls");

            const hideBtn = el("button", "ifc-mini-btn", "Hide");
            hideBtn.addEventListener("click", () => this.toggleModelVisibility(model));

            const loadBtn = el("button", "ifc-mini-btn", "Unload");
            loadBtn.addEventListener("click", () => {
                if (model.status === "loaded") {
                    this.unloadSingleModel(model);
                } else if (model.status === "unloaded" || model.status === "error") {
                    this.reloadSingleModel(model);
                }
            });

            const fitBtn = el("button", "ifc-mini-btn", "Zoom");
            fitBtn.title = "Fit camera to this model";
            fitBtn.addEventListener("click", () => this.scene.fitToModel("iso", model.id));

            const removeBtn = el("button", "ifc-mini-btn ifc-mini-danger", "Remove");
            removeBtn.addEventListener("click", () => this.removeSingleModel(model));

            ctrlRow.appendChild(hideBtn);
            ctrlRow.appendChild(loadBtn);
            ctrlRow.appendChild(fitBtn);
            ctrlRow.appendChild(removeBtn);
            card.appendChild(ctrlRow);

            this.modelsListEl.appendChild(card);
            this.modelRowDoms.set(model.id, {
                card,
                statusBadge,
                progressWrap,
                progressBar,
                progressMsg,
                metricsRow,
                rtcRow,
                hideBtn,
                loadBtn,
                fitBtn
            });

            this.updateModelRowDom(model);
        }
    }

    private updateModelRowDom(model: ManagedModel): void {
        const dom = this.modelRowDoms.get(model.id);
        if (!dom) return;

        dom.statusBadge.className = `ifc-status-badge ifc-status-${model.status}`;
        if (model.status === "loading") {
            dom.statusBadge.textContent = `${model.progressPercent}%`;
        } else if (model.status === "loaded") {
            dom.statusBadge.textContent = model.visible ? "Loaded" : "Hidden";
        } else if (model.status === "queued") {
            dom.statusBadge.textContent = "Queued";
        } else if (model.status === "unloaded") {
            dom.statusBadge.textContent = "Unloaded";
        } else {
            dom.statusBadge.textContent = "Error";
        }

        const showProgress = model.status === "loading" || model.status === "queued" || model.status === "error";
        dom.progressWrap.classList.toggle("ifc-hidden", !showProgress);
        dom.progressBar.style.width = `${Math.max(0, Math.min(100, model.progressPercent))}%`;
        dom.progressMsg.textContent = model.progressMessage;
        dom.progressMsg.classList.toggle("ifc-text-error", model.status === "error");

        const parts: string[] = [];
        if (model.source === "bimcollab") parts.push("Nexus");
        if (model.source === "powerquery") parts.push(model.projectName || "Power BI");
        parts.push(formatBytes(model.fileSizeBytes));
        if (model.elementCount > 0 || model.status === "loaded") {
            parts.push(`${model.elementCount.toLocaleString()} elems`);
        }
        if (model.loadTimeMs !== null) {
            parts.push(formatDuration(model.loadTimeMs));
        }
        if (model.schema) {
            parts.push(model.schema);
        }
        dom.metricsRow.textContent = parts.join("  •  ");

        // Coordinate / RTC & Alignment/Grid diagnostics line
        if (model.rtcSummary) {
            const extras: string[] = [model.rtcSummary];
            if (model.alignmentSegments && model.alignmentSegments > 0) {
                extras.push(`Alignment (${model.alignmentSegments} segs)`);
            }
            if (model.gridSegments && model.gridSegments > 0) {
                extras.push(`Grid (${model.gridSegments} axes)`);
            }
            dom.rtcRow.textContent = extras.join("  •  ");
            dom.rtcRow.classList.remove("ifc-hidden");
        } else {
            dom.rtcRow.classList.add("ifc-hidden");
        }

        const isLoaded = model.status === "loaded";
        const isBusy = model.status === "loading" || model.status === "queued";

        dom.hideBtn.textContent = model.visible ? "Hide" : "Unhide";
        dom.hideBtn.disabled = !isLoaded;
        dom.hideBtn.classList.toggle("ifc-mini-active", isLoaded && !model.visible);

        dom.loadBtn.textContent = isLoaded ? "Unload" : "Load";
        dom.loadBtn.disabled = isBusy;

        dom.fitBtn.disabled = !isLoaded;
    }

    private updateAggregateMetrics(): void {
        const totalModels = this.managedModels.length;
        const loadedModels = this.managedModels.filter((m) => m.status === "loaded");
        const visibleCount = loadedModels.filter((m) => m.visible).length;
        const totalSize = this.managedModels.reduce((acc, m) => acc + m.fileSizeBytes, 0);
        const loadedElems = loadedModels.reduce((acc, m) => acc + m.elementCount, 0);
        const loadedTris = loadedModels.reduce((acc, m) => acc + m.triangleCount, 0);
        const totalLoadMs = loadedModels.reduce((acc, m) => acc + (m.loadTimeMs ?? 0), 0);

        this.modelsBtnEl.textContent = `Models (${loadedModels.length}/${totalModels})`;
        this.tabModelsBtnEl.textContent = `Models (${loadedModels.length}/${totalModels})`;

        this.modelsSummaryEl.replaceChildren();
        const summaryItems: Array<[string, string]> = [
            ["Loaded", `${loadedModels.length}/${totalModels} (${visibleCount} vis)`],
            ["Elements", loadedElems.toLocaleString()],
            ["Size", formatBytes(totalSize)],
            ["Load Time", formatDuration(totalLoadMs)]
        ];
        for (const [k, v] of summaryItems) {
            const pill = el("div", "ifc-summary-pill");
            pill.appendChild(el("span", "ifc-summary-key", k));
            pill.appendChild(el("span", "ifc-summary-val", v));
            this.modelsSummaryEl.appendChild(pill);
        }

        if (totalModels === 0) {
            this.statsBadgeEl.classList.add("ifc-hidden");
            return;
        }
        const badgeParts = [
            `${loadedModels.length}/${totalModels} models`,
            `${loadedElems.toLocaleString()} elements`,
            `${loadedTris.toLocaleString()} tris`,
            formatBytes(totalSize),
            formatDuration(totalLoadMs)
        ];
        if (this.currentBindings.length > 0) {
            badgeParts.push(`PBI: ${this.lastMatchedPbi} matched`);
        }
        this.statsBadgeEl.textContent = badgeParts.join("  •  ");
        this.statsBadgeEl.classList.remove("ifc-hidden");
    }

    private buildSectionSlider(): HTMLDivElement {
        const wrap = el("div", "ifc-section-bar ifc-hidden");
        const label = el("span", "ifc-section-label", "Cut Height");
        const slider = el("input", "ifc-section-slider");
        slider.type = "range";
        slider.min = "5";
        slider.max = "100";
        slider.value = "100";
        const pctLabel = el("span", "ifc-section-pct", "100%");

        slider.addEventListener("input", () => {
            const val = Number(slider.value);
            pctLabel.textContent = `${val}%`;
            this.scene.setSectionCut(true, val / 100);
        });

        wrap.appendChild(label);
        wrap.appendChild(slider);
        wrap.appendChild(pctLabel);
        return wrap;
    }

    private buildEmptyState(): HTMLDivElement {
        const wrap = el("div", "ifc-empty-state");
        const card = el("div", "ifc-empty-card");

        const badge = el("div", "ifc-empty-badge", "IFC-LITE RUST/WASM + THREE.JS");
        const title = el("div", "ifc-empty-title", "Load Local or BIMcollab Nexus IFC Models");
        const sub = el(
            "div",
            "ifc-empty-sub",
            "Select multiple .ifc / .ifczip files, pick an entire folder, connect directly to BIMcollab Nexus, or drag & drop here."
        );

        const actions = el("div", "ifc-empty-actions");
        const openFilesBtn = el("button", "ifc-btn ifc-btn-primary ifc-btn-lg", "Select IFC / IFCZIP");
        openFilesBtn.addEventListener("click", () => this.multiFileInputEl.click());

        const openFolderBtn = el("button", "ifc-btn ifc-btn-primary ifc-btn-lg", "Select Folder");
        openFolderBtn.addEventListener("click", () => this.folderInputEl.click());

        const nexusBtn = el("button", "ifc-btn ifc-btn-nexus ifc-btn-lg", "BIMcollab Nexus");
        nexusBtn.addEventListener("click", () => {
            this.emptyStateEl.classList.add("ifc-hidden");
            this.openModelsDialog(true, "nexus");
        });

        const demoBtn = el("button", "ifc-btn ifc-btn-lg", "Demo Pavilion");
        demoBtn.addEventListener("click", () => this.enqueueDemoModel());

        actions.appendChild(openFilesBtn);
        actions.appendChild(openFolderBtn);
        actions.appendChild(nexusBtn);
        actions.appendChild(demoBtn);

        const hint = el(
            "div",
            "ifc-empty-hint",
            "Tip: Bind GlobalId, ExpressId, or IfcType to the Element ID field well to cross-filter & color-code federated models from Power BI."
        );

        card.appendChild(badge);
        card.appendChild(title);
        card.appendChild(sub);
        card.appendChild(actions);
        card.appendChild(hint);
        wrap.appendChild(card);
        return wrap;
    }

    private buildDropOverlay(): HTMLDivElement {
        const overlay = el("div", "ifc-drop-overlay ifc-hidden");
        const box = el("div", "ifc-drop-box", "Drop .ifc / .ifczip files or folders to load locally");
        overlay.appendChild(box);
        return overlay;
    }

    private wireDragAndDrop(): void {
        let dragDepth = 0;

        this.rootEl.addEventListener("dragenter", (e) => {
            e.preventDefault();
            dragDepth++;
            this.dropOverlayEl.classList.remove("ifc-hidden");
        });

        this.rootEl.addEventListener("dragover", (e) => {
            e.preventDefault();
        });

        this.rootEl.addEventListener("dragleave", (e) => {
            e.preventDefault();
            dragDepth = Math.max(0, dragDepth - 1);
            if (dragDepth === 0) {
                this.dropOverlayEl.classList.add("ifc-hidden");
            }
        });

        this.rootEl.addEventListener("drop", (e) => {
            e.preventDefault();
            dragDepth = 0;
            this.dropOverlayEl.classList.add("ifc-hidden");
            void this.handleDropEvent(e);
        });
    }

    private async handleDropEvent(e: DragEvent): Promise<void> {
        const dt = e.dataTransfer;
        if (!dt) return;

        const items = dt.items ? Array.from(dt.items) : [];
        const entries: FsEntryLike[] = [];
        for (const item of items) {
            const getEntry = (item as DataTransferItem & { webkitGetAsEntry?: () => FsEntryLike | null }).webkitGetAsEntry;
            if (typeof getEntry === "function") {
                const entry = getEntry.call(item);
                if (entry) entries.push(entry);
            }
        }

        if (entries.length > 0) {
            const collected: File[] = [];
            for (const entry of entries) {
                await this.collectFilesFromEntry(entry, collected);
            }
            if (collected.length > 0) {
                this.enqueueFiles(collected);
                return;
            }
        }

        const files = dt.files ? Array.from(dt.files) : [];
        if (files.length > 0) {
            this.enqueueFiles(files);
        }
    }

    private async collectFilesFromEntry(entry: FsEntryLike, out: File[]): Promise<void> {
        if (entry.isFile && entry.file) {
            const file = await new Promise<File | null>((resolve) => {
                entry.file!(
                    (f) => resolve(f),
                    () => resolve(null)
                );
            });
            if (file && isIfcFileName(file.name)) {
                out.push(file);
            }
            return;
        }
        if (entry.isDirectory && entry.createReader) {
            const reader = entry.createReader();
            const readAll = async (): Promise<FsEntryLike[]> => {
                const all: FsEntryLike[] = [];
                while (true) {
                    const batch = await new Promise<FsEntryLike[]>((resolve) => {
                        reader.readEntries(
                            (res) => resolve(res),
                            () => resolve([])
                        );
                    });
                    if (batch.length === 0) break;
                    all.push(...batch);
                }
                return all;
            };
            const children = await readAll();
            for (const child of children) {
                await this.collectFilesFromEntry(child, out);
            }
        }
    }

    private rebuildClassPanel(): void {
        this.classPanelEl.replaceChildren();
        const header = el("div", "ifc-panel-header", "IFC Classes");
        this.classPanelEl.appendChild(header);

        const list = this.scene.getClassList();
        const body = el("div", "ifc-class-list");
        for (const item of list) {
            const row = el("label", "ifc-class-row");
            const cb = el("input");
            cb.type = "checkbox";
            cb.checked = item.visible;
            cb.addEventListener("change", () => {
                this.scene.toggleClassVisibility(item.ifcType);
            });
            const nameSpan = el("span", "ifc-class-name", item.ifcType);
            const countSpan = el("span", "ifc-class-count", String(item.count));
            row.appendChild(cb);
            row.appendChild(nameSpan);
            row.appendChild(countSpan);
            body.appendChild(row);
        }
        this.classPanelEl.appendChild(body);
    }

    private rebuildStoreyPanel(): void {
        this.storeyPanelEl.replaceChildren();
        const header = el("div", "ifc-panel-header", "Storeys & Spatial Parts");
        this.storeyPanelEl.appendChild(header);

        const list = this.scene.getStoreyList();
        const body = el("div", "ifc-class-list");
        for (const item of list) {
            const row = el("label", "ifc-class-row");
            const cb = el("input");
            cb.type = "checkbox";
            cb.checked = item.visible;
            cb.addEventListener("change", () => {
                this.scene.toggleStoreyVisibility(item.storey);
            });
            const nameSpan = el("span", "ifc-class-name", item.storey);
            nameSpan.title = item.storey;
            const countSpan = el("span", "ifc-class-count", String(item.count));
            row.appendChild(cb);
            row.appendChild(nameSpan);
            row.appendChild(countSpan);
            body.appendChild(row);
        }
        this.storeyPanelEl.appendChild(body);
    }

    private renderInspector(info: SelectedElementInfo): void {
        this.inspectorEl.replaceChildren();

        const header = el("div", "ifc-inspector-header");
        const title = el("div", "ifc-inspector-title", info.meta?.name || info.ifcType);
        const closeBtn = el("button", "ifc-inspector-close", "×");
        closeBtn.addEventListener("click", () => {
            this.inspectorEl.classList.add("ifc-hidden");
            this.scene.clearSelection();
            void this.selectionManager.clear();
        });
        header.appendChild(title);
        header.appendChild(closeBtn);
        this.inspectorEl.appendChild(header);

        // Quick Isolate / Hide / Show All element actions
        const actionRow = el("div", "ifc-inspector-actions");
        const isolateBtn = el("button", "ifc-mini-btn", "Isolate");
        isolateBtn.addEventListener("click", () => this.scene.isolateSelected());
        const hideBtn = el("button", "ifc-mini-btn", "Hide");
        hideBtn.addEventListener("click", () => {
            this.scene.hideSelected();
            this.inspectorEl.classList.add("ifc-hidden");
        });
        const showAllBtn = el("button", "ifc-mini-btn", "Show All");
        showAllBtn.addEventListener("click", () => this.scene.resetElementVisibility());
        actionRow.appendChild(isolateBtn);
        actionRow.appendChild(hideBtn);
        actionRow.appendChild(showAllBtn);
        this.inspectorEl.appendChild(actionRow);

        const scrollBody = el("div", "ifc-inspector-scroll");

        const rows: Array<[string, string | undefined]> = [
            ["Model", info.modelName],
            ["IFC Type", info.ifcType],
            ["Express ID", `#${info.expressId}`],
            ["GlobalId", info.meta?.globalId],
            ["Spatial", info.meta?.storey],
            ["Object Type", info.meta?.objectType],
            ["Tag", info.meta?.tag]
        ];

        if (info.pbi) {
            rows.push(["PBI Key", info.pbi.key]);
            if (info.pbi.category) rows.push(["PBI Category", info.pbi.category]);
            if (info.pbi.measure !== undefined) rows.push(["PBI Measure", info.pbi.measure.toLocaleString()]);
        }

        const table = el("div", "ifc-inspector-rows");
        for (const [k, v] of rows) {
            if (!v) continue;
            const row = el("div", "ifc-inspector-row");
            row.appendChild(el("span", "ifc-inspector-key", k));
            const valEl = el("span", "ifc-inspector-val", v);
            valEl.title = v;
            row.appendChild(valEl);
            table.appendChild(row);
        }
        scrollBody.appendChild(table);

        // On-demand Property Sets (Pset_*) & Quantities (Qto_*)
        const model = this.managedModels.find((m) => m.id === info.modelId);
        if (model?.unwrappedIfcBytes) {
            try {
                const groups = extractElementPropertiesOnDemand(model.unwrappedIfcBytes, info.expressId);
                for (const grp of groups) {
                    const psetWrap = el("div", "ifc-pset-group");
                    psetWrap.appendChild(el("div", "ifc-pset-title", grp.setName));
                    for (const item of grp.items) {
                        const prow = el("div", "ifc-inspector-row");
                        const pk = el("span", "ifc-inspector-key", item.name);
                        pk.title = item.name;
                        const pv = el("span", "ifc-inspector-val", item.value);
                        pv.title = item.value;
                        prow.appendChild(pk);
                        prow.appendChild(pv);
                        psetWrap.appendChild(prow);
                    }
                    scrollBody.appendChild(psetWrap);
                }
            } catch {
                // Non-fatal: keep base attributes visible
            }
        }

        this.inspectorEl.appendChild(scrollBody);
        this.inspectorEl.classList.remove("ifc-hidden");
    }

    private maybeAutoFocusMatchedPbi(): void {
        if (!this.autoFocusOn || this.lastMatchedPbi <= 0) return;
        const totalElems = this.scene.getTotalElementCount();
        // Only auto-focus when the Power BI filter narrows down to a subset (or single selection)
        if (totalElems > 0 && this.lastMatchedPbi >= totalElems) return;

        const sig = `${this.lastMatchedPbi}:${this.currentBindings.slice(0, 5).map((b) => b.key).join(",")}`;
        if (sig === this.lastPbiFocusSig) return;
        this.lastPbiFocusSig = sig;
        this.scene.fitToMatchedPbi();
    }

    private renderLegend(): void {
        this.legendEl.replaceChildren();
        const info = this.scene.getPbiLegendInfo();
        if (info.mode === "none") {
            this.legendEl.classList.add("ifc-hidden");
            return;
        }

        if (info.mode === "heatmap" && info.min !== undefined && info.max !== undefined) {
            this.legendEl.appendChild(el("div", "ifc-legend-title", this.activeMeasureLabel));
            this.legendEl.appendChild(el("div", "ifc-legend-ramp"));
            const labels = el("div", "ifc-legend-minmax");
            labels.appendChild(el("span", undefined, info.min.toLocaleString()));
            labels.appendChild(el("span", undefined, info.max.toLocaleString()));
            this.legendEl.appendChild(labels);
            this.legendEl.classList.remove("ifc-hidden");
            return;
        }

        if (info.mode === "category" && info.categories && info.categories.length > 0) {
            this.legendEl.appendChild(el("div", "ifc-legend-title", "PBI Categories"));
            const list = el("div", "ifc-legend-cats");
            for (const c of info.categories) {
                const row = el("div", "ifc-legend-cat-row");
                const dot = el("span", "ifc-legend-dot");
                dot.style.background = c.colorHex;
                const lbl = el("span", "ifc-legend-cat-name", c.name);
                lbl.title = c.name;
                row.appendChild(dot);
                row.appendChild(lbl);
                list.appendChild(row);
            }
            this.legendEl.appendChild(list);
            this.legendEl.classList.remove("ifc-hidden");
        }
    }

    private showToast(msg: string, isError = false): void {
        this.statsBadgeEl.textContent = msg;
        this.statsBadgeEl.classList.remove("ifc-hidden");
        if (isError) {
            this.statsBadgeEl.classList.add("ifc-stats-error");
            setTimeout(() => {
                this.statsBadgeEl.classList.remove("ifc-stats-error");
                this.updateAggregateMetrics();
            }, 5000);
        }
    }
}
