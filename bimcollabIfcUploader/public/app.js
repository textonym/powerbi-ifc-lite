const state = {
  bcAuthMode: "bearer",
  bcConnected: false,
  existingDocs: [],
  localFiles: [],
  spConnected: false,
  spCurrentDriveId: "",
  spBreadcrumbs: [], // [{ id, name }]
  spSelectedItems: new Map() // itemId -> item
};

const $ = (id) => document.getElementById(id);

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function setMsg(el, text, cls = "") {
  el.textContent = text;
  el.className = `msg ${cls}`.trim();
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function deriveDocNumber(fileName) {
  return String(fileName || "").replace(/\.(ifczip|ifc)$/i, "");
}

function incrementVersion(current) {
  const raw = String(current || "1").trim();
  if (/^\d+$/.test(raw)) {
    return String(parseInt(raw, 10) + 1).padStart(raw.length, "0");
  }
  const prefixed = /^([a-zA-Z_-]+)(\d+)$/.exec(raw);
  if (prefixed) {
    const next = String(parseInt(prefixed[2], 10) + 1).padStart(prefixed[2].length, "0");
    return `${prefixed[1]}${next}`;
  }
  const dotted = /^(\d+)\.(\d+)$/.exec(raw);
  if (dotted) {
    const major = parseInt(dotted[1], 10);
    const minor = parseInt(dotted[2], 10);
    return minor === 0 ? `${major + 1}.0` : `${major}.${minor + 1}`;
  }
  if (/^[A-Z]$/.test(raw)) {
    return raw === "Z" ? "AA" : String.fromCharCode(raw.charCodeAt(0) + 1);
  }
  return `${raw}.1`;
}

function planActionBadge(fileName) {
  if (!$("chkSmartUpsert").checked) {
    return `<span class="badge badge-create">Create v1</span>`;
  }
  const norm = (s) => String(s || "").normalize("NFC").trim().toLowerCase();
  const lowerFile = norm(fileName);
  const lowerDoc = norm(deriveDocNumber(fileName));
  const match = state.existingDocs.find((d) => {
    if (d.archived) return false;
    const dFile = norm(d.fileName);
    const dNum = norm(d.documentNumber);
    const dStem = norm(deriveDocNumber(d.fileName));
    return (
      (dNum !== "" && (dNum === lowerDoc || dNum === lowerFile)) ||
      (lowerFile !== "" && dFile === lowerFile) ||
      (lowerDoc !== "" && dStem === lowerDoc)
    );
  });
  if (match) {
    const nextVer = incrementVersion(match.latestVersionNumber || "1");
    return `<span class="badge badge-version">New Version &rarr; v${escapeHtml(nextVer)}</span>`;
  }
  return `<span class="badge badge-create">Create v1</span>`;
}

async function apiJson(url, opts) {
  const resp = await fetch(url, opts);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

// -----------------------------------------------------------------------------
// Init defaults from .env
// -----------------------------------------------------------------------------
async function loadDefaults() {
  try {
    const d = await apiJson("/api/config/defaults");
    if (d.apiOrigin) $("bcApiOrigin").value = d.apiOrigin;
    if (d.spaceGuid) $("bcSpaceGuid").value = d.spaceGuid;
    if (d.spaceUrl) $("bcSpaceUrl").value = d.spaceUrl;
    if (d.clientId) $("bcClientId").value = d.clientId;
    if (d.azureTenantId) $("spTenantId").value = d.azureTenantId;
    if (d.azureClientId) $("spClientId").value = d.azureClientId;
    if (d.hasBimcollabBearer) {
      setMsg($("bcConnectMsg"), "BIMCOLLAB_BEARER_TOKEN found in .env — click Connect.");
    }
  } catch {
    // ignore
  }
}

// -----------------------------------------------------------------------------
// BIMcollab Connection & Metadata
// -----------------------------------------------------------------------------
$("bcAuthTabs").addEventListener("click", (e) => {
  const btn = e.target.closest(".tab");
  if (!btn) return;
  state.bcAuthMode = btn.dataset.mode;
  for (const b of $("bcAuthTabs").querySelectorAll(".tab")) {
    b.classList.toggle("active", b === btn);
  }
  $("bcBearerPanel").classList.toggle("hidden", state.bcAuthMode !== "bearer");
  $("bcOauthPanel").classList.toggle("hidden", state.bcAuthMode !== "oauth");
  $("btnBcPkce").classList.toggle("hidden", state.bcAuthMode !== "oauth");
});

$("bcBearerToken").addEventListener("input", async () => {
  const token = $("bcBearerToken").value.trim();
  if (!token || $("bcSpaceGuid").value.trim()) return;
  try {
    const res = await apiJson("/api/bimcollab/parse-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token })
    });
    if (res.spaceGuid) {
      $("bcSpaceGuid").value = res.spaceGuid;
    }
  } catch {
    // ignore
  }
});

function populateBimcollabConnected(data) {
  state.bcConnected = true;
  if (data.spaceGuid) $("bcSpaceGuid").value = data.spaceGuid;
  $("bcStatusPill").textContent = `BIMcollab: Connected (${(data.projects || []).length} projects)`;
  $("bcStatusPill").className = "pill pill-on";

  const selProject = $("selProject");
  selProject.disabled = false;
  selProject.innerHTML = `<option value="">-- Select a project --</option>`;
  for (const p of data.projects || []) {
    const opt = document.createElement("option");
    opt.value = p.projectId;
    opt.textContent = p.name;
    selProject.appendChild(opt);
  }

  const selCompany = $("selCompany");
  selCompany.disabled = false;
  selCompany.innerHTML = `<option value="">(None / keep existing)</option>`;
  for (const c of data.companies || []) {
    const opt = document.createElement("option");
    opt.value = c.companyId;
    opt.textContent = c.name;
    selCompany.appendChild(opt);
  }

  $("existingCountBadge").textContent = "Select a project";
  updateUploadButtons();
}

$("btnBcConnect").addEventListener("click", async () => {
  setMsg($("bcConnectMsg"), "Connecting to BIMcollab...");
  try {
    const body = {
      mode: state.bcAuthMode,
      apiOrigin: $("bcApiOrigin").value.trim(),
      spaceGuid: $("bcSpaceGuid").value.trim(),
      bearerToken: $("bcBearerToken").value.trim(),
      spaceUrl: $("bcSpaceUrl").value.trim(),
      clientId: $("bcClientId").value.trim(),
      clientSecret: $("bcClientSecret").value.trim(),
      refreshToken: $("bcRefreshToken").value.trim()
    };
    const data = await apiJson("/api/bimcollab/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    populateBimcollabConnected(data);
    setMsg($("bcConnectMsg"), "Connected!", "ok");
  } catch (err) {
    setMsg($("bcConnectMsg"), err.message, "err");
  }
});

$("btnBcPkce").addEventListener("click", async () => {
  setMsg($("bcConnectMsg"), "Starting OAuth PKCE flow...");
  try {
    const res = await apiJson("/api/bimcollab/oauth/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        spaceUrl: $("bcSpaceUrl").value.trim(),
        clientId: $("bcClientId").value.trim(),
        clientSecret: $("bcClientSecret").value.trim(),
        apiOrigin: $("bcApiOrigin").value.trim(),
        spaceGuid: $("bcSpaceGuid").value.trim()
      })
    });
    window.open(res.authorizeUrl, "bimcollab-oauth", "width=600,height=720");
    setMsg($("bcConnectMsg"), "Complete sign-in in the popup window...");
  } catch (err) {
    setMsg($("bcConnectMsg"), err.message, "err");
  }
});

