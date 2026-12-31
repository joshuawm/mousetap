// SPDX-License-Identifier: Apache-2.0

(() => {
  const MAX_INLINE_ITEMS = 6;
  const MAX_INLINE_CHARS = 72;

  function isDVal(x) {
    return Boolean(x && typeof x === "object" && !Array.isArray(x) && typeof x.k === "string");
  }

  function isRichDVal(x) {
    return isDVal(x) && (x.k === "tree" || x.k === "list");
  }

  function isPrimitiveDVal(x) {
    if (!isDVal(x)) return true;
    return (
      x.k === "null" ||
      x.k === "bool" ||
      x.k === "int" ||
      x.k === "float" ||
      x.k === "char" ||
      x.k === "str" ||
      x.k === "bytes" ||
      x.k === "unavail" ||
      x.k === "raw"
    );
  }

  function is2DPrimitiveSeq(x) {
    if (!isDVal(x) || x.k !== "seq" || x.items.length === 0) return false;
    if (x.sub && x.sub !== "array") return false;
    let maxCols = 0;
    for (const item of x.items) {
      const row = pages.get(item) ?? item;
      if (!isDVal(row) || row.k !== "seq") return false;
      if (row.items.length > maxCols) maxCols = row.items.length;
      for (const cell of row.items) {
        if (!isPrimitiveDVal(cell)) return false;
      }
    }
    return maxCols > 0;
  }

  function dvalEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (a.k !== b.k) return false;
    try {
      const omitRef = (key, value) => key === "ref" ? undefined : value;
      return JSON.stringify(a, omitRef) === JSON.stringify(b, omitRef);
    } catch {
      return false;
    }
  }

  function nodeLabel(v) {
    if (v === null || v === undefined) return "null";
    if (!isDVal(v)) return String(v);
    switch (v.k) {
      case "null": return "null";
      case "bool": return String(v.v);
      case "int": return v.v;
      case "float": return String(v.v);
      case "char": return `'${v.v}'`;
      case "str": return v.v.length > 10 ? v.v.slice(0, 9) + "…" : v.v;
      default: return formatText(v, 1);
    }
  }

  function formatText(v, depth = 0) {
    if (!isDVal(v)) {
      if (v === null || v === undefined) return "null";
      return typeof v === "string" ? JSON.stringify(v) : String(v);
    }
    switch (v.k) {
      case "null":
        return v.t && (v.t === "None" || v.t === "nil" || v.t === "nullptr" || v.t === "undefined")
          ? v.t
          : "null";
      case "bool":
        return String(v.v);
      case "int":
        return v.v;
      case "float":
        return String(v.v);
      case "char":
        return typeof v.code === "number" ? `'${v.v}' (${v.code})` : `'${v.v}'`;
      case "str": {
        const s = JSON.stringify(v.v);
        return v.trunc ? `${s.slice(0, -1)}…"` : s;
      }
      case "bytes":
        return `bytes(${v.len}) ${v.v}`;
      case "seq": {
        const open = v.sub === "tuple" ? "(" : "[";
        const close = v.sub === "tuple" ? ")" : "]";
        if (depth >= 2 && v.len > 0) return `${open}…${v.len}${close}`;
        const parts = [];
        let chars = 0;
        const limit = Math.min(v.items.length, MAX_INLINE_ITEMS);
        for (let i = 0; i < limit; i++) {
          const s = formatText(v.items[i], depth + 1);
          if (i > 0 && chars + s.length > MAX_INLINE_CHARS) {
            parts.push("…");
            break;
          }
          parts.push(s);
          chars += s.length + 2;
        }
        if (parts.length < v.len && parts[parts.length - 1] !== "…") {
          parts.push(`…+${v.len - parts.length}`);
        }
        return `${open}${parts.join(", ")}${close}`;
      }
      case "set": {
        if (depth >= 2 && v.len > 0) return `{…${v.len}}`;
        const parts = [];
        let chars = 0;
        const limit = Math.min(v.items.length, MAX_INLINE_ITEMS);
        for (let i = 0; i < limit; i++) {
          const s = formatText(v.items[i], depth + 1);
          if (i > 0 && chars + s.length > MAX_INLINE_CHARS) {
            parts.push("…");
            break;
          }
          parts.push(s);
          chars += s.length + 2;
        }
        if (parts.length < v.len && parts[parts.length - 1] !== "…") {
          parts.push(`…+${v.len - parts.length}`);
        }
        return `{${parts.join(", ")}}`;
      }
      case "map": {
        if (depth >= 2 && v.len > 0) return `{…${v.len}}`;
        const parts = [];
        let chars = 0;
        const limit = Math.min(v.entries.length, MAX_INLINE_ITEMS);
        for (let i = 0; i < limit; i++) {
          const [ek, ev] = v.entries[i];
          const s = `${formatText(ek, depth + 1)} => ${formatText(ev, depth + 1)}`;
          if (i > 0 && chars + s.length > MAX_INLINE_CHARS) {
            parts.push("…");
            break;
          }
          parts.push(s);
          chars += s.length + 2;
        }
        if (parts.length < v.len && parts[parts.length - 1] !== "…") {
          parts.push(`…+${v.len - parts.length}`);
        }
        return `{${parts.join(", ")}}`;
      }
      case "struct": {
        if (v.summary) return v.summary;
        if (depth >= 2 && v.fields.length > 0) return `${v.t}{…}`;
        const parts = [];
        let chars = 0;
        const limit = Math.min(v.fields.length, MAX_INLINE_ITEMS);
        for (let i = 0; i < limit; i++) {
          const [fn, fv] = v.fields[i];
          const s = `${fn}: ${formatText(fv, depth + 1)}`;
          if (i > 0 && chars + s.length > MAX_INLINE_CHARS) {
            parts.push("…");
            break;
          }
          parts.push(s);
          chars += s.length + 2;
        }
        if ((parts.length < (v.len ?? v.fields.length) || v.ref != null) && parts.at(-1) !== "…") {
          parts.push("…");
        }
        return `{${parts.join(", ")}}`;
      }
      case "enum": {
        if (v.payload !== undefined) return `${v.variant}(${formatText(v.payload, depth + 1)})`;
        if (v.fields && v.fields.length > 0) {
          const fs = v.fields.slice(0, 4).map(([k, val]) => `${k}: ${formatText(val, depth + 1)}`);
          return `${v.variant} { ${fs.join(", ")} }`;
        }
        return v.variant;
      }
      case "ptr":
        return v.target !== undefined ? `${v.addr} -> ${formatText(v.target, depth + 1)}` : v.addr;
      case "tree":
        return `TreeNode(${nodeLabel(v.val)})`;
      case "list":
        return `ListNode(${nodeLabel(v.val)})`;
      case "fn":
        return `fn ${v.name}`;
      case "unavail":
        return `<${v.reason || "unavailable"}>`;
      case "raw":
        return v.text;
      default:
        return JSON.stringify(v);
    }
  }

  function typeBadgeText(v) {
    if (!isDVal(v)) return "";
    switch (v.k) {
      case "seq": {
        const base = v.t || (v.sub && v.sub !== "array" ? v.sub : "");
        return base ? `${base}(${v.len})` : `(${v.len})`;
      }
      case "set":
        return `${v.t || "Set"}(${v.len})`;
      case "map":
        return `${v.t || "Map"}(${v.len})`;
      case "struct":
        return v.t || "Object";
      case "enum":
        return v.t || "";
      case "ptr":
        return v.t || "ptr";
      case "bytes":
        return v.t || `bytes(${v.len})`;
      case "tree":
        return v.t && v.t !== "TreeNode" ? v.t : "";
      case "list":
        return v.t && v.t !== "ListNode" ? v.t : "";
      default:
        return v.t || "";
    }
  }

  function isExpandable(v) {
    if (!isDVal(v)) return false;
    switch (v.k) {
      case "seq":
      case "set":
        return v.len > 0 || v.items.length > 0 || v.ref !== undefined;
      case "map":
        return v.len > 0 || v.entries.length > 0 || v.ref !== undefined;
      case "struct":
        return v.fields.length > 0 || v.len > 0 || v.ref !== undefined;
      case "enum":
        return v.payload !== undefined || (Array.isArray(v.fields) && v.fields.length > 0);
      case "ptr":
        return v.target !== undefined || v.ref !== undefined;
      default:
        return false;
    }
  }

  function renderTreeSvg(treeArr) {
    if (!Array.isArray(treeArr) || treeArr.length === 0) {
      const empty = document.createElement("span");
      empty.className = "val-null";
      empty.textContent = "empty tree";
      return empty;
    }

    const unwrap = (x) => {
      if (x === null || x === undefined) return null;
      if (isDVal(x)) {
        if (x.k === "null") return null;
        if (x.k === "raw" && x.text === "<cycle>") return "<cycle>";
        return nodeLabel(x);
      }
      return x;
    };

    const nodes = [];
    const rootVal = unwrap(treeArr[0]);
    if (rootVal === null) {
      const empty = document.createElement("span");
      empty.className = "val-null";
      empty.textContent = "empty tree";
      return empty;
    }
    const root = { id: 0, val: rootVal, left: null, right: null, depth: 0, x: 0 };
    nodes.push(root);
    const q = [root];
    let idx = 1;

    while (q.length > 0 && idx < treeArr.length) {
      const cur = q.shift();
      if (cur.val === "<cycle>") continue;
      if (idx < treeArr.length) {
        const lv = unwrap(treeArr[idx++]);
        if (lv !== null) {
          const leftNode = { id: nodes.length, val: lv, left: null, right: null, depth: cur.depth + 1, x: 0 };
          cur.left = leftNode;
          nodes.push(leftNode);
          q.push(leftNode);
        }
      }
      if (idx < treeArr.length) {
        const rv = unwrap(treeArr[idx++]);
        if (rv !== null) {
          const rightNode = { id: nodes.length, val: rv, left: null, right: null, depth: cur.depth + 1, x: 0 };
          cur.right = rightNode;
          nodes.push(rightNode);
          q.push(rightNode);
        }
      }
    }

    let order = 0;
    let maxDepth = 0;
    function layout(node) {
      if (!node) return;
      maxDepth = Math.max(maxDepth, node.depth);
      layout(node.left);
      node.x = order++;
      layout(node.right);
    }
    layout(root);

    const nodeR = 12;
    const stepX = 32;
    const stepY = 36;
    const padX = 20;
    const padY = 18;
    const width = Math.max(110, (order - 1) * stepX + padX * 2);
    const height = maxDepth * stepY + padY * 2;

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "tree-svg");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const cx = (n) => padX + n.x * stepX;
    const cy = (n) => padY + n.depth * stepY;

    for (const n of nodes) {
      for (const child of [n.left, n.right]) {
        if (!child) continue;
        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("class", "tree-edge");
        line.setAttribute("x1", String(cx(n)));
        line.setAttribute("y1", String(cy(n)));
        line.setAttribute("x2", String(cx(child)));
        line.setAttribute("y2", String(cy(child)));
        svg.appendChild(line);
      }
    }

    for (const n of nodes) {
      const circle = document.createElementNS(svgNS, "circle");
      const isRoot = n.id === 0;
      const isCycle = n.val === "<cycle>";
      circle.setAttribute("class", `tree-node-circle${isRoot ? " root" : ""}${isCycle ? " cycle" : ""}`);
      circle.setAttribute("cx", String(cx(n)));
      circle.setAttribute("cy", String(cy(n)));
      circle.setAttribute("r", String(nodeR));
      svg.appendChild(circle);

      const text = document.createElementNS(svgNS, "text");
      text.setAttribute("class", "tree-node-text");
      text.setAttribute("x", String(cx(n)));
      text.setAttribute("y", String(cy(n)));
      text.textContent = isCycle ? "↺" : String(n.val);
      svg.appendChild(text);
    }

    return svg;
  }

  function renderListDiagram(listArr, cycleTo, truncated = false) {
    const wrap = document.createElement("div");
    wrap.className = "list-diagram";

    if (!Array.isArray(listArr) || listArr.length === 0) {
      const nul = document.createElement("span");
      nul.className = "list-null";
      nul.textContent = "null";
      wrap.appendChild(nul);
      return wrap;
    }

    listArr.forEach((rawItem, idx) => {
      if (idx > 0) {
        const arrow = document.createElement("span");
        arrow.className = "list-arrow";
        arrow.textContent = "→";
        wrap.appendChild(arrow);
      }
      const item = isDVal(rawItem) ? nodeLabel(rawItem) : rawItem;
      if (item === "<cycle>" || item === "...") {
        const badge = document.createElement("span");
        badge.className = "list-null";
        badge.textContent = item;
        wrap.appendChild(badge);
        return;
      }
      const box = document.createElement("div");
      box.className = `list-node${idx === 0 ? " head" : ""}${cycleTo === idx ? " cycle-target" : ""}`;
      const valEl = document.createElement("span");
      valEl.className = "list-node-val";
      valEl.textContent = String(item);
      const nextEl = document.createElement("span");
      nextEl.className = "list-node-next";
      nextEl.textContent = "•";
      box.appendChild(valEl);
      box.appendChild(nextEl);
      wrap.appendChild(box);
    });

    const lastRaw = listArr[listArr.length - 1];
    const last = isDVal(lastRaw) ? nodeLabel(lastRaw) : lastRaw;
    if (typeof cycleTo === "number") {
      const arrow = document.createElement("span");
      arrow.className = "list-arrow";
      arrow.textContent = "→";
      const cyc = document.createElement("span");
      cyc.className = "list-cycle";
      cyc.textContent = `↺ [${cycleTo}]`;
      wrap.appendChild(arrow);
      wrap.appendChild(cyc);
    } else if (!["<cycle>", "<invalid>", "...", "…"].includes(last) && lastRaw?.k !== "unavail") {
      const arrow = document.createElement("span");
      arrow.className = "list-arrow";
      arrow.textContent = "→";
      const nul = document.createElement("span");
      nul.className = "list-null";
      nul.textContent = truncated ? "…" : "null";
      wrap.appendChild(arrow);
      wrap.appendChild(nul);
    }

    return wrap;
  }

  function renderGrid2D(rows) {
    const tbl = document.createElement("table");
    tbl.className = "dv-grid";
    let maxCols = 0;
    for (const r of rows) {
      if (r.items.length > maxCols) maxCols = r.items.length;
    }
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    const corner = document.createElement("th");
    corner.className = "dv-grid-idx";
    corner.textContent = "";
    hr.appendChild(corner);
    for (let c = 0; c < maxCols; c++) {
      const th = document.createElement("th");
      th.className = "dv-grid-idx";
      th.textContent = String(c);
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    tbl.appendChild(thead);

    const tbody = document.createElement("tbody");
    rows.forEach((row, rIdx) => {
      const tr = document.createElement("tr");
      const rth = document.createElement("th");
      rth.className = "dv-grid-idx";
      rth.textContent = String(rIdx);
      tr.appendChild(rth);
      for (let c = 0; c < maxCols; c++) {
        const td = document.createElement("td");
        td.className = "dv-grid-cell";
        if (c < row.items.length) {
          td.appendChild(renderPrimitiveSpan(row.items[c]));
        } else if (c < row.len) {
          td.textContent = "…";
        }
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    return tbl;
  }

  function renderPrimitiveSpan(v) {
    const span = document.createElement("span");
    if (!isDVal(v)) {
      span.className = "val-json";
      span.textContent = JSON.stringify(v);
      return span;
    }
    switch (v.k) {
      case "null":
        span.className = "val-null";
        span.textContent = formatText(v);
        break;
      case "bool":
        span.className = "val-bool";
        span.textContent = String(v.v);
        break;
      case "int":
      case "float":
        span.className = "val-num";
        span.textContent = String(v.v);
        break;
      case "char":
        span.className = "val-str";
        span.textContent = formatText(v);
        break;
      case "str":
      case "bytes":
        span.className = "val-str";
        span.textContent = formatText(v);
        break;
      case "fn":
        span.className = "dv-fn";
        span.textContent = formatText(v);
        break;
      case "unavail":
        span.className = "val-null";
        span.textContent = formatText(v);
        break;
      case "raw":
        span.className = "val-json";
        span.textContent = v.text;
        break;
      default:
        span.className = "val-json";
        span.textContent = formatText(v);
        break;
    }
    return span;
  }

  function appendChildRow(parent, labelEl, childVal, opts) {
    const row = document.createElement("div");
    row.className = "dv-child-row";
    if (isExpandable(childVal) || isRichDVal(childVal)) {
      row.appendChild(renderNode(childVal, opts, labelEl));
    } else {
      const line = document.createElement("div");
      line.className = "dv-line";
      const spacer = document.createElement("span");
      spacer.className = "dv-chev-spacer";
      line.appendChild(spacer);
      line.appendChild(labelEl);
      const sep = document.createElement("span");
      sep.className = "dv-sep";
      sep.textContent = ":";
      line.appendChild(sep);
      line.appendChild(renderPrimitiveSpan(childVal));
      const badge = typeBadgeText(childVal);
      if (badge) {
        const b = document.createElement("span");
        b.className = "dv-type";
        b.textContent = badge;
        line.appendChild(b);
      }
      row.appendChild(line);
    }
    parent.appendChild(row);
  }

  function makeKeyLabel(text, cls = "dv-key") {
    const el = document.createElement("span");
    el.className = cls;
    el.textContent = text;
    return el;
  }

  // Keep paged children separate from the initial stopped event used to
  // highlight changes. Grid and tree views share a copy for each node.
  const pages = new WeakMap();
  const pending = new WeakMap();
  const pageErrors = new WeakMap();
  const pageSize = 32;

  function pageFor(value) {
    if (!pages.has(value)) pages.set(value, { ...value });
    return pages.get(value);
  }

  function childKey(v) {
    if (v.k === "map") return "entries";
    if (v.k === "struct") return "fields";
    return "items";
  }

  function loadedCount(v) {
    if (v.k === "ptr") return v.target === undefined ? 0 : 1;
    return v[childKey(v)]?.length ?? 0;
  }

  function hasMore(v) {
    if (v.k === "ptr") return v.ref != null && v.target === undefined;
    return v.len != null ? loadedCount(v) < v.len : v.k === "struct" && v.ref != null;
  }

  async function readPage(v, opts) {
    if (opts.isCurrent && !opts.isCurrent()) throw new Error(opts.expiredMessage);
    const start = loadedCount(v);
    const extra = await opts.onExpand(v.ref, start, pageSize);
    if (opts.isCurrent && !opts.isCurrent()) throw new Error(opts.expiredMessage);
    const invalid = opts.isZh ? "变量分页无效" : "Invalid variable page";
    if (!isDVal(extra)) throw new Error(invalid);
    if (extra.k === "unavail") throw new Error(formatText(extra));
    if (v.k === "ptr") {
      const target = extra.k === "ptr" && extra.addr === v.addr ? extra.target : extra;
      if (!isDVal(target)) throw new Error(invalid);
      v.target = target;
      return;
    }
    const key = childKey(v);
    const next = extra[key];
    const total = extra.len ?? v.len;
    if (extra.k !== v.k || !Array.isArray(next) || !next.length || next.length > pageSize ||
        (extra.start != null && extra.start !== start) ||
        (v.len != null && total !== v.len) ||
        (total != null && (!Number.isSafeInteger(total) || start + next.length > total))) {
      throw new Error(invalid);
    }
    const valid = key === "items" ? next.every(isDVal) : next.every(pair =>
      Array.isArray(pair) && pair.length === 2 && isDVal(pair[1]) &&
      (key === "fields" ? typeof pair[0] === "string" : isDVal(pair[0])));
    if (!valid) throw new Error(invalid);
    v[key] = v[key].concat(next);
    // Older struct previews use a continuation ref instead of a field count.
    if (total != null) v.len = total;
    else if (extra.ref == null) delete v.ref;
  }

  function loadPage(v, opts) {
    if (!pending.has(v)) {
      pageErrors.delete(v);
      const task = readPage(v, opts)
        .catch(error => { pageErrors.set(v, error?.message || String(error)); })
        .finally(() => pending.delete(v));
      pending.set(v, task);
    }
    return pending.get(v);
  }

  function moreButton(container, v, opts, refresh, label, batch = [v]) {
    if (!hasMore(v)) return;
    const more = document.createElement("div");
    more.className = "dv-more";
    container.appendChild(more);
    const loaded = loadedCount(v);
    const total = v.len ?? (v.k === "ptr" ? 1 : "?");
    if (v.ref == null || typeof opts.onExpand !== "function") {
      more.textContent = `… (${loaded}/${total})`;
      return;
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dv-more-btn";
    const action = label || (opts.isZh ? "加载更多" : "Load more");
    btn.textContent = `${action} (${loaded}/${total})…`;
    more.appendChild(btn);
    if (opts.isCurrent && !opts.isCurrent()) {
      btn.disabled = true;
      btn.textContent = opts.expiredMessage;
      return;
    }
    const failed = batch.filter(row => pageErrors.has(row));
    if (failed.length) {
      const retry = opts.isZh ? "重试" : "Retry";
      btn.textContent = `${retry} · ${pageErrors.get(failed[0])}`;
    }
    // Keep successful pages if another row fails. A view opened mid-request
    // joins the existing reads and refreshes only while its button is mounted.
    async function load(rows) {
      btn.disabled = true;
      btn.textContent = opts.isZh ? "加载中…" : "Loading…";
      await Promise.all(rows.map(row => loadPage(row, opts)));
      if (container.contains(btn)) refresh();
    }
    btn.addEventListener("click", () => load(failed.length ? failed : batch));
    const loading = batch.filter(row => pending.has(row));
    if (loading.length) load(loading);
    return btn;
  }

  function populateGrid(box, v, opts, refresh) {
    const rows = v.items.map(pageFor);
    const scroll = document.createElement("div");
    scroll.className = "dv-grid-scroll";
    scroll.appendChild(renderGrid2D(rows));
    box.appendChild(scroll);
    const unfinished = rows.filter(hasMore);
    if (unfinished.length) {
      const label = opts.isZh ? "加载更多列" : "Load columns";
      // Resume any reads started in the tree. Otherwise advance the least
      // loaded rows first and keep concurrent requests bounded.
      const loading = unfinished.filter(row => pending.has(row));
      const batch = loading.length ? loading : unfinished.filter(row => row.ref != null)
        .sort((a, b) => a.items.length - b.items.length).slice(0, 8);
      moreButton(box, batch[0] ?? unfinished[0], opts, refresh, label, batch);
    }
    moreButton(box, v, opts, refresh, opts.isZh ? "加载更多行" : "Load rows");
    return scroll;
  }

  function populateChildren(box, v, opts, refresh, start = 0) {
    const field = (name, value) => appendChildRow(box, makeKeyLabel(name, "dv-field"), value, opts);
    if (v.k === "seq" || v.k === "set") {
      for (let i = start; i < v.items.length; i++) {
        const label = v.k === "seq" ? `[${i}]` : `#${i}`;
        appendChildRow(box, makeKeyLabel(label, "dv-idx"), v.items[i], opts);
      }
    } else if (v.k === "map") {
      for (const [key, value] of v.entries.slice(start)) {
        appendChildRow(box, makeKeyLabel(formatText(key, 1), "dv-map-key"), value, opts);
      }
    } else if (v.k === "struct") {
      for (const [name, value] of v.fields.slice(start)) field(name, value);
    } else if (v.k === "enum") {
      if (v.payload !== undefined) field("value", v.payload);
      for (const [name, value] of v.fields ?? []) field(name, value);
      return;
    } else if (v.k === "ptr" && v.target !== undefined) {
      field("*target", v.target);
    }
    return moreButton(box, v, opts, refresh);
  }

  function renderNode(v, opts = {}, prefixLabelEl = null) {
    const wrap = document.createElement("div");
    wrap.className = `dv-node${opts.changed ? " dv-changed" : ""}`;

    if (!isDVal(v)) {
      const line = document.createElement("div");
      line.className = "dv-line";
      if (prefixLabelEl) {
        line.appendChild(prefixLabelEl);
        const sep = document.createElement("span");
        sep.className = "dv-sep";
        sep.textContent = "=";
        line.appendChild(sep);
      }
      line.appendChild(renderPrimitiveSpan(v));
      wrap.appendChild(line);
      return wrap;
    }

    if (v.k === "tree") {
      const line = document.createElement("div");
      line.className = "dv-line";
      if (prefixLabelEl) {
        line.appendChild(prefixLabelEl);
        const sep = document.createElement("span");
        sep.className = "dv-sep";
        sep.textContent = "=";
        line.appendChild(sep);
      }
      const meta = document.createElement("span");
      meta.className = "dv-type";
      meta.textContent = `TreeNode(${nodeLabel(v.val)})`;
      line.appendChild(meta);
      wrap.appendChild(line);

      const fields = document.createElement("div");
      fields.className = "dv-tree-fields";
      for (const [name, value] of [["val", v.val], ["left", v.nodes[1]], ["right", v.nodes[2]]]) {
        const field = document.createElement("span");
        field.className = "dv-tree-field";
        field.append(`${name} = `);
        const label = nodeLabel(value);
        const content = document.createElement("strong");
        content.textContent = name === "val" || label === "null" || value?.k === "raw" ? label : `TreeNode(${label})`;
        field.appendChild(content);
        fields.appendChild(field);
      }
      wrap.appendChild(fields);

      const diagram = document.createElement("details");
      diagram.className = "dv-tree-diagram";
      const toggle = document.createElement("summary");
      toggle.textContent = (opts.treeLabel || "Subtree") + (v.trunc ? " …" : "");
      diagram.appendChild(toggle);
      const viz = document.createElement("div");
      viz.className = "viz-box";
      viz.appendChild(renderTreeSvg(v.nodes.length ? v.nodes : [v.val]));
      diagram.appendChild(viz);
      wrap.appendChild(diagram);
      return wrap;
    }

    if (v.k === "list") {
      const line = document.createElement("div");
      line.className = "dv-line";
      if (prefixLabelEl) {
        line.appendChild(prefixLabelEl);
        const sep = document.createElement("span");
        sep.className = "dv-sep";
        sep.textContent = "=";
        line.appendChild(sep);
      }
      const meta = document.createElement("span");
      meta.className = "dv-type";
      meta.textContent = `ListNode(${nodeLabel(v.val)})`;
      line.appendChild(meta);
      wrap.appendChild(line);

      const viz = document.createElement("div");
      viz.className = "viz-box";
      viz.appendChild(renderListDiagram(v.nodes.length ? v.nodes : [v.val], v.cycleTo, v.trunc));
      wrap.appendChild(viz);
      return wrap;
    }

    const expandable = isExpandable(v);
    const canGrid = is2DPrimitiveSeq(v);
    const line = document.createElement("div");
    line.className = `dv-line${expandable ? " dv-expandable" : ""}`;

    let chev = null;
    if (expandable) {
      chev = document.createElement("span");
      chev.className = "dv-chev";
      chev.textContent = "▸";
      line.appendChild(chev);
    } else if (prefixLabelEl) {
      const sp = document.createElement("span");
      sp.className = "dv-chev-spacer";
      line.appendChild(sp);
    }

    if (prefixLabelEl) {
      line.appendChild(prefixLabelEl);
      const sep = document.createElement("span");
      sep.className = "dv-sep";
      sep.textContent = opts.childSep || "=";
      line.appendChild(sep);
    }

    const summaryEl = expandable ? document.createElement("span") : renderPrimitiveSpan(v);
    if (expandable) {
      summaryEl.className = "dv-summary";
      summaryEl.textContent = formatText(v, 0);
    }
    line.appendChild(summaryEl);

    const badge = typeBadgeText(v);
    if (badge) {
      const badgeEl = document.createElement("span");
      badgeEl.className = "dv-type";
      badgeEl.textContent = badge;
      line.appendChild(badgeEl);
    }

    let gridMode = false;
    let expanded = false;
    let childrenBox = null;

    const childOpts = { ...opts, changed: false, childSep: ":" };
    const page = expandable ? pageFor(v) : v;
    let gridBtn = null;

    function showChildren() {
      if (gridMode && is2DPrimitiveSeq(page)) {
        const previous = childrenBox.querySelector(".dv-grid-scroll");
        const left = previous?.scrollLeft ?? 0;
        const top = previous?.scrollTop ?? 0;
        childrenBox.replaceChildren();
        const scroll = populateGrid(childrenBox, page, childOpts, showChildren);
        scroll.scrollTo(left, top);
        return;
      }
      if (gridMode) {
        gridMode = false;
        gridBtn.classList.remove("active");
        childrenBox.replaceChildren();
      }
      // Append new rows without closing expanded siblings.
      childrenBox.querySelector(":scope > .dv-more")?.remove();
      return populateChildren(childrenBox, page, childOpts, showChildren, childrenBox.childElementCount);
    }

    if (canGrid) {
      gridBtn = document.createElement("button");
      gridBtn.type = "button";
      gridBtn.className = "dv-grid-btn";
      gridBtn.title = opts.isZh ? "切换二维网格" : "Toggle 2D grid view";
      gridBtn.textContent = "▦";
      gridBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        gridMode = !gridMode;
        gridBtn.classList.toggle("active", gridMode);
        expanded = true;
        chev.textContent = "▾";
        childrenBox.style.display = "block";
        childrenBox.replaceChildren();
        showChildren();
      });
      line.appendChild(gridBtn);
    }

    wrap.appendChild(line);
    if (expandable) {
      childrenBox = document.createElement("div");
      childrenBox.className = "dv-children";
      childrenBox.style.display = "none";
      wrap.appendChild(childrenBox);

      line.addEventListener("click", () => {
        expanded = !expanded;
        chev.textContent = expanded ? "▾" : "▸";
        childrenBox.style.display = expanded ? "block" : "none";
        if (expanded && !childrenBox.childElementCount) {
          const more = showChildren();
          if (loadedCount(page) === 0) more?.click();
        }
      });
    }

    return wrap;
  }

  function renderValue(v, opts = {}) {
    return renderNode(v, opts, null);
  }

  const STYLES = `
    .dv-node { min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .dv-line { display: flex; align-items: baseline; gap: 5px; flex-wrap: wrap; line-height: 1.45; }
    .dv-expandable { cursor: pointer; border-radius: 3px; }
    .dv-expandable:hover { background: rgba(127, 127, 127, 0.12); }
    .dv-chev { display: inline-block; width: 11px; flex-shrink: 0; color: #8c959f; font-size: 10px; user-select: none; }
    .dv-chev-spacer { display: inline-block; width: 11px; flex-shrink: 0; }
    .dv-sep { color: #8c959f; }
    .dv-summary { color: inherit; word-break: break-word; }
    .dv-type { color: #8c959f; font-size: 11px; margin-left: 3px; }
    .dv-tree-fields { display: flex; flex-wrap: wrap; column-gap: 12px; font-size: 12px; }
    .dv-tree-field { white-space: nowrap; color: var(--label-2); }
    .dv-tree-field strong { color: var(--text); font-weight: 500; }
    .dv-tree-diagram > summary { cursor: pointer; color: var(--blue); font: 12px/20px var(--sans); }
    .dv-fn { color: #a371f7; font-style: italic; }
    .dv-children { margin-left: 14px; padding-left: 8px; border-left: 1px solid rgba(127, 127, 127, 0.22); margin-top: 2px; }
    .dv-child-row { padding: 1px 0; }
    .dv-idx { color: #8c959f; font-size: 11px; }
    .dv-field { color: #79c0ff; }
    .dv-map-key { color: #d2a8ff; }
    .dv-changed > .dv-line { background: rgba(255, 193, 7, 0.16); border-radius: 3px; }
    .dv-more { padding: 2px 0 2px 14px; font-size: 11px; color: #8c959f; }
    .dv-more-btn { background: transparent; border: 1px solid rgba(127, 127, 127, 0.35); color: inherit; border-radius: 3px; padding: 1px 6px; font-size: 11px; cursor: pointer; }
    .dv-more-btn:disabled { cursor: default; }
    .dv-more-btn:enabled:hover { background: rgba(127, 127, 127, 0.15); }
    .dv-grid-btn { background: transparent; border: 1px solid rgba(127, 127, 127, 0.3); color: #8c959f; border-radius: 3px; padding: 0 4px; font-size: 11px; line-height: 1.3; cursor: pointer; margin-left: 4px; }
    .dv-grid-btn:hover, .dv-grid-btn.active { color: #2f81f7; border-color: #2f81f7; }
    .dv-grid-scroll { overflow: auto; max-width: 100%; max-height: 48vh; }
    .dv-grid { border-collapse: collapse; margin: 4px 0; font-size: 11px; }
    .dv-grid th, .dv-grid td { border: 1px solid rgba(127, 127, 127, 0.25); padding: 2px 6px; text-align: right; }
    .dv-grid-idx { color: #8c959f; background: rgba(127, 127, 127, 0.08); font-weight: 500; text-align: center !important; }
    .list-cycle { color: #f85149; font-weight: 600; font-size: 11px; }
    .list-node.cycle-target { border-color: #f85149; }
  `;

  globalThis.LcValueView = {
    isDVal,
    isRichDVal,
    dvalEqual,
    formatText,
    renderValue,
    renderNode,
    renderTreeSvg,
    renderListDiagram,
    STYLES,
  };
})();
