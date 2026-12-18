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
import { extractElementPropertiesOnDemand, extractStepMetadata, uuidToIfcGuid } from "./stepMetadata";
import {
    CameraBookmarkState,
    ColorMode,
    HoverElementInfo,
    IfcScene,
    MeasurementResult,
    PbiElementBinding,
    QaColorScheme,
    SectionAxis,
    SelectedElementInfo
} from "./ifcScene";
import { BcfTopic, parseBcfArchive } from "./bcfParser";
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
import {
    buildSampleQaJson,
    exportQaReportToCsv,
    exportQaReportToJson,
    ModelQaInput,
    NormalizedQaRuleSet,
    parseQaRuleSetJson,
    QaReport,
    runQaValidation,
    SOM_ISSUE_LABELS
} from "./qaValidator";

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
    private focusBtnEl: HTMLButtonElement;
    private measureBtnEl: HTMLButtonElement;
    private searchBtnEl: HTMLButtonElement;
    private viewsBtnEl: HTMLButtonElement;
    private qaBtnEl: HTMLButtonElement;
    private colorSelectEl: HTMLSelectElement;
    private dropOverlayEl: HTMLDivElement;
    private emptyStateEl: HTMLDivElement;
    private statsBadgeEl: HTMLDivElement;
    private legendEl: HTMLDivElement;
    private tooltipEl: HTMLDivElement;
    private measureBarEl: HTMLDivElement;
    private measureReadoutEl: HTMLSpanElement;
    private inspectorEl: HTMLDivElement;
    private classPanelEl: HTMLDivElement;
    private storeyPanelEl: HTMLDivElement;
    private searchPanelEl: HTMLDivElement;
    private searchInputEl: HTMLInputElement;
    private searchResultsEl: HTMLDivElement;
    private viewsPanelEl: HTMLDivElement;
    private viewNameInputEl: HTMLInputElement;
    private viewsListEl: HTMLDivElement;
    private bcfListEl: HTMLDivElement;
    private qaPanelEl: HTMLDivElement;
    private sectionSliderWrapEl: HTMLDivElement;

    // Multi-file / folder / QA JSON / BCF inputs
    private multiFileInputEl: HTMLInputElement;
    private folderInputEl: HTMLInputElement;
    private qaJsonInputEl: HTMLInputElement;
    private bcfInputEl: HTMLInputElement;

    // Bookmarks & BCF state
    private savedViews: Array<{ id: string; name: string; state: CameraBookmarkState }> = [];
    private bcfTopics: BcfTopic[] = [];
    private activeBcfGuid: string | null = null;

    // QA Panel DOM & state
    private qaRuleBannerEl: HTMLDivElement;
    private qaSummaryEl: HTMLDivElement;
    private qaActionsRowEl: HTMLDivElement;
    private qaColorRowEl: HTMLDivElement;
    private qaColorBtnEl: HTMLButtonElement;
    private qaModelsEl: HTMLDivElement;
    private qaCodesEl: HTMLDivElement;
    private qaSearchInputEl: HTMLInputElement;
    private qaSeveritySelectEl: HTMLSelectElement;
    private qaIssuesListEl: HTMLDivElement;
    private qaRuleSet: NormalizedQaRuleSet | null = null;
    private qaReport: QaReport | null = null;
    private qaFilterModelId = "all";
    private qaFilterCode = 0; // 0 = all codes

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
    private selectionIdByGuid = new Map<string, ISelectionId>();
    private lastDataView: DataView | undefined;
    private activePqProjects: string[] = [];
    private hasAutoOpenedPqDialog = false;
    private loadedPqFingerprints = new Map<string, string>();
    private lastMatchedPbi = 0;

    private xRayOn = false;
    private wireframeOn = false;
    private sectionOn = false;
    private measureOn = false;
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

        // Root container (focusable for viewport keyboard shortcuts)
        this.rootEl = el("div", "ifc-root");
        this.rootEl.tabIndex = 0;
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

        // Hidden QA rulebook JSON picker (.json / .SOMjson)
        this.qaJsonInputEl = el("input", "ifc-hidden-input");
        this.qaJsonInputEl.type = "file";
        this.qaJsonInputEl.accept = ".json,.SOMjson,.somjson,.JSON";
        this.qaJsonInputEl.addEventListener("change", () => {
            const file = this.qaJsonInputEl.files?.[0];
            if (file) {
                void this.handleQaJsonFile(file);
                this.qaJsonInputEl.value = "";
            }
        });
        this.rootEl.appendChild(this.qaJsonInputEl);

        // Hidden BCF / BCFZIP picker
        this.bcfInputEl = el("input", "ifc-hidden-input");
        this.bcfInputEl.type = "file";
        this.bcfInputEl.accept = ".bcf,.bcfzip,.BCF,.BCFZIP";
        this.bcfInputEl.addEventListener("change", () => {
            const file = this.bcfInputEl.files?.[0];
            if (file) {
                void this.handleBcfFile(file);
                this.bcfInputEl.value = "";
            }
        });
        this.rootEl.appendChild(this.bcfInputEl);

        // Build UI layers
        this.modelsBtnEl = el("button", "ifc-btn", "Models (0)");
        this.syncPbiBtnEl = el("button", "ifc-btn ifc-btn-nexus", "Sync PBI");
        this.focusBtnEl = el("button", "ifc-btn", "Focus");
        this.measureBtnEl = el("button", "ifc-btn", "Measure");
        this.searchBtnEl = el("button", "ifc-btn", "Search");
        this.viewsBtnEl = el("button", "ifc-btn", "Views");
        this.qaBtnEl = el("button", "ifc-btn", "QA Check");
        this.colorSelectEl = el("select", "ifc-select");
        this.toolbarEl = this.buildToolbar();
        this.sectionSliderWrapEl = this.buildSectionSlider();
        this.measureReadoutEl = el("span", "ifc-measure-readout", "Click 1st point on any 3D element...");
        this.measureBarEl = this.buildMeasureBar();
        this.tooltipEl = el("div", "ifc-tooltip ifc-hidden");
        this.classPanelEl = el("div", "ifc-class-panel ifc-hidden");
        this.storeyPanelEl = el("div", "ifc-class-panel ifc-hidden");
        this.searchInputEl = el("input", "ifc-input");
        this.searchResultsEl = el("div", "ifc-qa-issues");
        this.searchPanelEl = this.buildSearchPanel();
        this.viewNameInputEl = el("input", "ifc-input");
        this.viewsListEl = el("div", "ifc-views-list");
        this.bcfListEl = el("div", "ifc-views-list");
        this.viewsPanelEl = this.buildViewsPanel();
        this.qaRuleBannerEl = el("div", "ifc-qa-rule-banner", "Load a SOMtoolkit (.SOMjson), bSDD, or custom QA JSON rulebook to validate loaded IFCs.");
        this.qaSummaryEl = el("div", "ifc-models-summary ifc-hidden");
        this.qaActionsRowEl = el("div", "ifc-models-actions ifc-hidden");
        this.qaColorRowEl = el("div", "ifc-qa-color-row ifc-hidden");
        this.qaColorBtnEl = el("button", "ifc-mini-btn", "3D Color: QA");
        this.qaModelsEl = el("div", "ifc-qa-models ifc-hidden");
        this.qaCodesEl = el("div", "ifc-qa-codes ifc-hidden");
        this.qaSearchInputEl = el("input", "ifc-input");
        this.qaSeveritySelectEl = el("select", "ifc-select");
        this.qaIssuesListEl = el("div", "ifc-qa-issues");
        this.qaPanelEl = this.buildQaPanel();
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
        this.rootEl.appendChild(this.measureBarEl);
        this.rootEl.appendChild(this.modelsDialogEl);
        this.rootEl.appendChild(this.qaPanelEl);
        this.rootEl.appendChild(this.searchPanelEl);
        this.rootEl.appendChild(this.viewsPanelEl);
        this.rootEl.appendChild(this.classPanelEl);
        this.rootEl.appendChild(this.storeyPanelEl);
        this.rootEl.appendChild(this.inspectorEl);
        this.rootEl.appendChild(this.legendEl);
        this.rootEl.appendChild(this.statsBadgeEl);
        this.rootEl.appendChild(this.tooltipEl);
        this.rootEl.appendChild(this.emptyStateEl);
        this.rootEl.appendChild(this.dropOverlayEl);
        this.target.appendChild(this.rootEl);

        // Initialize 3D Three.js scene
        this.scene = new IfcScene(this.viewportEl);
        this.scene.setOnSelect((info) => this.handleElementSelected(info));
        this.scene.setOnHover((info) => this.handleElementHovered(info));
        this.scene.setOnContextMenu((info, x, y) => this.handleContextMenu(info, x, y));
        this.scene.setOnMeasure((res) => this.handleMeasureUpdate(res));

        // Drag-and-drop support for multiple .ifc/.ifczip files & folders
        this.wireDragAndDrop();

        // Viewport navigation keyboard shortcuts (C, Z/F, Shift+F, R/Home, Esc)
        this.rootEl.addEventListener("keydown", this.handleKeyDown);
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
        this.rootEl.removeEventListener("keydown", this.handleKeyDown);
        this.scene.dispose();
    }

    private handleKeyDown = (ev: KeyboardEvent): void => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
            ev.preventDefault();
            this.openSearchPanel(true);
            return;
        }
        const tag = (ev.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

        const key = ev.key.toLowerCase();
        if (key === "c") {
            ev.preventDefault();
            this.scene.centerOnTarget();
        } else if (key === "z" || (key === "f" && !ev.shiftKey)) {
            ev.preventDefault();
            this.scene.zoomToTarget();
        } else if (key === "f" && ev.shiftKey) {
            ev.preventDefault();
            this.toggleFocusMode();
        } else if (key === "m") {
            ev.preventDefault();
            this.toggleMeasureMode();
        } else if (key === "r" || key === "home") {
            ev.preventDefault();
            this.scene.fitToModel("iso");
        } else if (key === "escape") {
            ev.preventDefault();
            if (this.measureOn) {
                this.toggleMeasureMode(false);
                return;
            }
            this.scene.resetElementVisibility();
            this.scene.clearSelection();
            this.syncFocusButtonState();
            this.inspectorEl.classList.add("ifc-hidden");
            void this.selectionManager.clear();
        }
    };

    private toggleFocusMode(): void {
        this.scene.toggleFocusOnTarget();
        this.syncFocusButtonState();
    }

    private syncFocusButtonState(): void {
        this.focusBtnEl.classList.toggle("ifc-btn-active", this.scene.isFocusActive());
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

            // Cache SelectionId by both raw key and normalized 22-char IFC GlobalId
            // so 3D -> Table cross-filtering keeps working even after another visual filters DataView
            const tokens = key.split(/[,;|\s]+/).filter((t) => t.length > 0);
            for (const tok of tokens) {
                this.selectionIdByGuid.set(tok, selectionId);
                if (tok.length === 36 || tok.length === 32) {
                    const ifcGuid = uuidToIfcGuid(tok);
                    if (ifcGuid) {
                        this.selectionIdByGuid.set(ifcGuid, selectionId);
                    }
                }
            }

            bindings.push({
                key,
                category: categoryName,
                measure: measureVal,
                isHighlighted,
                selectionId
            });
        }

        const highlightedOnly = bindings.filter((b) => b.isHighlighted);
        return highlightedOnly.length > 0 ? highlightedOnly : bindings;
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

    private resolveSelectionId(info: SelectedElementInfo): ISelectionId | undefined {
        let selId = info.pbi?.selectionId as ISelectionId | undefined;
        if (!selId && info.meta?.globalId) {
            selId = this.selectionIdByGuid.get(info.meta.globalId);
        }
        if (!selId) {
            selId =
                this.selectionIdByGuid.get(String(info.expressId)) ??
                this.selectionIdByGuid.get(`#${info.expressId}`);
        }
        return selId;
    }

    private handleElementSelected(info: SelectedElementInfo | null): void {
        if (!info) {
            this.inspectorEl.classList.add("ifc-hidden");
            void this.selectionManager.clear();
            return;
        }

        const selId = this.resolveSelectionId(info);
        if (selId) {
            void this.selectionManager.select(selId, Boolean(info.multiSelect));
        } else if (this.selectionIdByGuid.size > 0) {
            void this.selectionManager.clear();
        }

        this.renderInspector(info, Boolean(selId));
    }

    private handleElementHovered(info: HoverElementInfo | null): void {
        if (!info) {
            this.tooltipEl.classList.add("ifc-hidden");
            return;
        }
        this.tooltipEl.replaceChildren();
        this.tooltipEl.appendChild(el("div", "ifc-tooltip-title", info.name));
        const subParts = [info.ifcType, `#${info.expressId}`];
        if (info.globalId) subParts.push(info.globalId);
        this.tooltipEl.appendChild(el("div", "ifc-tooltip-sub", subParts.join("  •  ")));

        const extraParts: string[] = [];
        if (info.pbi?.category) extraParts.push(info.pbi.category);
        if (info.pbi?.measure !== undefined) extraParts.push(`${this.activeMeasureLabel}: ${info.pbi.measure.toLocaleString()}`);
        if (info.qaStatus) extraParts.push(`QA: ${info.qaStatus.toUpperCase()}`);
        if (extraParts.length > 0) {
            this.tooltipEl.appendChild(el("div", "ifc-tooltip-extra", extraParts.join("  •  ")));
        }

        const rect = this.rootEl.getBoundingClientRect();
        const x = Math.min(rect.width - 230, Math.max(8, info.clientX - rect.left + 14));
        const y = Math.min(rect.height - 72, Math.max(54, info.clientY - rect.top + 14));
        this.tooltipEl.style.left = `${x}px`;
        this.tooltipEl.style.top = `${y}px`;
        this.tooltipEl.classList.remove("ifc-hidden");
    }

    private handleContextMenu(info: SelectedElementInfo | null, clientX: number, clientY: number): void {
        if (info) {
            const selId = this.resolveSelectionId(info);
            this.renderInspector(info, Boolean(selId));
            void this.selectionManager.showContextMenu(selId ?? {}, { x: clientX, y: clientY });
        } else {
            void this.selectionManager.showContextMenu({}, { x: clientX, y: clientY });
        }
    }

    private handleMeasureUpdate(res: MeasurementResult | null): void {
        if (!res) {
            this.measureReadoutEl.textContent = "Click 1st point on any 3D element...";
            return;
        }
        if (res.pendingFirstPoint) {
            this.measureReadoutEl.textContent = "Point 1 placed — click 2nd point to measure distance...";
            return;
        }
        this.measureReadoutEl.textContent =
            `#${res.count}  Dist: ${res.distance.toFixed(2)} m  •  ΔX: ${res.dx.toFixed(2)} m  ΔY: ${res.dy.toFixed(2)} m  ΔZ: ${res.dz.toFixed(2)} m`;
    }

    private toggleMeasureMode(force?: boolean): void {
        this.measureOn = force !== undefined ? force : !this.measureOn;
        this.measureBtnEl.classList.toggle("ifc-btn-active", this.measureOn);
        this.measureBarEl.classList.toggle("ifc-hidden", !this.measureOn);
        this.scene.setMeasureMode(this.measureOn);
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
        fitBtn.title = "Reset camera to fit all visible models (R / Home)";
        fitBtn.addEventListener("click", () => this.scene.fitToModel("iso"));
        bar.appendChild(fitBtn);

        const centerBtn = el("button", "ifc-btn", "Center");
        centerBtn.title = "Re-center orbit pivot on selected or PBI-matched element without changing zoom (C)";
        centerBtn.addEventListener("click", () => this.scene.centerOnTarget());
        bar.appendChild(centerBtn);

        const zoomToBtn = el("button", "ifc-btn", "Zoom To");
        zoomToBtn.title = "Smoothly zoom onto selected 3D element or matched Power BI elements (Z / F)";
        zoomToBtn.addEventListener("click", () => this.scene.zoomToTarget());
        bar.appendChild(zoomToBtn);

        this.focusBtnEl.title = "Isolate & zoom tightly onto selected or matched PBI element; click again to restore (Shift+F)";
        this.focusBtnEl.addEventListener("click", () => this.toggleFocusMode());
        bar.appendChild(this.focusBtnEl);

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
        sectionBtn.title = "Toggle X / Y / Z multi-axis section box";
        sectionBtn.addEventListener("click", () => {
            this.sectionOn = !this.sectionOn;
            sectionBtn.classList.toggle("ifc-btn-active", this.sectionOn);
            this.sectionSliderWrapEl.classList.toggle("ifc-hidden", !this.sectionOn);
            this.scene.setSectionCut(this.sectionOn);
        });
        bar.appendChild(sectionBtn);

        this.measureBtnEl.title = "Measure point-to-point 3D distance in meters (M)";
        this.measureBtnEl.addEventListener("click", () => this.toggleMeasureMode());
        bar.appendChild(this.measureBtnEl);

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

        const colorSelect = this.colorSelectEl;
        colorSelect.title = "Element coloring mode";
        const modes: Array<{ value: ColorMode; label: string }> = [
            { value: "ifc", label: "Color: IFC" },
            { value: "model", label: "Color: Model" },
            { value: "type", label: "Color: Type" },
            { value: "pbi", label: "Color: PBI Data" },
            { value: "qa", label: "Color: QA Status" }
        ];
        for (const m of modes) {
            const opt = el("option", undefined, m.label);
            opt.value = m.value;
            colorSelect.appendChild(opt);
        }
        colorSelect.addEventListener("change", () => {
            this.colorMode = colorSelect.value as ColorMode;
            this.scene.setColorMode(this.colorMode);
            this.qaColorBtnEl.classList.toggle("ifc-mini-active", this.colorMode === "qa");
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

        this.searchBtnEl.title = "Search elements by Name, GlobalId, Tag, or IfcType (Ctrl+K)";
        this.searchBtnEl.addEventListener("click", () => {
            const willOpen = this.searchPanelEl.classList.contains("ifc-hidden");
            this.openSearchPanel(willOpen);
        });
        bar.appendChild(this.searchBtnEl);

        this.viewsBtnEl.title = "Saved Camera Views & BCF / BCFZIP Viewpoints";
        this.viewsBtnEl.addEventListener("click", () => {
            const willOpen = this.viewsPanelEl.classList.contains("ifc-hidden");
            this.openViewsPanel(willOpen);
        });
        bar.appendChild(this.viewsBtnEl);

        this.qaBtnEl.title = "Run Model Quality Check (SOMtoolkit / bSDD / JSON) across loaded IFCs";
        this.qaBtnEl.addEventListener("click", () => {
            const willOpen = this.qaPanelEl.classList.contains("ifc-hidden");
            this.openQaPanel(willOpen);
        });
        bar.appendChild(this.qaBtnEl);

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

    // ------------------------------------------------------------------
    // Model Quality Assurance (SOMtoolkit / bSDD / Custom JSON) Panel
    // ------------------------------------------------------------------

    private openQaPanel(open: boolean): void {
        if (open) {
            this.classPanelEl.classList.add("ifc-hidden");
            this.storeyPanelEl.classList.add("ifc-hidden");
            this.searchPanelEl.classList.add("ifc-hidden");
            this.searchBtnEl.classList.remove("ifc-btn-active");
            this.viewsPanelEl.classList.add("ifc-hidden");
            this.viewsBtnEl.classList.remove("ifc-btn-active");
        }
        this.qaPanelEl.classList.toggle("ifc-hidden", !open);
        this.qaBtnEl.classList.toggle("ifc-btn-active", open);
    }

    private openSearchPanel(open: boolean): void {
        if (open) {
            this.classPanelEl.classList.add("ifc-hidden");
            this.storeyPanelEl.classList.add("ifc-hidden");
            this.qaPanelEl.classList.add("ifc-hidden");
            this.qaBtnEl.classList.remove("ifc-btn-active");
            this.viewsPanelEl.classList.add("ifc-hidden");
            this.viewsBtnEl.classList.remove("ifc-btn-active");
        }
        this.searchPanelEl.classList.toggle("ifc-hidden", !open);
        this.searchBtnEl.classList.toggle("ifc-btn-active", open);
        if (open) {
            setTimeout(() => this.searchInputEl.focus(), 20);
        }
    }

    private openViewsPanel(open: boolean): void {
        if (open) {
            this.classPanelEl.classList.add("ifc-hidden");
            this.storeyPanelEl.classList.add("ifc-hidden");
            this.qaPanelEl.classList.add("ifc-hidden");
            this.qaBtnEl.classList.remove("ifc-btn-active");
            this.searchPanelEl.classList.add("ifc-hidden");
            this.searchBtnEl.classList.remove("ifc-btn-active");
        }
        this.viewsPanelEl.classList.toggle("ifc-hidden", !open);
        this.viewsBtnEl.classList.toggle("ifc-btn-active", open);
    }

    private buildMeasureBar(): HTMLDivElement {
        const bar = el("div", "ifc-measure-bar ifc-hidden");
        bar.appendChild(el("span", "ifc-measure-badge", "MEASURE"));
        bar.appendChild(this.measureReadoutEl);
        const clearBtn = el("button", "ifc-mini-btn", "Clear");
        clearBtn.style.flex = "0 0 auto";
        clearBtn.addEventListener("click", () => this.scene.clearMeasurements());
        const doneBtn = el("button", "ifc-mini-btn", "Done");
        doneBtn.style.flex = "0 0 auto";
        doneBtn.addEventListener("click", () => this.toggleMeasureMode(false));
        bar.appendChild(clearBtn);
        bar.appendChild(doneBtn);
        return bar;
    }

    private buildSearchPanel(): HTMLDivElement {
        const panel = el("div", "ifc-qa-panel ifc-hidden");
        const header = el("div", "ifc-models-header");
        header.appendChild(el("div", "ifc-models-title", "Search Elements (Ctrl+K)"));
        const closeBtn = el("button", "ifc-inspector-close", "×");
        closeBtn.addEventListener("click", () => this.openSearchPanel(false));
        header.appendChild(closeBtn);
        panel.appendChild(header);

        const row = el("div", "ifc-qa-filter-row");
        this.searchInputEl.type = "text";
        this.searchInputEl.placeholder = "Search Name, GlobalId, Tag, IfcType, #ID...";
        this.searchInputEl.addEventListener("input", () => this.renderSearchResults());
        row.appendChild(this.searchInputEl);
        panel.appendChild(row);

        this.searchResultsEl.appendChild(
            el("div", "ifc-models-empty", "Type to search across all loaded IFC models.")
        );
        panel.appendChild(this.searchResultsEl);
        return panel;
    }

    private renderSearchResults(): void {
        this.searchResultsEl.replaceChildren();
        const q = this.searchInputEl.value.trim();
        if (!q) {
            this.searchResultsEl.appendChild(
                el("div", "ifc-models-empty", "Type to search across all loaded IFC models.")
            );
            return;
        }
        const matches = this.scene.searchElements(q, 150);
        if (matches.length === 0) {
            this.searchResultsEl.appendChild(el("div", "ifc-models-empty", "No matching elements found."));
            return;
        }
        for (const m of matches) {
            const card = el("div", "ifc-qa-issue-card");
            card.title = "Click to select & zoom to this element";
            card.addEventListener("click", () => {
                this.scene.selectAndZoomElement(m.modelId, m.expressId);
            });
            const top = el("div", "ifc-qa-issue-top");
            top.appendChild(el("span", "ifc-qa-badge-info", m.ifcType));
            top.appendChild(el("span", "ifc-qa-issue-elem", m.name));
            card.appendChild(top);
            const metaParts = [m.modelName, `#${m.expressId}`];
            if (m.globalId) metaParts.push(m.globalId);
            if (m.storey) metaParts.push(m.storey);
            card.appendChild(el("div", "ifc-qa-issue-meta", metaParts.join("  •  ")));
            this.searchResultsEl.appendChild(card);
        }
    }

    private buildViewsPanel(): HTMLDivElement {
        const panel = el("div", "ifc-qa-panel ifc-hidden");
        const header = el("div", "ifc-models-header");
        header.appendChild(el("div", "ifc-models-title", "Camera Views & BCF Viewpoints"));
        const closeBtn = el("button", "ifc-inspector-close", "×");
        closeBtn.addEventListener("click", () => this.openViewsPanel(false));
        header.appendChild(closeBtn);
        panel.appendChild(header);

        // Save current camera bookmark
        const saveRow = el("div", "ifc-qa-filter-row");
        this.viewNameInputEl.type = "text";
        this.viewNameInputEl.placeholder = "View name (e.g. Pier 3 South)...";
        const saveBtn = el("button", "ifc-btn ifc-btn-primary", "+ Save");
        saveBtn.addEventListener("click", () => {
            const label = this.viewNameInputEl.value.trim() || `View ${this.savedViews.length + 1}`;
            this.savedViews.push({
                id: `v_${Date.now()}_${this.savedViews.length}`,
                name: label,
                state: this.scene.getCameraState()
            });
            this.viewNameInputEl.value = "";
            this.renderSavedViews();
        });
        saveRow.appendChild(this.viewNameInputEl);
        saveRow.appendChild(saveBtn);
        panel.appendChild(saveRow);

        const viewsSec = el("div", "ifc-qa-codes");
        viewsSec.appendChild(el("div", "ifc-qa-section-label", "Saved Camera Bookmarks"));
        viewsSec.appendChild(this.viewsListEl);
        panel.appendChild(viewsSec);

        // BCF / BCFZIP import section
        const bcfActions = el("div", "ifc-models-actions");
        const loadBcfBtn = el("button", "ifc-btn ifc-btn-nexus", "Load .bcf / .bcfzip");
        loadBcfBtn.title = "Import BIMcollab / BCF issue viewpoints and show 3D pins";
        loadBcfBtn.addEventListener("click", () => this.bcfInputEl.click());
        const clearPinsBtn = el("button", "ifc-btn", "Clear Pins");
        clearPinsBtn.addEventListener("click", () => {
            this.bcfTopics = [];
            this.activeBcfGuid = null;
            this.scene.clearBcfPins();
            this.renderBcfTopics();
        });
        bcfActions.appendChild(loadBcfBtn);
        bcfActions.appendChild(clearPinsBtn);
        panel.appendChild(bcfActions);

        const bcfWrap = el("div", "ifc-qa-issues");
        bcfWrap.appendChild(el("div", "ifc-qa-section-label", "BCF Viewpoints"));
        bcfWrap.appendChild(this.bcfListEl);
        panel.appendChild(bcfWrap);

        this.renderSavedViews();
        this.renderBcfTopics();
        return panel;
    }

    private renderSavedViews(): void {
        this.viewsListEl.replaceChildren();
        if (this.savedViews.length === 0) {
            this.viewsListEl.appendChild(el("div", "ifc-models-empty", "No saved views yet."));
            return;
        }
        for (const v of this.savedViews) {
            const row = el("div", "ifc-view-row");
            const goBtn = el("button", "ifc-qa-model-row");
            goBtn.appendChild(el("span", "ifc-qa-model-name", v.name));
            goBtn.appendChild(el("span", "ifc-qa-model-stat", "Go"));
            goBtn.addEventListener("click", () => this.scene.setCameraState(v.state, true));

            const delBtn = el("button", "ifc-mini-btn ifc-mini-danger", "×");
            delBtn.style.flex = "0 0 24px";
            delBtn.addEventListener("click", () => {
                this.savedViews = this.savedViews.filter((item) => item.id !== v.id);
                this.renderSavedViews();
            });
            row.appendChild(goBtn);
            row.appendChild(delBtn);
            this.viewsListEl.appendChild(row);
        }
    }

    private async handleBcfFile(file: File): Promise<void> {
        try {
            const buf = await file.arrayBuffer();
            const topics = await parseBcfArchive(new Uint8Array(buf), this.sharedRtcOffset);
            this.bcfTopics = topics;
            this.activeBcfGuid = null;
            this.syncBcfPins();
            this.renderBcfTopics();
            this.openViewsPanel(true);
            this.showToast(`Loaded ${topics.length} BCF viewpoint${topics.length === 1 ? "" : "s"} from ${file.name}`);
        } catch (err) {
            this.showToast(`Failed to parse BCF archive: ${String(err)}`, true);
        }
    }

    private syncBcfPins(): void {
        const pins = this.bcfTopics
            .filter((t) => Boolean(t.pinPos))
            .map((t) => ({
                id: t.guid,
                pos: t.pinPos!,
                active: t.guid === this.activeBcfGuid
            }));
        this.scene.setBcfPins(pins);
    }

    private renderBcfTopics(): void {
        this.bcfListEl.replaceChildren();
        if (this.bcfTopics.length === 0) {
            this.bcfListEl.appendChild(
                el("div", "ifc-models-empty", "Load a .bcf or .bcfzip file to jump to BIMcollab viewpoints.")
            );
            return;
        }
        for (const t of this.bcfTopics) {
            const card = el(
                "div",
                `ifc-qa-issue-card ${this.activeBcfGuid === t.guid ? "ifc-qa-model-selected" : ""}`
            );
            card.addEventListener("click", () => {
                this.activeBcfGuid = t.guid;
                this.syncBcfPins();
                this.renderBcfTopics();
                if (t.camera) {
                    this.scene.setCameraState(t.camera, true);
                }
            });
            const top = el("div", "ifc-qa-issue-top");
            if (t.status) {
                top.appendChild(el("span", "ifc-qa-badge-info", t.status));
            }
            top.appendChild(el("span", "ifc-qa-issue-elem", t.title));
            card.appendChild(top);
            if (t.description) {
                card.appendChild(el("div", "ifc-qa-issue-msg", t.description.slice(0, 120)));
            }
            const metaParts = [t.camera ? "3D Viewpoint" : "No Camera"];
            if (t.priority) metaParts.push(t.priority);
            if (t.assignedTo) metaParts.push(t.assignedTo);
            card.appendChild(el("div", "ifc-qa-issue-meta", metaParts.join("  •  ")));
            this.bcfListEl.appendChild(card);
        }
    }

    private buildQaPanel(): HTMLDivElement {
        const panel = el("div", "ifc-qa-panel ifc-hidden");

        const header = el("div", "ifc-models-header");
        header.appendChild(el("div", "ifc-models-title", "Model QA Check (SOM / bSDD / JSON)"));
        const closeBtn = el("button", "ifc-inspector-close", "×");
        closeBtn.title = "Close QA panel";
        closeBtn.addEventListener("click", () => this.openQaPanel(false));
        header.appendChild(closeBtn);
        panel.appendChild(header);

        // Top controls: Load JSON | Run Check | Sample JSON
        const topControls = el("div", "ifc-models-actions");
        const loadJsonBtn = el("button", "ifc-btn ifc-btn-primary", "Load JSON");
        loadJsonBtn.title = "Load a SOMtoolkit (.SOMjson), bSDD JSON, or Custom QA JSON file";
        loadJsonBtn.addEventListener("click", () => this.qaJsonInputEl.click());

        const runBtn = el("button", "ifc-btn ifc-btn-nexus", "Run Check");
        runBtn.title = "Run QA check across all currently loaded IFC models";
        runBtn.addEventListener("click", () => this.executeQaCheck());

        const sampleBtn = el("button", "ifc-btn", "Sample JSON");
        sampleBtn.title = "Download a ready-to-edit sample QA rulebook JSON";
        sampleBtn.addEventListener("click", () => {
            this.downloadTextFile("sample_qa_rules.json", buildSampleQaJson(), "application/json");
        });

        topControls.appendChild(loadJsonBtn);
        topControls.appendChild(runBtn);
        topControls.appendChild(sampleBtn);
        panel.appendChild(topControls);

        panel.appendChild(this.qaRuleBannerEl);
        panel.appendChild(this.qaSummaryEl);

        // Action row (3D Color toggle + Export CSV/JSON)
        this.qaColorBtnEl.title = "Color 3D elements by QA status (Red=Fail, Amber=Warn, Green=Pass)";
        this.qaColorBtnEl.addEventListener("click", () => {
            const nextMode: ColorMode = this.colorMode === "qa" ? "ifc" : "qa";
            this.colorMode = nextMode;
            this.colorSelectEl.value = nextMode;
            this.scene.setColorMode(nextMode);
            this.qaColorBtnEl.classList.toggle("ifc-mini-active", nextMode === "qa");
            this.renderLegend();
        });

        const exportCsvBtn = el("button", "ifc-mini-btn", "Export CSV");
        exportCsvBtn.title = "Download full QA error report as CSV (for Excel / Power BI)";
        exportCsvBtn.addEventListener("click", () => {
            if (!this.qaReport) return;
            this.downloadTextFile("ifc_qa_report.csv", exportQaReportToCsv(this.qaReport), "text/csv;charset=utf-8");
        });

        const exportJsonBtn = el("button", "ifc-mini-btn", "Export JSON");
        exportJsonBtn.title = "Download full QA error report as JSON";
        exportJsonBtn.addEventListener("click", () => {
            if (!this.qaReport) return;
            this.downloadTextFile("ifc_qa_report.json", exportQaReportToJson(this.qaReport), "application/json");
        });

        this.qaActionsRowEl.appendChild(this.qaColorBtnEl);
        this.qaActionsRowEl.appendChild(exportCsvBtn);
        this.qaActionsRowEl.appendChild(exportJsonBtn);
        panel.appendChild(this.qaActionsRowEl);

        // Customizable QA Color Scheme & Swatches (By Status vs By Error Code)
        const schemeSel = el("select", "ifc-select");
        schemeSel.title = "Color 3D elements by Pass/Fail status or by SOM Error Code (#1-#13)";
        const schemeOpts: Array<[QaColorScheme, string]> = [
            ["status", "By Status"],
            ["code", "By Code"]
        ];
        for (const [val, lbl] of schemeOpts) {
            const opt = el("option", undefined, lbl);
            opt.value = val;
            schemeSel.appendChild(opt);
        }
        schemeSel.addEventListener("change", () => {
            this.scene.setQaColorOptions(undefined, schemeSel.value as QaColorScheme);
            if (this.colorMode !== "qa") {
                this.colorMode = "qa";
                this.colorSelectEl.value = "qa";
                this.scene.setColorMode("qa");
                this.qaColorBtnEl.classList.add("ifc-mini-active");
            }
            this.renderLegend();
        });
        this.qaColorRowEl.appendChild(schemeSel);

        const swatches: Array<{ key: "fail" | "warning" | "pass" | "unchecked"; label: string; def: string }> = [
            { key: "fail", label: "Fail", def: "#ef4444" },
            { key: "warning", label: "Warn", def: "#f59e0b" },
            { key: "pass", label: "Pass", def: "#22c55e" },
            { key: "unchecked", label: "Other", def: "#64748b" }
        ];
        for (const sw of swatches) {
            const lbl = el("label", "ifc-qa-swatch");
            const inp = el("input", "ifc-qa-color-input");
            inp.type = "color";
            inp.value = sw.def;
            inp.title = `Choose ${sw.label} color`;
            inp.addEventListener("input", () => {
                this.scene.setQaColorOptions({ [sw.key]: inp.value });
                if (this.colorMode !== "qa") {
                    this.colorMode = "qa";
                    this.colorSelectEl.value = "qa";
                    this.scene.setColorMode("qa");
                    this.qaColorBtnEl.classList.add("ifc-mini-active");
                }
                this.renderLegend();
            });
            lbl.appendChild(inp);
            lbl.appendChild(el("span", undefined, sw.label));
            this.qaColorRowEl.appendChild(lbl);
        }
        panel.appendChild(this.qaColorRowEl);

        // Always-visible Per-File Results section (above error details)
        panel.appendChild(this.qaModelsEl);

        // Clickable SOM Error Code breakdown strip (Code 1..13)
        panel.appendChild(this.qaCodesEl);

        // Filter bar (search + severity)
        const filterRow = el("div", "ifc-qa-filter-row");
        this.qaSearchInputEl.type = "text";
        this.qaSearchInputEl.placeholder = "Filter by element, GUID, Pset, code...";
        this.qaSearchInputEl.addEventListener("input", () => this.renderQaIssuesList());

        const sevOpts: Array<[string, string]> = [
            ["all", "All"],
            ["error", "Errors"],
            ["warning", "Warnings"]
        ];
        for (const [val, lbl] of sevOpts) {
            const opt = el("option", undefined, lbl);
            opt.value = val;
            this.qaSeveritySelectEl.appendChild(opt);
        }
        this.qaSeveritySelectEl.addEventListener("change", () => this.renderQaIssuesList());

        filterRow.appendChild(this.qaSearchInputEl);
        filterRow.appendChild(this.qaSeveritySelectEl);
        panel.appendChild(filterRow);

        panel.appendChild(this.qaIssuesListEl);
        return panel;
    }

    private async handleQaJsonFile(file: File): Promise<void> {
        try {
            const text = await file.text();
            this.qaRuleSet = parseQaRuleSetJson(text, file.name);
            this.qaRuleBannerEl.textContent = `${this.qaRuleSet.name}  •  ${this.qaRuleSet.format}  •  ${this.qaRuleSet.rules.length} rule${this.qaRuleSet.rules.length === 1 ? "" : "s"}`;
            this.qaRuleBannerEl.classList.remove("ifc-text-error");
            this.openQaPanel(true);
            this.executeQaCheck();
        } catch (err) {
            this.qaRuleBannerEl.textContent = `JSON Parse Error: ${String(err)}`;
            this.qaRuleBannerEl.classList.add("ifc-text-error");
        }
    }

    private executeQaCheck(): void {
        if (!this.qaRuleSet) {
            this.showToast("Load a SOMtoolkit / bSDD / QA JSON rule file first.", true);
            this.qaJsonInputEl.click();
            return;
        }

        const inputs: ModelQaInput[] = [];
        for (const m of this.managedModels) {
            if (m.status !== "loaded" || !m.unwrappedIfcBytes) continue;
            const snap = this.scene.getModelQaSnapshot(m.id);
            if (!snap) continue;
            inputs.push({
                modelId: m.id,
                modelName: m.name,
                ifcBytes: m.unwrappedIfcBytes,
                metadata: snap.metadata,
                expressIds: snap.expressIds
            });
        }

        if (inputs.length === 0) {
            this.qaRuleBannerEl.textContent = "No loaded IFC models to validate. Load one or more IFC files first.";
            this.qaRuleBannerEl.classList.add("ifc-text-error");
            return;
        }

        this.qaRuleBannerEl.classList.remove("ifc-text-error");
        this.qaFilterModelId = "all";
        this.qaFilterCode = 0;
        this.qaReport = runQaValidation(this.qaRuleSet, inputs);
        this.scene.setQaStatuses(this.qaReport.elementStatuses, this.qaReport.elementPrimaryCodes);

        // Automatically switch to QA 3D color mode so failing elements stand out immediately
        this.colorMode = "qa";
        this.colorSelectEl.value = "qa";
        this.scene.setColorMode("qa");
        this.qaColorBtnEl.classList.add("ifc-mini-active");
        this.renderLegend();

        this.renderQaReport();
    }

    private renderQaReport(): void {
        const report = this.qaReport;
        if (!report) return;

        this.qaRuleBannerEl.textContent =
            `${report.ruleSetName} (${report.ruleFormat}, ${report.ruleCount} rules)  •  ${report.durationMs} ms`;

        this.qaSummaryEl.replaceChildren();
        const pills: Array<[string, string, string?]> = [
            ["Pass Rate", `${report.passRate}%`, report.passRate >= 90 ? "ifc-qa-ok" : "ifc-qa-fail"],
            ["Checked", `${report.passedElements.toLocaleString()} / ${report.checkedElements.toLocaleString()}`],
            ["Errors", report.totalErrors.toLocaleString(), report.totalErrors > 0 ? "ifc-qa-fail" : "ifc-qa-ok"],
            ["Warnings", report.totalWarnings.toLocaleString(), report.totalWarnings > 0 ? "ifc-qa-warn" : undefined]
        ];
        for (const [k, v, cls] of pills) {
            const pill = el("div", "ifc-summary-pill");
            pill.appendChild(el("span", "ifc-summary-key", k));
            pill.appendChild(el("span", cls ? `ifc-summary-val ${cls}` : "ifc-summary-val", v));
            this.qaSummaryEl.appendChild(pill);
        }
        this.qaSummaryEl.classList.remove("ifc-hidden");
        this.qaActionsRowEl.classList.remove("ifc-hidden");
        this.qaColorRowEl.classList.remove("ifc-hidden");

        // Per-file breakdown (always visible above error details)
        this.qaModelsEl.replaceChildren();
        if (report.models.length > 0) {
            this.qaModelsEl.appendChild(el("div", "ifc-qa-section-label", "Results per File (click to filter)"));
            const allChip = el(
                "button",
                `ifc-qa-model-row ${this.qaFilterModelId === "all" ? "ifc-qa-model-selected" : ""}`
            );
            allChip.appendChild(el("span", "ifc-qa-model-name", `All Files (${report.models.length})`));
            allChip.appendChild(
                el(
                    "span",
                    `ifc-qa-model-stat ${report.totalErrors > 0 ? "ifc-qa-fail" : "ifc-qa-ok"}`,
                    `${report.passRate}% • ${report.totalErrors.toLocaleString()} err`
                )
            );
            allChip.addEventListener("click", () => {
                this.qaFilterModelId = "all";
                this.renderQaReport();
            });
            this.qaModelsEl.appendChild(allChip);

            for (const ms of report.models) {
                const row = el(
                    "button",
                    `ifc-qa-model-row ${this.qaFilterModelId === ms.modelId ? "ifc-qa-model-selected" : ""}`
                );
                const nameEl = el("span", "ifc-qa-model-name", ms.modelName);
                nameEl.title = `${ms.modelName}: ${ms.passedElements}/${ms.checkedElements} passed, ${ms.failedElements} failed`;
                const statCls = ms.errorCount > 0 ? "ifc-qa-fail" : ms.warningCount > 0 ? "ifc-qa-warn" : "ifc-qa-ok";
                const statEl = el(
                    "span",
                    `ifc-qa-model-stat ${statCls}`,
                    `${ms.passRate}% • ${ms.errorCount.toLocaleString()} err`
                );
                row.appendChild(nameEl);
                row.appendChild(statEl);
                row.addEventListener("click", () => {
                    this.qaFilterModelId = ms.modelId;
                    this.renderQaReport();
                });
                this.qaModelsEl.appendChild(row);
            }
            this.qaModelsEl.classList.remove("ifc-hidden");
        }

        // SOM-Toolkit Error Code breakdown strip (filtered by currently selected file)
        this.qaCodesEl.replaceChildren();
        const codeCounts = new Map<number, number>();
        for (const iss of report.issues) {
            if (this.qaFilterModelId !== "all" && iss.modelId !== this.qaFilterModelId) continue;
            codeCounts.set(iss.issueCode, (codeCounts.get(iss.issueCode) ?? 0) + 1);
        }
        if (codeCounts.size > 0) {
            this.qaCodesEl.appendChild(el("div", "ifc-qa-section-label", "Error Codes (SOM-Toolkit)"));
            const wrap = el("div", "ifc-qa-code-pills");
            const allCodeBtn = el(
                "button",
                `ifc-qa-code-pill ${this.qaFilterCode === 0 ? "ifc-qa-model-selected" : ""}`,
                "All"
            );
            allCodeBtn.addEventListener("click", () => {
                this.qaFilterCode = 0;
                this.renderQaReport();
            });
            wrap.appendChild(allCodeBtn);

            const sortedCodes = Array.from(codeCounts.entries()).sort((a, b) => a[0] - b[0]);
            for (const [code, cnt] of sortedCodes) {
                const meta = SOM_ISSUE_LABELS[code] ?? { codeName: `CODE_${code}`, shortLabel: `Code ${code}` };
                const pill = el(
                    "button",
                    `ifc-qa-code-pill ${this.qaFilterCode === code ? "ifc-qa-model-selected" : ""}`,
                    `#${code} ${meta.shortLabel} (${cnt.toLocaleString()})`
                );
                pill.title = `Code ${code}: ${meta.codeName}`;
                pill.addEventListener("click", () => {
                    this.qaFilterCode = this.qaFilterCode === code ? 0 : code;
                    this.renderQaReport();
                });
                wrap.appendChild(pill);
            }
            this.qaCodesEl.appendChild(wrap);
            this.qaCodesEl.classList.remove("ifc-hidden");
        } else {
            this.qaCodesEl.classList.add("ifc-hidden");
        }

        this.renderQaIssuesList();
    }

    private renderQaIssuesList(): void {
        this.qaIssuesListEl.replaceChildren();
        const report = this.qaReport;
        if (!report) {
            this.qaIssuesListEl.appendChild(
                el("div", "ifc-models-empty", "Load a JSON rulebook and click Run Check to inspect missing or invalid IFC data.")
            );
            return;
        }

        const q = this.qaSearchInputEl.value.trim().toLowerCase();
        const sev = this.qaSeveritySelectEl.value;

        const filtered = report.issues.filter((iss) => {
            if (this.qaFilterModelId !== "all" && iss.modelId !== this.qaFilterModelId) return false;
            if (this.qaFilterCode !== 0 && iss.issueCode !== this.qaFilterCode) return false;
            if (sev !== "all" && iss.severity !== sev) return false;
            if (q) {
                const hay = `#${iss.issueCode} ${iss.issueCodeName} ${iss.issueLabel} ${iss.modelName} ${iss.elementName} ${iss.ifcType} ${iss.globalId} ${iss.ruleName} ${iss.message}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        if (filtered.length === 0) {
            const msg =
                report.issues.length === 0
                    ? "All checked elements passed every QA rule!"
                    : "No issues match the current filter.";
            this.qaIssuesListEl.appendChild(el("div", "ifc-models-empty", msg));
            return;
        }

        const maxVisible = 250;
        const shown = filtered.slice(0, maxVisible);
        for (const iss of shown) {
            const item = el("div", "ifc-qa-issue-card");
            item.title = `Code ${iss.issueCode} (${iss.issueCodeName}) — Click to zoom to #${iss.expressId} in 3D`;
            item.addEventListener("click", () => {
                this.scene.selectAndZoomElement(iss.modelId, iss.expressId);
            });

            const top = el("div", "ifc-qa-issue-top");
            const codeBadge = el(
                "span",
                iss.severity === "error" ? "ifc-qa-badge-err" : "ifc-qa-badge-warn",
                `#${iss.issueCode} ${iss.issueLabel}`
            );
            codeBadge.title = iss.issueCodeName;
            const elemTitle = el(
                "span",
                "ifc-qa-issue-elem",
                `${iss.elementName} (${iss.ifcType})`
            );
            top.appendChild(codeBadge);
            top.appendChild(elemTitle);

            const msgEl = el("div", "ifc-qa-issue-msg", iss.message);
            const metaEl = el(
                "div",
                "ifc-qa-issue-meta",
                `${iss.issueCodeName}  •  ${iss.modelName}  •  #${iss.expressId}`
            );

            item.appendChild(top);
            item.appendChild(msgEl);
            item.appendChild(metaEl);
            this.qaIssuesListEl.appendChild(item);
        }

        if (filtered.length > maxVisible) {
            this.qaIssuesListEl.appendChild(
                el(
                    "div",
                    "ifc-models-empty",
                    `Showing first ${maxVisible} of ${filtered.length.toLocaleString()} issues. Click a file or error code above, or Export CSV for all rows.`
                )
            );
        }
    }

    private downloadTextFile(fileName: string, content: string, mimeType: string): void {
        try {
            const blob = new Blob([content], { type: mimeType });
            const url = URL.createObjectURL(blob);
            const a = el("a");
            a.href = url;
            a.download = fileName;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (err) {
            this.showToast(`Export blocked by sandbox: ${String(err)}`, true);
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
            if (this.lastMatchedPbi > 0) {
                badgeParts.push(`PBI: ${this.lastMatchedPbi.toLocaleString()} matched`);
            } else {
                const sample = this.currentBindings[0]?.key?.slice(0, 24) || "";
                badgeParts.push(`PBI: 0/${this.currentBindings.length} matched (e.g. "${sample}")`);
            }
        }
        this.statsBadgeEl.textContent = badgeParts.join("  •  ");
        this.statsBadgeEl.classList.remove("ifc-hidden");
    }

    private buildSectionSlider(): HTMLDivElement {
        const wrap = el("div", "ifc-section-bar ifc-hidden");
        const axes: Array<{ axis: SectionAxis; label: string; defaultOn: boolean }> = [
            { axis: "x", label: "X", defaultOn: false },
            { axis: "y", label: "Y", defaultOn: true },
            { axis: "z", label: "Z", defaultOn: false }
        ];

        const controls: Array<{ cb: HTMLInputElement; slider: HTMLInputElement; pct: HTMLSpanElement; flipBtn: HTMLButtonElement; defaultOn: boolean }> = [];

        for (const cfg of axes) {
            const row = el("div", "ifc-section-row");
            const cb = el("input");
            cb.type = "checkbox";
            cb.checked = cfg.defaultOn;
            const lbl = el("span", "ifc-section-label", cfg.label);

            const slider = el("input", "ifc-section-slider");
            slider.type = "range";
            slider.min = "5";
            slider.max = "100";
            slider.value = "100";

            const pct = el("span", "ifc-section-pct", "100%");
            let flipped = false;
            const flipBtn = el("button", "ifc-mini-btn", "Flip");
            flipBtn.style.flex = "0 0 auto";

            const sync = (): void => {
                const val = Number(slider.value);
                pct.textContent = `${val}%`;
                this.scene.setSectionCut(true, cfg.axis, val / 100, flipped, cb.checked);
            };

            cb.addEventListener("change", sync);
            slider.addEventListener("input", () => {
                if (!cb.checked) cb.checked = true;
                sync();
            });
            flipBtn.addEventListener("click", () => {
                flipped = !flipped;
                flipBtn.classList.toggle("ifc-mini-active", flipped);
                if (!cb.checked) cb.checked = true;
                sync();
            });

            row.appendChild(cb);
            row.appendChild(lbl);
            row.appendChild(slider);
            row.appendChild(pct);
            row.appendChild(flipBtn);
            wrap.appendChild(row);
            controls.push({ cb, slider, pct, flipBtn, defaultOn: cfg.defaultOn });
        }

        const resetBtn = el("button", "ifc-mini-btn", "Reset Section Box");
        resetBtn.addEventListener("click", () => {
            for (const c of controls) {
                c.cb.checked = c.defaultOn;
                c.slider.value = "100";
                c.pct.textContent = "100%";
                c.flipBtn.classList.remove("ifc-mini-active");
            }
            this.scene.resetSectionBox();
        });
        wrap.appendChild(resetBtn);
        return wrap;
    }

    private buildEmptyState(): HTMLDivElement {
        const wrap = el("div", "ifc-empty-state");
        const card = el("div", "ifc-empty-card");

        const badge = el("div", "ifc-empty-badge", "IFC-LITE 3D BIM • BY TEXTONYM");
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

    private renderInspector(info: SelectedElementInfo, hasPbiSelection = false): void {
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

        // Quick Navigation (Center / Zoom To / Focus)
        const navRow = el("div", "ifc-inspector-actions");
        const centerBtn = el("button", "ifc-mini-btn", "Center");
        centerBtn.title = "Center orbit pivot on this element (C)";
        centerBtn.addEventListener("click", () => this.scene.centerOnTarget());
        const zoomBtn = el("button", "ifc-mini-btn", "Zoom To");
        zoomBtn.title = "Zoom tightly onto this element (Z / F)";
        zoomBtn.addEventListener("click", () => this.scene.zoomToTarget());
        const focusBtn = el("button", "ifc-mini-btn", this.scene.isFocusActive() ? "Unfocus" : "Focus");
        focusBtn.title = "Isolate and zoom tightly onto this element (Shift+F)";
        focusBtn.classList.toggle("ifc-mini-active", this.scene.isFocusActive());
        focusBtn.addEventListener("click", () => {
            this.toggleFocusMode();
            const active = this.scene.isFocusActive();
            focusBtn.textContent = active ? "Unfocus" : "Focus";
            focusBtn.classList.toggle("ifc-mini-active", active);
        });
        navRow.appendChild(centerBtn);
        navRow.appendChild(zoomBtn);
        navRow.appendChild(focusBtn);
        this.inspectorEl.appendChild(navRow);

        // Quick Isolate / Hide / Show All element actions
        const actionRow = el("div", "ifc-inspector-actions");
        const isolateBtn = el("button", "ifc-mini-btn", "Isolate");
        isolateBtn.addEventListener("click", () => {
            this.scene.isolateSelected();
            this.syncFocusButtonState();
        });
        const hideBtn = el("button", "ifc-mini-btn", "Hide");
        hideBtn.addEventListener("click", () => {
            this.scene.hideSelected();
            this.syncFocusButtonState();
            this.inspectorEl.classList.add("ifc-hidden");
        });
        const showAllBtn = el("button", "ifc-mini-btn", "Show All");
        showAllBtn.addEventListener("click", () => {
            this.scene.resetElementVisibility();
            this.syncFocusButtonState();
            focusBtn.textContent = "Focus";
            focusBtn.classList.remove("ifc-mini-active");
        });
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
        } else if (this.selectionIdByGuid.size > 0) {
            rows.push(["PBI Link", hasPbiSelection ? "Linked (Cross-filtered)" : "Not in PBI table"]);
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
            this.legendEl.appendChild(
                el("div", "ifc-legend-title", this.colorMode === "qa" ? "QA Status" : "PBI Categories")
            );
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