window.addEventListener("message", async (e) => {
  if (e.data?.type === "bimcollab-oauth-success") {
    try {
      const data = await apiJson("/api/bimcollab/projects");
      populateBimcollabConnected(data);
      setMsg($("bcConnectMsg"), "OAuth PKCE connected!", "ok");
    } catch (err) {
      setMsg($("bcConnectMsg"), err.message, "err");
    }
  }
});

$("selProject").addEventListener("change", async () => {
  const projectId = $("selProject").value;
  state.existingDocs = [];
  $("existingDocsDetails").classList.add("hidden");
  $("selPhase").disabled = true;
  $("selPhase").innerHTML = `<option value="">(Project root / default)</option>`;
  $("selDiscipline").disabled = true;
  $("selDiscipline").innerHTML = `<option value="">(None)</option>`;
  updateUploadButtons();

  if (!projectId) return;
  $("existingCountBadge").textContent = "Loading project metadata...";

  try {
    const meta = await apiJson(`/api/bimcollab/projects/${encodeURIComponent(projectId)}/meta`);
    state.existingDocs = meta.documents || [];

    const selPhase = $("selPhase");
    selPhase.disabled = false;
    for (const ph of meta.phases || []) {
      const opt = document.createElement("option");
      opt.value = ph.projectPhaseId;
      opt.textContent = ph.name;
      selPhase.appendChild(opt);
    }

    const selDisc = $("selDiscipline");
    selDisc.disabled = false;
    for (const d of meta.disciplines || []) {
      const opt = document.createElement("option");
      opt.value = d.disciplineId;
      opt.textContent = d.code ? `${d.code} — ${d.name}` : d.name;
      selDisc.appendChild(opt);
    }

    $("existingCountBadge").textContent = `${state.existingDocs.length} existing IFC(s) (${meta.totalDocumentCount} total docs)`;
    $("existingDocsCount").textContent = String(state.existingDocs.length);
    $("existingDocsBody").innerHTML = state.existingDocs
      .map(
        (doc) => `<tr>
          <td>${escapeHtml(doc.documentNumber)}${doc.archived ? ` <span class="badge badge-err">Archived</span>` : ""}</td>
          <td>${escapeHtml(doc.fileName)}</td>
          <td><span class="badge">${escapeHtml(doc.latestVersionNumber || "1")}</span></td>
          <td class="muted">${escapeHtml((doc.modifiedDate || "").slice(0, 10))}</td>
        </tr>`
      )
      .join("");
    if (state.existingDocs.length > 0) {
      $("existingDocsDetails").classList.remove("hidden");
    }

    renderLocalFiles();
    refreshSpBadges();
    updateUploadButtons();
  } catch (err) {
    $("existingCountBadge").textContent = `Error: ${err.message}`;
  }
});

