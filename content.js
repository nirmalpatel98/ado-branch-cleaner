(() => {
  "use strict";

  const STATE = {
    enabled: false,
    protectedBranches: new Set(),
    selected: new Map(),
    refs: [],
    authors: new Map(),
    dates: new Map(),
    dateMs: new Map(),
    collapsed: new Set(),
    refsLoadedAt: 0,
    apiRoot: "",
    loadError: "",
    loading: false,
  };

  const ZERO_SHA = "0000000000000000000000000000000000000000";
  const REF_CACHE_MS = 30000;

  const DEFAULT_PROTECTED = [
    "main",
    "master",
    "develop",
    "development",
    "uat",
    "qa",
    "stage",
    "staging",
    "production",
    "prod",
  ];

  function normalizeBranchName(name) {
    return String(name || "")
      .trim()
      .replace(/^refs\/heads\//i, "")
      .replace(/^['"]|['"]$/g, "");
  }

  function isProtected(name) {
    return STATE.protectedBranches.has(normalizeBranchName(name).toLowerCase());
  }

  function currentRepoContext() {
    const url = new URL(location.href);
    const path = url.pathname.split("/").filter(Boolean);
    const gitIndex = path.findIndex((x) => x === "_git");
    if (gitIndex < 0 || !path[gitIndex + 1]) return null;

    return {
      origin: url.origin,
      hostname: url.hostname,
      organization:
        url.hostname === "dev.azure.com"
          ? decodeURIComponent(path[0] || "")
          : url.hostname.split(".")[0],
      project: decodeURIComponent(path[gitIndex - 1] || ""),
      repo: decodeURIComponent(path[gitIndex + 1] || ""),
    };
  }

  function apiRootCandidates() {
    const ctx = currentRepoContext();
    if (!ctx) return [];

    const project = encodeURIComponent(ctx.project);
    const repo = encodeURIComponent(ctx.repo);
    const org = encodeURIComponent(ctx.organization);
    const roots = [
      `${ctx.origin}/${project}/_apis/git/repositories/${repo}`,
      `${ctx.origin}/DefaultCollection/${project}/_apis/git/repositories/${repo}`,
    ];

    if (ctx.hostname === "dev.azure.com") {
      roots.unshift(
        `${ctx.origin}/${org}/${project}/_apis/git/repositories/${repo}`,
      );
    } else {
      roots.push(
        `https://dev.azure.com/${org}/${project}/_apis/git/repositories/${repo}`,
      );
    }

    return [...new Set(roots)];
  }

  async function probeApiRoot(force = false) {
    if (!force && STATE.apiRoot) return STATE.apiRoot;

    let lastError = "Could not determine Azure DevOps repository.";
    for (const root of apiRootCandidates()) {
      try {
        const response = await fetch(`${root}?api-version=7.1`, {
          credentials: "include",
          headers: { Accept: "application/json" },
        });
        const text = await response.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {}

        if (!response.ok) {
          lastError =
            data?.message || `${response.status} ${response.statusText}`;
          continue;
        }

        const repoId = data?.id || "";
        STATE.apiRoot = repoId ? root.replace(/\/[^/]+$/, `/${repoId}`) : root;
        return STATE.apiRoot;
      } catch (error) {
        lastError = error.message || String(error);
      }
    }

    throw new Error(lastError);
  }

  async function apiFetch(path, options = {}) {
    const root = await probeApiRoot();
    const response = await fetch(`${root}${path}`, {
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
      ...options,
    });

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}

    if (!response.ok) {
      const detail =
        data?.message || text || `${response.status} ${response.statusText}`;
      throw new Error(detail);
    }
    return { data, response };
  }

  function refResults(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.value)) return data.value;
    return [];
  }

  async function postRefUpdates(updates) {
    const root = await probeApiRoot();
    const response = await fetch(`${root}/refs?api-version=7.1`, {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(updates),
    });

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}

    return {
      results: refResults(data),
      httpOk: response.ok,
      message:
        data?.message || text || `${response.status} ${response.statusText}`,
    };
  }

  function deleteFailureReason(status, message) {
    const text = `${status || ""} ${message || ""}`;
    if (/forcepushrequired|force\s*push|force\s*delete/i.test(text)) {
      return "force delete blocked (policy or permissions)";
    }
    if (/forcepushdenied/i.test(text)) {
      return "force push denied";
    }
    if (/rejectedbypolicy|policyerror|tf402455|cannot be deleted/i.test(text)) {
      return "blocked by branch policy";
    }
    if (/lockexists|\blocked\b/i.test(text)) {
      return "branch is locked";
    }
    if (/permission|not authorized|access denied|tf14098/i.test(text)) {
      return "missing permission";
    }
    if (/staleoldobjectid/i.test(text)) {
      return "branch changed while deleting";
    }
    return (message || status || "failed").replace(/^refs\/heads\//i, "");
  }

  async function getRefs(force = false) {
    const now = Date.now();
    if (
      !force &&
      STATE.refs.length &&
      now - STATE.refsLoadedAt < REF_CACHE_MS
    ) {
      return STATE.refs;
    }

    const refs = [];
    let continuationToken = "";

    do {
      const query = `/refs?filter=heads/&$top=1000&api-version=7.1${
        continuationToken
          ? `&continuationToken=${encodeURIComponent(continuationToken)}`
          : ""
      }`;
      const { data, response } = await apiFetch(query);
      refs.push(...(data?.value || []));
      continuationToken = response.headers.get("x-ms-continuationtoken") || "";
    } while (continuationToken);

    STATE.refs = refs;
    STATE.refsLoadedAt = now;
    STATE.loadError = "";
    return STATE.refs;
  }

  function authorOf(branch) {
    return (
      STATE.authors.get(branch.name) ||
      STATE.authors.get(String(branch.objectId || "").toLowerCase()) ||
      ""
    );
  }

  function dateOf(branch) {
    return (
      STATE.dates.get(branch.name) ||
      STATE.dates.get(String(branch.objectId || "").toLowerCase()) ||
      ""
    );
  }

  function dateMsOf(branch) {
    return (
      STATE.dateMs.get(branch.name) ||
      STATE.dateMs.get(String(branch.objectId || "").toLowerCase()) ||
      0
    );
  }

  function parseDateMs(value) {
    if (value == null || value === "") return 0;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    const date = value instanceof Date ? value : new Date(value);
    const ms = date.getTime();
    return Number.isNaN(ms) ? 0 : ms;
  }

  function formatAuthoredDate(value) {
    const ms = parseDateMs(value);
    if (!ms) return "";
    const date = new Date(ms);
    const months = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const day = date.getDate();
    const month = months[date.getMonth()];
    return date.getFullYear() === new Date().getFullYear()
      ? `${day} ${month}`
      : `${day} ${month} ${date.getFullYear()}`;
  }

  function rememberMeta(name, objectId, author, dateValue) {
    const date = formatAuthoredDate(dateValue);
    const ms = parseDateMs(dateValue);
    if (author) {
      if (name) STATE.authors.set(name, author);
      if (objectId) STATE.authors.set(String(objectId).toLowerCase(), author);
    }
    if (date) {
      if (name) STATE.dates.set(name, date);
      if (objectId) STATE.dates.set(String(objectId).toLowerCase(), date);
    }
    if (ms) {
      if (name) STATE.dateMs.set(name, ms);
      if (objectId) STATE.dateMs.set(String(objectId).toLowerCase(), ms);
    }
  }

  function branchEntries() {
    return STATE.refs
      .map((ref) => {
        const name = normalizeBranchName(ref.name);
        const objectId = ref.objectId || "";
        return {
          name,
          objectId,
          author:
            authorOf({ name, objectId }) || ref.creator?.displayName || "",
          date: dateOf({ name, objectId }),
          dateMs: dateMsOf({ name, objectId }),
        };
      })
      .filter((x) => x.name)
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      );
  }

  function sortNodes(nodes) {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    for (const node of nodes) {
      if (node.children) sortNodes(node.children);
    }
  }

  function compactFolders(nodes) {
    return nodes.map((node) => {
      if (node.type !== "folder") return node;
      node.children = compactFolders(node.children);
      while (node.children.length === 1 && node.children[0].type === "folder") {
        const only = node.children[0];
        node.name = `${node.name}/${only.name}`;
        node.children = only.children;
      }
      return node;
    });
  }

  function buildTree(branches) {
    const root = { type: "folder", name: "", path: "", children: [] };
    const folders = new Map([["", root]]);

    for (const branch of branches) {
      const parts = branch.name.split("/").filter(Boolean);
      if (parts.length <= 1) {
        root.children.push({ type: "branch", name: branch.name, branch });
        continue;
      }

      let parentPath = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        const segment = parts[i];
        const path = parentPath ? `${parentPath}/${segment}` : segment;
        if (!folders.has(path)) {
          const folder = { type: "folder", name: segment, path, children: [] };
          folders.get(parentPath).children.push(folder);
          folders.set(path, folder);
        }
        parentPath = path;
      }

      folders.get(parentPath).children.push({
        type: "branch",
        name: parts[parts.length - 1],
        branch,
      });
    }

    root.children = compactFolders(root.children);
    sortNodes(root.children);
    return root.children;
  }

  function folderBranches(node) {
    const branches = [];
    const walk = (current) => {
      if (current.type === "branch") branches.push(current.branch);
      else (current.children || []).forEach(walk);
    };
    walk(node);
    return branches;
  }

  function getFilterValue() {
    return (document.getElementById("adb-filter")?.value || "")
      .trim()
      .toLowerCase();
  }

  function getAuthorFilter() {
    return (document.getElementById("adb-author-filter")?.value || "")
      .trim()
      .toLowerCase();
  }

  function getDateRange() {
    const from = document.getElementById("adb-date-from")?.value || "";
    const to = document.getElementById("adb-date-to")?.value || "";
    return { from, to };
  }

  function getStaleDays() {
    const value = document.getElementById("adb-stale")?.value || "";
    const days = Number(value);
    return Number.isFinite(days) && days > 0 ? days : 0;
  }

  function staleCutoffMs(days = getStaleDays()) {
    if (!days) return 0;
    return Date.now() - days * 24 * 60 * 60 * 1000;
  }

  function matchesStale(dateMs) {
    const days = getStaleDays();
    if (!days) return true;
    if (!dateMs) return false;
    return dateMs < staleCutoffMs(days);
  }

  function matchesDate(dateMs) {
    const { from, to } = getDateRange();
    if (!from && !to) return true;
    if (!dateMs) return false;
    let start = from
      ? parseDateMs(`${from}T00:00:00`)
      : Number.NEGATIVE_INFINITY;
    let end = to ? parseDateMs(`${to}T23:59:59.999`) : Number.POSITIVE_INFINITY;
    if (start > end) [start, end] = [end, start];
    return dateMs >= start && dateMs <= end;
  }

  function isPathCollapsed(path) {
    if (!path) return false;
    const parts = path.split("/");
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (STATE.collapsed.has(acc)) return true;
    }
    return STATE.collapsed.has(path);
  }

  function toggleFolderCollapsed(path) {
    if (isPathCollapsed(path)) {
      const parts = path.split("/");
      let acc = "";
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        STATE.collapsed.delete(acc);
      }
      STATE.collapsed.delete(path);
      return;
    }
    STATE.collapsed.add(path);
  }

  function matchesFilter(branchName) {
    const filter = getFilterValue();
    return !filter || branchName.toLowerCase().includes(filter);
  }

  function matchesAuthor(author) {
    const filter = getAuthorFilter();
    return !filter || (author || "").toLowerCase().includes(filter);
  }

  function visibleBranches() {
    return branchEntries().filter(
      (x) =>
        matchesFilter(x.name) &&
        matchesAuthor(x.author) &&
        matchesDate(x.dateMs) &&
        matchesStale(x.dateMs),
    );
  }

  function ensurePanel() {
    if (!STATE.enabled) return;
    if (document.getElementById("adb-panel")) return;

    const panel = document.createElement("section");
    panel.id = "adb-panel";
    panel.innerHTML = `
      <header id="adb-panel-header">
        <strong>Select branches to delete</strong>
        <div id="adb-header-actions">
          <span id="adb-status">Loading branches…</span>
          <button type="button" id="adb-close" title="Close" aria-label="Close branch deleter">×</button>
        </div>
      </header>
      <div id="adb-list-head">
        <span class="adb-col-branch">Branch</span>
        <span class="adb-col-author">Author</span>
        <span class="adb-col-date">Authored</span>
      </div>
      <div id="adb-list" role="list"></div>
      <footer id="adb-toolbar">
        <div class="adb-toolbar-row">
          <input id="adb-filter" type="search" placeholder="Filter branches..." aria-label="Filter branches">
          <input id="adb-author-filter" type="search" placeholder="Filter by author..." aria-label="Filter by author">
          <label class="adb-date-filter">From
            <input id="adb-date-from" type="date" aria-label="Authored from date">
          </label>
          <label class="adb-date-filter">To
            <input id="adb-date-to" type="date" aria-label="Authored to date">
          </label>
          <label class="adb-stale-filter">Stale
            <select id="adb-stale" aria-label="Show branches stale for">
              <option value="">Off</option>
              <option value="30">30 days</option>
              <option value="60">60 days</option>
              <option value="90">90 days</option>
              <option value="180">180 days</option>
            </select>
          </label>
        </div>
        <div class="adb-toolbar-row">
          <button type="button" id="adb-select-all">Select all visible</button>
          <button type="button" id="adb-clear">Clear</button>
          <span id="adb-count">0 selected</span>
          <button type="button" id="adb-delete" disabled>Delete selected</button>
        </div>
      </footer>
    `;
    document.body.appendChild(panel);

    panel
      .querySelector("#adb-select-all")
      .addEventListener("click", selectAllVisible);
    panel.querySelector("#adb-clear").addEventListener("click", clearSelection);
    panel
      .querySelector("#adb-delete")
      .addEventListener("click", deleteSelected);
    panel.querySelector("#adb-close").addEventListener("click", closePanel);
    const rerender = () => {
      renderList();
      updateToolbar();
    };
    panel.querySelector("#adb-filter").addEventListener("input", rerender);
    panel
      .querySelector("#adb-author-filter")
      .addEventListener("input", rerender);
    panel.querySelector("#adb-date-from").addEventListener("change", rerender);
    panel.querySelector("#adb-date-to").addEventListener("change", rerender);
    panel.querySelector("#adb-date-from").addEventListener("input", rerender);
    panel.querySelector("#adb-date-to").addEventListener("input", rerender);
    panel.querySelector("#adb-stale").addEventListener("change", rerender);
  }

  function closePanel() {
    STATE.enabled = false;
    removePanel();
    chrome.storage.local.set({ enabled: false });
  }

  function removePanel() {
    document.getElementById("adb-panel")?.remove();
    STATE.selected.clear();
  }

  function setStatus(text) {
    const status = document.getElementById("adb-status");
    if (status) status.textContent = text;
  }

  function refreshStatusCounts() {
    if (STATE.loadError || STATE.loading) return;
    const total = branchEntries().length;
    const staleDays = getStaleDays();
    if (staleDays) {
      const staleCount = visibleBranches().length;
      setStatus(`${staleCount} stale (${staleDays}d) of ${total} in this repo`);
      return;
    }
    setStatus(`${total} branch${total === 1 ? "" : "es"} in this repo`);
  }

  function updateToolbar() {
    const count = STATE.selected.size;
    const countEl = document.getElementById("adb-count");
    const deleteBtn = document.getElementById("adb-delete");
    if (countEl) countEl.textContent = `${count} selected`;
    if (deleteBtn) deleteBtn.disabled = count === 0;
  }

  function toggleBranch(name, objectId, checked) {
    if (isProtected(name)) return;
    if (checked) STATE.selected.set(name, { objectId });
    else STATE.selected.delete(name);
    updateToolbar();
  }

  function selectAllVisible() {
    for (const branch of visibleBranches()) {
      if (isProtected(branch.name)) continue;
      STATE.selected.set(branch.name, { objectId: branch.objectId });
    }
    renderList();
    updateToolbar();
  }

  function clearSelection() {
    STATE.selected.clear();
    renderList();
    updateToolbar();
  }

  function createBranchItem(node, depth) {
    const branch = node.branch;
    const protectedBranch = isProtected(branch.name);
    const selected = STATE.selected.has(branch.name);

    const item = document.createElement("label");
    item.className = "adb-item";
    item.style.paddingLeft = `${12 + depth * 16}px`;
    item.setAttribute("role", "listitem");
    if (protectedBranch) item.classList.add("is-protected");
    if (selected) item.classList.add("is-selected");

    const checkWrap = document.createElement("span");
    checkWrap.className = "adb-check-wrap";

    const box = document.createElement("span");
    box.className = "adb-box";
    box.setAttribute("aria-hidden", "true");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "adb-checkbox";
    checkbox.checked = selected;
    checkbox.disabled = protectedBranch;
    checkbox.dataset.branchName = branch.name;
    checkbox.dataset.objectId = branch.objectId;
    checkbox.setAttribute("aria-label", `Select branch ${branch.name}`);

    checkbox.addEventListener("change", () => {
      toggleBranch(branch.name, branch.objectId, checkbox.checked);
      item.classList.toggle("is-selected", checkbox.checked);
    });

    checkWrap.append(checkbox, box);

    const name = document.createElement("span");
    name.className = "adb-name";
    name.textContent = node.name;
    name.title = branch.name;

    const author = document.createElement("span");
    author.className = "adb-author";
    author.textContent = protectedBranch ? "protected" : branch.author || "—";
    author.title = author.textContent;

    const date = document.createElement("span");
    date.className = "adb-date";
    date.textContent = branch.date || "—";
    date.title = branch.date || "";

    item.append(checkWrap, name, author, date);
    return item;
  }

  function expandFolderTree(node) {
    if (node.type !== "folder") return;
    STATE.collapsed.delete(node.path);
    for (const child of node.children || []) expandFolderTree(child);
  }

  function createFolderItem(node, depth) {
    const collapsed = isPathCollapsed(node.path);
    const branches = folderBranches(node);
    const selectable = branches.filter((b) => !isProtected(b.name));
    const selectedCount = selectable.filter((b) =>
      STATE.selected.has(b.name),
    ).length;
    const allSelected =
      selectable.length > 0 && selectedCount === selectable.length;
    const someSelected = selectedCount > 0 && !allSelected;

    const item = document.createElement("div");
    item.className = "adb-item adb-folder";
    item.style.paddingLeft = `${12 + depth * 16}px`;
    if (allSelected) item.classList.add("is-selected");
    if (someSelected) item.classList.add("is-partial");

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "adb-toggle";
    toggle.textContent = collapsed ? "▸" : "▾";
    toggle.setAttribute(
      "aria-label",
      collapsed ? `Expand ${node.name}` : `Collapse ${node.name}`,
    );
    toggle.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    toggle.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleFolderCollapsed(node.path);
      renderList();
    });

    const checkWrap = document.createElement("label");
    checkWrap.className = "adb-check-wrap";
    checkWrap.title = `Select all branches in ${node.name}`;

    const box = document.createElement("span");
    box.className = "adb-box";
    box.setAttribute("aria-hidden", "true");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "adb-checkbox adb-folder-check";
    checkbox.checked = allSelected;
    checkbox.indeterminate = someSelected;
    checkbox.disabled = selectable.length === 0;
    checkbox.setAttribute("aria-label", `Select all branches in ${node.name}`);
    checkbox.addEventListener("click", (event) => event.stopPropagation());
    checkbox.addEventListener("change", () => {
      const shouldSelect = checkbox.checked;
      for (const branch of selectable) {
        toggleBranch(branch.name, branch.objectId, shouldSelect);
      }
      if (shouldSelect) expandFolderTree(node);
      renderList();
      updateToolbar();
    });

    checkWrap.append(checkbox, box);
    checkWrap.addEventListener("click", (event) => event.stopPropagation());

    const name = document.createElement("span");
    name.className = "adb-name adb-folder-name";
    name.textContent = node.name;

    const author = document.createElement("span");
    author.className = "adb-author";
    author.textContent = `${branches.length} branch${branches.length === 1 ? "" : "es"}`;

    const date = document.createElement("span");
    date.className = "adb-date";
    date.textContent = "";

    item.append(toggle, checkWrap, name, author, date);
    item.addEventListener("click", (event) => {
      if (event.target.closest("input, .adb-toggle, .adb-check-wrap")) return;
      toggle.click();
    });
    return { item, collapsed };
  }

  function appendTree(frag, nodes, depth) {
    for (const node of nodes) {
      if (node.type === "branch") {
        frag.appendChild(createBranchItem(node, depth));
        continue;
      }

      const { item, collapsed } = createFolderItem(node, depth);
      frag.appendChild(item);
      if (!collapsed) appendTree(frag, node.children || [], depth + 1);
    }
  }

  function renderList() {
    const list = document.getElementById("adb-list");
    if (!list) return;
    const scrollTop = list.scrollTop;

    list.replaceChildren();

    if (STATE.loadError) {
      const empty = document.createElement("div");
      empty.className = "adb-empty";
      empty.textContent = STATE.loadError;
      list.appendChild(empty);
      return;
    }

    const branches = visibleBranches();
    if (!branches.length) {
      const empty = document.createElement("div");
      empty.className = "adb-empty";
      const staleDays = getStaleDays();
      empty.textContent = STATE.refs.length
        ? staleDays
          ? `No branches older than ${staleDays} days.`
          : "No branches match this filter."
        : STATE.loading
          ? "Loading branches…"
          : "No branches found.";
      list.appendChild(empty);
      refreshStatusCounts();
      return;
    }

    const frag = document.createDocumentFragment();
    appendTree(frag, buildTree(branches), 0);
    list.appendChild(frag);
    list.scrollTop = scrollTop;
    refreshStatusCounts();
  }

  async function loadCommitMeta() {
    for (const ref of STATE.refs) {
      const name = normalizeBranchName(ref.name);
      rememberMeta(name, ref.objectId, ref.creator?.displayName || "", "");
    }

    try {
      const { data } = await apiFetch(`/stats/branches?api-version=7.1`);
      for (const stat of data?.value || []) {
        const name = normalizeBranchName(stat.name);
        rememberMeta(
          name,
          stat.commit?.commitId || "",
          stat.commit?.author?.name || "",
          stat.commit?.author?.date || stat.commit?.committer?.date || "",
        );
      }
    } catch {}

    const missing = STATE.refs.filter((ref) => {
      const name = normalizeBranchName(ref.name);
      return (
        !dateOf({ name, objectId: ref.objectId || "" }) ||
        !authorOf({ name, objectId: ref.objectId || "" })
      );
    });
    if (!missing.length) return;

    try {
      const ids = [
        ...new Set(missing.map((ref) => ref.objectId).filter(Boolean)),
      ];
      const byId = new Map();
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const { data } = await apiFetch(`/commitsbatch?api-version=7.1`, {
          method: "POST",
          body: JSON.stringify({ ids: chunk, includeIdentities: true }),
        });
        const commits = Array.isArray(data) ? data : data?.value || [];
        for (const commit of commits) {
          if (!commit.commitId) continue;
          byId.set(String(commit.commitId).toLowerCase(), {
            author: commit.author?.name || "",
            date: commit.author?.date || commit.committer?.date || "",
          });
        }
      }
      for (const ref of missing) {
        const meta = byId.get(String(ref.objectId || "").toLowerCase());
        if (!meta) continue;
        rememberMeta(
          normalizeBranchName(ref.name),
          ref.objectId,
          meta.author,
          meta.date,
        );
      }
    } catch {}
  }

  async function loadBranches(force = false) {
    if (!STATE.enabled) return;
    ensurePanel();
    STATE.loading = true;
    setStatus("Loading branches…");
    renderList();

    try {
      await getRefs(force);
      const total = branchEntries().length;
      setStatus(`${total} branch${total === 1 ? "" : "es"} in this repo`);
      renderList();
      updateToolbar();
      await loadCommitMeta();
      renderList();
    } catch (error) {
      STATE.loadError = `Could not load branches. ${error.message}`;
      setStatus("Failed to load branches");
      renderList();
    } finally {
      STATE.loading = false;
      refreshStatusCounts();
    }
  }

  async function currentObjectId(branchName, refs) {
    const wanted =
      `refs/heads/${normalizeBranchName(branchName)}`.toLowerCase();
    const ref = (refs || STATE.refs).find(
      (r) => String(r.name || "").toLowerCase() === wanted,
    );
    return ref?.objectId || null;
  }

  async function tryUnlock(refName, objectId) {
    await postRefUpdates([
      {
        name: refName,
        oldObjectId: objectId,
        newObjectId: objectId,
        isLocked: false,
      },
    ]);
  }

  async function deleteOneBranch(branchName, objectId) {
    const refName = `refs/heads/${normalizeBranchName(branchName)}`;

    const attempt = async (oldObjectId) => {
      const { results, httpOk, message } = await postRefUpdates([
        {
          name: refName,
          oldObjectId,
          newObjectId: ZERO_SHA,
        },
      ]);
      const result = results[0];
      if (result?.success) return { ok: true };
      const status = result?.updateStatus || "";
      const detail = result?.customMessage || message;
      if (!result && httpOk) return { ok: true };
      return { ok: false, status, message: detail };
    };

    let outcome = await attempt(objectId);

    if (
      !outcome.ok &&
      /staleoldobjectid/i.test(`${outcome.status} ${outcome.message}`)
    ) {
      try {
        const refs = await getRefs(true);
        const fresh = await currentObjectId(branchName, refs);
        if (fresh) outcome = await attempt(fresh);
      } catch {}
    }

    if (
      !outcome.ok &&
      /lockexists|\blocked\b/i.test(`${outcome.status} ${outcome.message}`)
    ) {
      try {
        await tryUnlock(refName, objectId);
        outcome = await attempt(objectId);
      } catch {}
    }

    if (outcome.ok) return { ok: true, name: branchName };
    return {
      ok: false,
      name: branchName,
      reason: deleteFailureReason(outcome.status, outcome.message),
    };
  }

  async function runPool(items, limit, worker) {
    const results = new Array(items.length);
    let next = 0;
    async function run() {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await worker(items[index], index);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, run),
    );
    return results;
  }

  async function deleteSelected() {
    const entries = [...STATE.selected.entries()];
    if (!entries.length) return;

    const names = entries.map(([name]) => name);
    const preview = names
      .slice(0, 15)
      .map((x) => `• ${x}`)
      .join("\n");
    const extra =
      names.length > 15 ? `\n• ...and ${names.length - 15} more` : "";

    const confirmed = confirm(
      `You are about to DELETE ${names.length} branch${names.length === 1 ? "" : "es"} from Azure DevOps.\n\n` +
        `${preview}${extra}\n\n` +
        `Branches that cannot be deleted (policies, force-delete, permissions) will be skipped so the rest can still be removed.\n\nContinue?`,
    );
    if (!confirmed) return;

    const button = document.getElementById("adb-delete");
    if (button) {
      button.disabled = true;
      button.textContent = "Deleting...";
    }

    const skipped = [];
    const work = [];

    try {
      const refs = await getRefs(true);

      for (const [branchName, meta] of entries) {
        if (isProtected(branchName)) {
          skipped.push(`${branchName} (protected)`);
          continue;
        }

        const objectId =
          (await currentObjectId(branchName, refs)) || meta?.objectId;
        if (!objectId) {
          skipped.push(`${branchName} (not found)`);
          continue;
        }

        work.push({ branchName, objectId });
      }

      if (!work.length) {
        const message = skipped.length
          ? `No branches were deleted.\n\nOmitted: ${skipped.join("; ")}`
          : "No selected branches are eligible for deletion.";
        alert(message);
        if (button) {
          button.disabled = false;
          button.textContent = "Delete selected";
        }
        updateToolbar();
        return;
      }

      let finished = 0;
      const outcomes = await runPool(work, 4, async (item) => {
        const result = await deleteOneBranch(item.branchName, item.objectId);
        finished += 1;
        if (button)
          button.textContent = `Deleting ${finished}/${work.length}...`;
        return result;
      });

      const succeeded = outcomes.filter((x) => x.ok).map((x) => x.name);
      const failed = outcomes
        .filter((x) => !x.ok)
        .map((x) => `${x.name} (${x.reason})`);

      const parts = [];
      if (succeeded.length) {
        parts.push(
          `Deleted ${succeeded.length} branch${succeeded.length === 1 ? "" : "es"}.`,
        );
      } else {
        parts.push("No branches were deleted.");
      }
      if (failed.length)
        parts.push(`Skipped ${failed.length}: ${failed.join("; ")}`);
      if (skipped.length) parts.push(`Omitted: ${skipped.join("; ")}`);

      alert(parts.join("\n\n"));

      if (succeeded.length) {
        location.reload();
        return;
      }

      if (button) {
        button.disabled = false;
        button.textContent = "Delete selected";
      }
      updateToolbar();
    } catch (error) {
      console.error("[Azure Branch Deleter]", error);
      alert(`Branch deletion failed.\n\n${error.message}`);
      if (button) {
        button.disabled = false;
        button.textContent = "Delete selected";
      }
      updateToolbar();
    }
  }

  async function applySettings(settings) {
    STATE.enabled = Boolean(settings.enabled);
    STATE.protectedBranches = new Set(
      (settings.protectedBranches || DEFAULT_PROTECTED)
        .map((x) => normalizeBranchName(x).toLowerCase())
        .filter(Boolean),
    );

    if (STATE.enabled) {
      STATE.apiRoot = "";
      await loadBranches(true);
    } else {
      removePanel();
    }
  }

  chrome.storage.local.get(
    { enabled: false, protectedBranches: DEFAULT_PROTECTED },
    applySettings,
  );

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    chrome.storage.local.get(
      { enabled: false, protectedBranches: DEFAULT_PROTECTED },
      applySettings,
    );
  });
})();