$("chkSmartUpsert").addEventListener("change", () => {
  renderLocalFiles();
  refreshSpBadges();
});

// -----------------------------------------------------------------------------
// Source Tabs (Local vs SharePoint)
// -----------------------------------------------------------------------------
$("sourceTabs").addEventListener("click", (e) => {
  const btn = e.target.closest(".tab");
  if (!btn) return;
  const src = btn.dataset.source;
  for (const b of $("sourceTabs").querySelectorAll(".tab")) {
    b.classList.toggle("active", b === btn);
  }
  $("localPanel").classList.toggle("hidden", src !== "local");
  $("sharepointPanel").classList.toggle("hidden", src !== "sharepoint");
});

// -----------------------------------------------------------------------------
// Local File Drag & Drop
// -----------------------------------------------------------------------------
function addLocalFiles(fileList) {
  for (const f of Array.from(fileList)) {
    if (!/\.(ifc|ifczip)$/i.test(f.name)) continue;
    const exists = state.localFiles.some((x) => x.name === f.name && x.size === f.size);
    if (!exists) state.localFiles.push(f);
  }
  renderLocalFiles();
  updateUploadButtons();
}

function renderLocalFiles() {
  const wrap = $("localFileListWrap");
  const tbody = $("localFileList");
  if (state.localFiles.length === 0) {
    wrap.classList.add("hidden");
    tbody.innerHTML = "";
    return;
  }
  wrap.classList.remove("hidden");
  tbody.innerHTML = state.localFiles
    .map(
      (f, idx) => `<tr>
        <td>${escapeHtml(f.name)}</td>
        <td class="muted">${formatBytes(f.size)}</td>
        <td>${planActionBadge(f.name)}</td>
        <td><button type="button" class="btn btn-ghost" data-remove-idx="${idx}">Remove</button></td>
      </tr>`
    )
    .join("");
}

$("localFileList").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-remove-idx]");
  if (!btn) return;
  state.localFiles.splice(Number(btn.dataset.removeIdx), 1);
  renderLocalFiles();
  updateUploadButtons();
});

$("fileInput").addEventListener("change", (e) => {
  addLocalFiles(e.target.files || []);
  e.target.value = "";
});

$("btnClearLocal").addEventListener("click", () => {
  state.localFiles = [];
  renderLocalFiles();
  updateUploadButtons();
});

const dropZone = $("dropZone");
dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("dragover");
});
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("dragover");
  addLocalFiles(e.dataTransfer?.files || []);
});

// -----------------------------------------------------------------------------
// SharePoint Auth & Browser
// -----------------------------------------------------------------------------
$("spAuthMode").addEventListener("change", () => {
  const mode = $("spAuthMode").value;
  $("spEntraFields").classList.toggle("hidden", mode === "access-token");
  $("spSecretWrap").style.display = mode === "client-credentials" ? "flex" : "none";
  $("spTokenField").classList.toggle("hidden", mode !== "access-token");
});

let spPollTimer = null;

function onSharePointAuthenticated(sites) {
  state.spConnected = true;
  $("spDeviceCodeBox").classList.add("hidden");
  $("spStatusPill").textContent = "SharePoint: Connected";
  $("spStatusPill").className = "pill pill-on";
  $("spBrowser").classList.remove("hidden");
  setMsg($("spConnectMsg"), "Connected to Microsoft Graph!", "ok");
  if (Array.isArray(sites)) {
    populateSpSites(sites);
  } else {
    searchSpSites("*");
  }
}

$("btnSpConnect").addEventListener("click", async () => {
  if (spPollTimer) clearInterval(spPollTimer);
  setMsg($("spConnectMsg"), "Connecting to Microsoft Graph...");
  $("spDeviceCodeBox").classList.add("hidden");

  try {
    const mode = $("spAuthMode").value;
    const res = await apiJson("/api/sharepoint/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode,
        tenantId: $("spTenantId").value.trim(),
        clientId: $("spClientId").value.trim(),
        clientSecret: $("spClientSecret").value.trim(),
        accessToken: $("spAccessToken").value.trim()
      })
    });

    if (res.status === "authenticated") {
      onSharePointAuthenticated(res.sites);
      return;
    }

    if (res.status === "device-code" && res.deviceCode) {
      $("spDeviceCodeBox").classList.remove("hidden");
      $("spDeviceCodeMsg").textContent = res.deviceCode.message;
      $("spUserCode").textContent = res.deviceCode.userCode;
      $("spVerifyLink").href = res.deviceCode.verificationUri;
      setMsg($("spConnectMsg"), "Waiting for Microsoft sign-in...");

      spPollTimer = setInterval(async () => {
        try {
          const st = await apiJson("/api/sharepoint/status");
          if (st.authenticated) {
            clearInterval(spPollTimer);
            spPollTimer = null;
            onSharePointAuthenticated();
          } else if (st.state === "error") {
            clearInterval(spPollTimer);
            spPollTimer = null;
            setMsg($("spConnectMsg"), st.error || "Sign-in failed", "err");
          }
        } catch {
          // ignore transient poll error
        }
      }, 2000);
    }
  } catch (err) {
    setMsg($("spConnectMsg"), err.message, "err");
  }
});

function populateSpSites(sites) {
  const sel = $("selSpSite");
  sel.innerHTML = `<option value="">-- Select a site (${sites.length}) --</option>`;
  for (const s of sites) {
    const opt = document.createElement("option");
    opt.value = s.id;
    opt.textContent = `${s.displayName} (${s.webUrl})`;
    sel.appendChild(opt);
  }
}

async function searchSpSites(q) {
  try {
    const data = await apiJson(`/api/sharepoint/sites?q=${encodeURIComponent(q || "*")}`);
    populateSpSites(data.sites || []);
  } catch (err) {
    setMsg($("spUploadHint"), err.message, "err");
  }
}

$("btnSpSearchSites").addEventListener("click", () => {
  searchSpSites($("spSiteSearch").value.trim() || "*");
});

$("selSpSite").addEventListener("change", async () => {
  const siteId = $("selSpSite").value;
  const selDrive = $("selSpDrive");
  selDrive.disabled = true;
  selDrive.innerHTML = `<option value="">-- Loading libraries... --</option>`;
  if (!siteId) return;

  try {
    const data = await apiJson(`/api/sharepoint/sites/${encodeURIComponent(siteId)}/drives`);
    selDrive.disabled = false;
    selDrive.innerHTML = `<option value="">-- Select a document library --</option>`;
    for (const d of data.drives || []) {
      const opt = document.createElement("option");
      opt.value = d.id;
      opt.textContent = d.name;
      selDrive.appendChild(opt);
    }
  } catch (err) {
    setMsg($("spUploadHint"), err.message, "err");
  }
});

$("selSpDrive").addEventListener("change", () => {
  const driveId = $("selSpDrive").value;
  if (!driveId) return;
  state.spCurrentDriveId = driveId;
  state.spBreadcrumbs = [];
  loadSpFolder(driveId, undefined);
});

async function loadSpFolder(driveId, folderId) {
  $("spItemsBody").innerHTML = `<tr><td colspan="4" class="muted">Loading folder...</td></tr>`;
  try {
    const q = folderId ? `?folderId=${encodeURIComponent(folderId)}` : "";
    const data = await apiJson(`/api/sharepoint/drives/${encodeURIComponent(driveId)}/items${q}`);
    renderSpItems(data.items || []);
    renderBreadcrumbs();
  } catch (err) {
    $("spItemsBody").innerHTML = `<tr><td colspan="4" class="msg err">${escapeHtml(err.message)}</td></tr>`;
  }
}

$("btnSpResolveUrl").addEventListener("click", async () => {
  const url = $("spDirectUrl").value.trim();
  if (!url) return;
  setMsg($("spUploadHint"), "Resolving SharePoint URL...");
  try {
    const data = await apiJson("/api/sharepoint/resolve-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url })
    });
    state.spCurrentDriveId = data.item.driveId;
    state.spBreadcrumbs = [{ id: data.item.id, name: data.item.name }];
    renderSpItems(data.children || []);
    renderBreadcrumbs();
    setMsg($("spUploadHint"), `Resolved: ${data.item.name}`, "ok");
  } catch (err) {
    setMsg($("spUploadHint"), err.message, "err");
  }
});

function renderBreadcrumbs() {
  const el = $("spBreadcrumbs");
  let html = `<button type="button" data-bc-idx="-1">Root</button>`;
  state.spBreadcrumbs.forEach((b, idx) => {
    html += ` / <button type="button" data-bc-idx="${idx}">${escapeHtml(b.name)}</button>`;
  });
  el.innerHTML = html;
}

$("spBreadcrumbs").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-bc-idx]");
  if (!btn || !state.spCurrentDriveId) return;
  const idx = Number(btn.dataset.bcIdx);
  if (idx < 0) {
    state.spBreadcrumbs = [];
    loadSpFolder(state.spCurrentDriveId, undefined);
  } else {
    state.spBreadcrumbs = state.spBreadcrumbs.slice(0, idx + 1);
    loadSpFolder(state.spCurrentDriveId, state.spBreadcrumbs[idx].id);
  }
});

let lastSpItems = [];

function renderSpItems(items) {
  lastSpItems = items;
  const tbody = $("spItemsBody");
  if (items.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="muted">Folder is empty.</td></tr>`;
    return;
  }
  tbody.innerHTML = items
    .map((it) => {
      if (it.isFolder) {
        return `<tr>
          <td></td>
          <td><button type="button" class="folder-link" data-folder-id="${escapeHtml(it.id)}" data-folder-name="${escapeHtml(it.name)}" data-drive-id="${escapeHtml(it.driveId)}">📁 ${escapeHtml(it.name)}</button></td>
          <td class="muted">Folder</td>
          <td></td>
        </tr>`;
      }
      const checked = state.spSelectedItems.has(it.id) ? "checked" : "";
      const disabled = it.isIfc ? "" : "disabled";
      return `<tr class="${it.isIfc ? "" : "muted"}">
        <td><input type="checkbox" data-sp-item-id="${escapeHtml(it.id)}" ${checked} ${disabled} /></td>
        <td>${it.isIfc ? "🧊 " : "📄 "}${escapeHtml(it.name)}</td>
        <td class="muted">${formatBytes(it.size)}</td>
        <td>${it.isIfc ? planActionBadge(it.name) : `<span class="muted">Non-IFC</span>`}</td>
      </tr>`;
    })
    .join("");
}

function refreshSpBadges() {
  if (lastSpItems.length > 0) renderSpItems(lastSpItems);
}

$("spItemsBody").addEventListener("click", (e) => {
  const folderBtn = e.target.closest("[data-folder-id]");
  if (folderBtn) {
    const driveId = folderBtn.dataset.driveId || state.spCurrentDriveId;
    const folderId = folderBtn.dataset.folderId;
    const folderName = folderBtn.dataset.folderName;
    state.spCurrentDriveId = driveId;
    state.spBreadcrumbs.push({ id: folderId, name: folderName });
    loadSpFolder(driveId, folderId);
  }
});

$("spItemsBody").addEventListener("change", (e) => {
  const chk = e.target.closest("[data-sp-item-id]");
  if (!chk) return;
  const id = chk.dataset.spItemId;
  const item = lastSpItems.find((x) => x.id === id);
  if (!item) return;
  if (chk.checked) {
    state.spSelectedItems.set(id, item);
  } else {
    state.spSelectedItems.delete(id);
  }
  updateUploadButtons();
});

$("btnSpSelectAllIfc").addEventListener("click", () => {
  for (const it of lastSpItems) {
    if (it.isIfc) state.spSelectedItems.set(it.id, it);
  }
  renderSpItems(lastSpItems);
  updateUploadButtons();
});

// -----------------------------------------------------------------------------
// Upload Execution & SSE Progress
// -----------------------------------------------------------------------------
function getTargetOptions() {
  return {
    projectId: $("selProject").value,
    projectPhaseId: $("selPhase").value || undefined,
    manufacturerId: $("selCompany").value || undefined,
    disciplineId: $("selDiscipline").value || undefined,
    description: $("txtDescription").value.trim() || undefined,
    smartUpsert: $("chkSmartUpsert").checked,
    dryRun: $("chkDryRun").checked
  };
}

function updateUploadButtons() {
  const hasProject = state.bcConnected && Boolean($("selProject").value);
  $("btnUploadLocal").disabled = !(hasProject && state.localFiles.length > 0);
  $("spSelectedCount").textContent = String(state.spSelectedItems.size);
  $("btnUploadSp").disabled = !(hasProject && state.spConnected && state.spSelectedItems.size > 0);
}

function watchJob(jobId) {
  $("progressSection").classList.remove("hidden");
  $("progressList").innerHTML = "";
  $("jobSummaryBadge").textContent = "Uploading...";
  $("jobSummaryBadge").className = "badge";

  const cards = new Map();
  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);

  es.addEventListener("progress", (e) => {
    const ev = JSON.parse(e.data);
    let card = cards.get(ev.fileName);
    if (!card) {
      card = document.createElement("div");
      card.className = "progress-item";
      $("progressList").appendChild(card);
      cards.set(ev.fileName, card);
    }

    const fillCls =
      ev.stage === "done" ? "done" : ev.stage === "error" ? "error" : "";
    const actionBadge = ev.action
      ? `<span class="badge ${ev.action === "new-version" ? "badge-version" : "badge-create"}">${escapeHtml(ev.action)}${ev.versionNumber ? ` v${escapeHtml(ev.versionNumber)}` : ""}</span>`
      : "";

    card.innerHTML = `
      <div class="progress-head">
        <strong>${escapeHtml(ev.fileName)}</strong>
        <div>${actionBadge} <span>${ev.percent}%</span></div>
      </div>
      <div class="progress-bar-bg">
        <div class="progress-bar-fill ${fillCls}" style="width:${ev.percent}%"></div>
      </div>
      <div class="progress-msg">${escapeHtml(ev.message)}</div>
    `;
  });

  es.addEventListener("complete", (e) => {
    es.close();
    const { results } = JSON.parse(e.data);
    const ok = (results || []).filter((r) => r.success).length;
    const fail = (results || []).length - ok;
    $("jobSummaryBadge").textContent =
      fail === 0 ? `Done (${ok} succeeded)` : `Finished (${ok} ok, ${fail} failed)`;
    $("jobSummaryBadge").className = fail === 0 ? "badge badge-ok" : "badge badge-err";
    // Refresh existing docs list in case new versions/docs were created
    if ($("selProject").value) {
      $("selProject").dispatchEvent(new Event("change"));
    }
  });

  es.addEventListener("job-error", (e) => {
    es.close();
    const { error } = JSON.parse(e.data);
    $("jobSummaryBadge").textContent = `Error: ${error}`;
    $("jobSummaryBadge").className = "badge badge-err";
  });
}

$("btnUploadLocal").addEventListener("click", async () => {
  const target = getTargetOptions();
  const form = new FormData();
  for (const f of state.localFiles) {
    form.append("files", f, f.name);
  }
  // Preserve exact UTF-8 filenames (avoids multipart Latin-1 mojibake for ä/ö/ü/ß)
  form.append("fileNames", JSON.stringify(state.localFiles.map((f) => f.name)));
  form.append("projectId", target.projectId);
  if (target.projectPhaseId) form.append("projectPhaseId", target.projectPhaseId);
  if (target.manufacturerId) form.append("manufacturerId", target.manufacturerId);
  if (target.disciplineId) form.append("disciplineId", target.disciplineId);
  if (target.description) form.append("description", target.description);
  form.append("smartUpsert", String(target.smartUpsert));
  form.append("dryRun", String(target.dryRun));

  setMsg($("localUploadHint"), "Starting local upload...");
  try {
    const res = await apiJson("/api/upload/local", { method: "POST", body: form });
    setMsg($("localUploadHint"), `Job ${res.jobId} started (${res.fileCount} file(s)).`, "ok");
    watchJob(res.jobId);
  } catch (err) {
    setMsg($("localUploadHint"), err.message, "err");
  }
});

$("btnUploadSp").addEventListener("click", async () => {
  const target = getTargetOptions();
  const items = Array.from(state.spSelectedItems.values());
  setMsg($("spUploadHint"), "Starting SharePoint -> BIMcollab transfer...");
  try {
    const res = await apiJson("/api/upload/sharepoint", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items, target })
    });
    setMsg($("spUploadHint"), `Job ${res.jobId} started (${res.fileCount} file(s)).`, "ok");
    watchJob(res.jobId);
  } catch (err) {
    setMsg($("spUploadHint"), err.message, "err");
  }
});

loadDefaults();
