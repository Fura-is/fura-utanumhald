// ============================================================
// Fura — Utanumhald: live view
// Shows how the final numbers are reached, company by company, like
// watching someone work in Excel at 2–3× speed (~1 min, not counting
// time spent answering). Same data, same questions, same final xlsx.
// ============================================================

// Time budget per step in ms (whole run ≈ 1 minute without waiting for answers)
const LIVE_BUDGET = { read: 2500, efni: 7000, companies: 33000, buckets: 11000, check: 3500 };

const XL_PALETTE = [
  "#2563eb", "#16a34a", "#d97706", "#9333ea", "#dc2626", "#0891b2", "#db2777", "#65a30d",
  "#7c3aed", "#ea580c", "#0d9488", "#4f46e5", "#b45309", "#be123c", "#0369a1", "#15803d",
];
const XL_COL_LABELS = { E: "Bíll", F: "Rafgeymar", G: "Hvarfakútar", H: "Spennar", I: "Góðmálmar", J: "Stór heimilistæki", K: "Annað brotajárn" };

const live = {
  run: 0,             // run token; bumped on reset so an old run stops
  paused: false,
  instant: false,     // "Klára strax": skip the animation, still stop for questions
  forceInstant: false, // test hook
  resume: null,
  waitMs: 0,
  startedAt: 0,
  yieldN: 0,
  tabs: {},
  activeTd: null,
  hl: [],
  colors: {},
  jumps: new WeakMap(), // td → { tab, rows: [tr] }
};
class LiveAbort extends Error {}

const xl = {
  root: document.getElementById("live-sheet"),
  name: document.getElementById("xl-name"),
  formula: document.getElementById("xl-formula"),
  wrap: document.getElementById("xl-grid-wrap"),
  tabs: document.getElementById("xl-tabs"),
  status: document.getElementById("xl-status"),
  wait: document.getElementById("xl-wait"),
  ctrls: document.getElementById("xl-ctrls"),
  pause: document.getElementById("xl-pause"),
  skip: document.getElementById("xl-skip"),
  layout: document.querySelector(".layout"),
};

const colLetter = i => String.fromCharCode(65 + i);
const xlEsc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad2 = n => String(n).padStart(2, "0");
const fmtDags = d => (d instanceof Date && !isNaN(d)) ? `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}. ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : "";
const sumKg = (idx, rows) => idx.reduce((s, i) => s + rows[i].thyngd, 0);

// ---------- run control ----------
function liveReset() {
  live.run++;
  live.paused = false;
  live.instant = false;
  if (live.resume) { const r = live.resume; live.resume = null; r(); }
  live.tabs = {};
  live.activeTd = null;
  live.hl = [];
  live.colors = {};
  live.jumps = new WeakMap();
  xl.wrap.innerHTML = "";
  xl.tabs.innerHTML = "";
  xl.status.innerHTML = "";
  xl.formula.textContent = "";
  xl.name.textContent = "";
  xl.wait.classList.add("hidden");
  xl.root.classList.add("hidden");
  xl.layout.classList.remove("live");
  el.bucketsPreview.classList.remove("live-hide");
}

function liveSetInstant(on) { live.forceInstant = !!on; }
window.liveSetInstant = liveSetInstant;

function liveBegin() {
  xl.root.classList.remove("hidden");
  xl.layout.classList.add("live");
  el.bucketsPreview.classList.add("live-hide");
  xl.ctrls.classList.remove("hidden");
  xl.pause.textContent = "Hlé";
  xl.pause.disabled = false;
  xl.skip.disabled = false;
  live.startedAt = performance.now();
  live.waitMs = 0;
}

const liveFast = () => live.instant || live.forceInstant;
function liveCheck(token) { if (token !== live.run) throw new LiveAbort(); }

async function liveSleep(token, ms) {
  liveCheck(token);
  if (liveFast()) {
    if (++live.yieldN % 25 === 0) await new Promise(r => setTimeout(r, 0));
    liveCheck(token);
    return;
  }
  await new Promise(r => setTimeout(r, ms));
  liveCheck(token);
  while (live.paused) {
    await new Promise(r => { live.resume = r; });
    liveCheck(token);
  }
}

// Count a number up in a cell (setTimeout-driven so it also finishes in background tabs)
function liveCount(token, td, to, ms, { from = 0, format = fmt } = {}) {
  if (liveFast() || ms < 60 || from === to) { td.textContent = format(to); return Promise.resolve(); }
  return new Promise(res => {
    const t0 = performance.now();
    const tick = () => {
      if (token !== live.run) return res();
      const k = Math.min(1, (performance.now() - t0) / ms);
      const e = 1 - Math.pow(1 - k, 3);
      td.textContent = format(from + (to - from) * e);
      if (k >= 1 || liveFast()) { td.textContent = format(to); res(); }
      else setTimeout(tick, 33);
    };
    tick();
  });
}

// Ask a question in the chat (same questions as before) and wait for the answer
async function liveAsk(token, askFn, q, tr) {
  liveCheck(token);
  tr.classList.add("xl-asking");
  liveScrollTo(tr);
  xl.wait.classList.remove("hidden");
  xl.pause.disabled = true;
  const t0 = performance.now();
  await new Promise(res => askFn(q, res));
  live.waitMs += performance.now() - t0;
  liveCheck(token);
  tr.classList.remove("xl-asking");
  xl.wait.classList.add("hidden");
  xl.pause.disabled = live.instant;
}

function liveDone(token) {
  liveCheck(token);
  xl.ctrls.classList.add("hidden");
  const secs = Math.round((performance.now() - live.startedAt - live.waitMs) / 1000);
  live.lastRunSecs = secs;
  xl.name.textContent = "";
  xl.formula.textContent = "Smelltu á reit til að sjá hvernig hann er reiknaður. Bláar tölur vísa á færslurnar á bak við.";
  liveStatus(`Tilbúið · ${secs} sek. án biðtíma`);
  setTimeout(() => el.downloadArea.scrollIntoView({ block: "nearest", behavior: "smooth" }), 50);
}

// ---------- sheet building ----------
function liveAddTab(id, label, cols, { minWidth = 0, compact = false } = {}) {
  const sheet = document.createElement("div");
  sheet.className = "xl-sheet hidden";
  const table = document.createElement("table");
  table.className = "xl-table" + (compact ? " xl-compact" : "");
  if (minWidth) table.style.minWidth = minWidth + "px";
  table.innerHTML =
    `<colgroup><col style="width:40px">${cols.map(c => `<col style="width:${c.w}">`).join("")}</colgroup>` +
    `<thead><tr><th class="xl-corner"></th>${cols.map((c, i) => `<th>${colLetter(i)}</th>`).join("")}</tr></thead><tbody></tbody>`;
  sheet.appendChild(table);
  xl.wrap.appendChild(sheet);
  const tabBtn = document.createElement("button");
  tabBtn.className = "xl-tab xl-tab-new";
  tabBtn.textContent = label;
  tabBtn.onclick = () => liveShowTab(id);
  xl.tabs.appendChild(tabBtn);
  const t = { id, label, cols, sheet, table, tbody: table.tBodies[0], tabBtn, n: 0 };
  live.tabs[id] = t;
  const hdr = liveRow(id, cols.map(c => ({ text: c.label })), { cls: "xl-hdr" });
  liveShowTab(id);
  // Freeze the header row right under the column letters
  const h = table.tHead.offsetHeight;
  if (h) [...hdr.children].forEach(td => { td.style.top = (h - 1) + "px"; });
  return t;
}

function liveShowTab(id) {
  for (const t of Object.values(live.tabs)) {
    const on = t.id === id;
    t.sheet.classList.toggle("hidden", !on);
    t.tabBtn.classList.toggle("active", on);
  }
}

function liveRow(tabId, cells, { cls = "" } = {}) {
  const t = live.tabs[tabId];
  t.n++;
  const tr = document.createElement("tr");
  if (cls) tr.className = cls;
  tr.dataset.rn = t.n;
  const rn = document.createElement("td");
  rn.className = "xl-rn";
  rn.textContent = t.n;
  tr.appendChild(rn);
  cells.forEach((c, i) => {
    const td = document.createElement("td");
    const align = (t.cols[i] || {}).align;
    td.className = [align === "r" ? "num" : align === "c" ? "ctr" : "", c.cls || ""].join(" ").trim();
    if (c.html != null) td.innerHTML = c.html; else td.textContent = c.text ?? "";
    if (c.formula != null) td.dataset.f = c.formula;
    if (c.colspan) td.colSpan = c.colspan;
    tr.appendChild(td);
  });
  t.tbody.appendChild(tr);
  return tr;
}

const cellsOf = tr => [...tr.children].slice(1);
const ref = (tr, col) => `${col}${tr.dataset.rn}`;

function liveSelect(td, formula, { scroll = true } = {}) {
  if (!td) return;
  if (formula !== undefined) td.dataset.f = formula;
  if (live.activeTd) live.activeTd.classList.remove("xl-active");
  live.hl.forEach(n => n.classList.remove("xl-hl"));
  td.classList.add("xl-active");
  live.activeTd = td;
  const tr = td.parentElement;
  const table = tr.closest("table");
  let ci = 0;
  for (const c of cellsOf(tr)) { if (c === td) break; ci += c.colSpan || 1; }
  xl.name.textContent = `${colLetter(ci)}${tr.dataset.rn}`;
  xl.formula.textContent = td.dataset.f ?? td.textContent;
  xl.formula.title = xl.formula.textContent;
  const colHead = table.tHead.rows[0].children[ci + 1];
  live.hl = [tr.firstChild, colHead].filter(Boolean);
  live.hl.forEach(n => n.classList.add("xl-hl"));
  if (scroll) liveScrollTo(tr);
}

function liveScrollTo(tr) {
  const sc = tr.closest(".xl-sheet");
  if (!sc || sc.classList.contains("hidden")) return;
  const r = tr.getBoundingClientRect(), s = sc.getBoundingClientRect();
  const top = r.top - s.top + sc.scrollTop;
  const head = 48; // sticky column letters + header row
  if (top - head < sc.scrollTop) sc.scrollTop = Math.max(0, top - head);
  else if (top + r.height > sc.scrollTop + sc.clientHeight) sc.scrollTop = top + r.height - sc.clientHeight + 6;
}

function liveStatus(html) { xl.status.innerHTML = html; }

function bucketColorFor(name) {
  if (/^(einka|einkaðili|ýmsir)$/i.test((name || "").trim())) return "#9ca3af";
  if (!live.colors[name]) live.colors[name] = XL_PALETTE[Object.keys(live.colors).length % XL_PALETTE.length];
  return live.colors[name];
}
const bucketHTML = name => `<span class="xl-dot" style="--c:${bucketColorFor(name)}"></span>${xlEsc(name)}`;

// A blue "link" number/text in a cell that jumps to the rows behind it
function liveLink(td, html, tab, rows) {
  td.innerHTML = `<span class="xl-link">${html}</span>`;
  live.jumps.set(td, { tab, rows });
}

// Exact source formula: =SUM(Yfirlit!E5;E9;E14)
function yfirlitRefs(idx) {
  const refs = idx.slice().sort((a, b) => a - b).map(i => `E${i + 2}`);
  return refs.length ? `=SUM(Yfirlit!${refs.join(";")})` : "=0";
}
function sheetRefs(sheet, col, trs) {
  const refs = trs.map(tr => `${col}${tr.dataset.rn}`);
  return refs.length ? `=SUM(${sheet}!${refs.join(";")})` : "=0";
}

// Pace items so the whole step takes ~budget ms; bigger items get a bit more time
function livePace(kgs, budget, min = 45, max = 1800) {
  const top = Math.max(1, ...kgs);
  const w = kgs.map(k => 0.5 + 1.5 * Math.sqrt(Math.max(0, k) / top));
  const sum = w.reduce((a, b) => a + b, 0) || 1;
  return w.map(x => Math.max(min, Math.min(max, budget * x / sum)));
}

// Click a cell → show its formula. Click a blue link → jump to the rows behind it.
xl.wrap.addEventListener("click", e => {
  const td = e.target.closest("td");
  if (!td || td.classList.contains("xl-rn")) return;
  liveSelect(td, undefined, { scroll: false });
  if (e.target.closest(".xl-link")) {
    const j = live.jumps.get(td);
    if (!j || !live.tabs[j.tab]) return;
    liveShowTab(j.tab);
    const sheet = live.tabs[j.tab];
    sheet.tbody.querySelectorAll(".xl-flash").forEach(n => n.classList.remove("xl-flash"));
    j.rows.forEach(tr => tr.classList.add("xl-flash"));
    if (j.rows[0]) {
      liveSelect(cellsOf(j.rows[0])[0], undefined);
      liveScrollTo(j.rows[0]);
    }
  }
});
xl.wrap.addEventListener("mouseover", e => {
  const td = e.target.closest("td");
  if (td && !td.title && td.scrollWidth > td.clientWidth) td.title = td.textContent;
});
xl.pause.addEventListener("click", () => {
  live.paused = !live.paused;
  xl.pause.textContent = live.paused ? "Halda áfram" : "Hlé";
  if (!live.paused && live.resume) { const r = live.resume; live.resume = null; r(); }
});
xl.skip.addEventListener("click", () => {
  live.instant = true;
  live.paused = false;
  xl.pause.textContent = "Hlé";
  xl.pause.disabled = true;
  xl.skip.disabled = true;
  if (live.resume) { const r = live.resume; live.resume = null; r(); }
});

// ============================================================
// Step 1 — Yfirlit (level 1): read every row, running total
// ============================================================
async function livePhaseRead(token, fileTotal) {
  liveAddTab("yfirlit", "Yfirlit", [
    { label: "Dags", w: "92px" }, { label: "Efniseigandi", w: "32%" }, { label: "Flutningsaðili", w: "24%" },
    { label: "Efnislýsing", w: "20%" }, { label: "Kg", w: "14%", align: "r" },
  ]);
  const rows = state.rows;
  const N = rows.length;
  const CAP = 3000;
  const steps = Math.max(1, Math.round(LIVE_BUDGET.read / 50));
  const chunk = Math.max(1, Math.ceil(Math.min(N, CAP) / steps));
  const trs = [];
  let sum = 0;
  for (let i = 0; i < N; i++) {
    const r = rows[i];
    sum += r.thyngd;
    if (i < CAP) {
      trs.push(liveRow("yfirlit", [
        { text: fmtDags(r.dags) }, { text: r.efnis }, { text: r.flutn }, { text: r.lysing },
        { text: fmt(r.thyngd), formula: String(r.thyngd) },
      ]));
    }
    if ((i + 1) % chunk === 0 || i === N - 1) {
      const last = trs[trs.length - 1];
      if (last) liveSelect(cellsOf(last)[4]);
      liveStatus(`Les færslur: <b>${fmt(i + 1)}</b> af ${fmt(N)} · Summa: <b>${fmt(sum)} kg</b>`);
      await liveSleep(token, 50);
    }
  }
  if (N > CAP) liveRow("yfirlit", [{ text: `… ${fmt(N - CAP)} færslur til viðbótar (taldar með í summu)`, colspan: 5, cls: "xl-muted" }]);
  const tot = liveRow("yfirlit", [{ text: "Samtals" }, {}, {}, { text: `${fmt(N)} færslur` }, { text: "" }], { cls: "xl-total" });
  const td = cellsOf(tot)[4];
  liveSelect(td, `=SUM(E2:E${tot.dataset.rn - 1})`);
  await liveCount(token, td, fileTotal, 500);
  live.yfirlitTrs = trs;
  live.yfirlitTotalRef = `Yfirlit!E${tot.dataset.rn}`;
  await liveSleep(token, 400);
}

// ============================================================
// Dekk / Timbur
// ============================================================
async function liveRunStandard({ questions, fileTotal }) {
  const token = live.run;
  try {
    liveBegin();
    await livePhaseRead(token, fileTotal);
    const lines = await livePhaseCompaniesStandard(token, questions);
    const final = finalizeBuckets(state.perRow, state.unknownDecisions, state.knownDecisions, state.excludedIndices, state.mergeDecisions);
    const samtalsRef = await livePhaseBucketsStandard(token, final.buckets, lines);
    const check = await livePhaseCheckStandard(token, fileTotal, final.buckets, lines, samtalsRef);
    liveDone(token);
    botSay(liveCheckMessage(check));
    finishPipeline();
  } catch (e) {
    if (e instanceof LiveAbort) return;
    console.error(e);
    botSay(`Villa í vinnslu: <code>${xlEsc(e.message)}</code>`);
  }
}

function sorpaKeyword(L) {
  const text = normKey(L.sample.row.verk) || normKey(L.sample.row.athug);
  const hit = Object.entries(activeConfig().sorpa).find(([kw, b]) => b === L.cls.bucket && text.includes(kw));
  return hit ? hit[0] : "";
}

async function livePhaseCompaniesStandard(token, questions) {
  const thr = state.threshold;
  const EINKA = einkaBucketName();

  // One line per Efniseigandi (Sorpa split by location, like the final sheet)
  const map = new Map();
  state.perRow.forEach((p, i) => {
    const sub = p.cls.unknownSorpa ? "?" + (p.row.verk || p.row.athug || "?") : (p.cls.bucket || "");
    const key = p.row.efnis + "\u241F" + sub;
    let L = map.get(key);
    if (!L) { L = { key, efnis: p.row.efnis, cls: p.cls, sample: p, idx: [], kg: 0 }; map.set(key, L); }
    L.idx.push(i);
    L.kg += p.row.thyngd;
  });
  const lines = [...map.values()].sort((a, b) => b.kg - a.kg || a.efnis.localeCompare(b.efnis, "is"));

  // Each question is asked when its company comes up
  const byIdx = new Map(), firstByEfnis = new Map();
  lines.forEach(L => {
    L.qs = [];
    L.idx.forEach(i => byIdx.set(i, L));
    if (!firstByEfnis.has(L.efnis)) firstByEfnis.set(L.efnis, L);
  });
  const orphans = [];
  for (const q of questions) {
    const L = q.type === "suspicious" ? byIdx.get(q.idx) : firstByEfnis.get(q.efnis);
    if (L) L.qs.push(q); else orphans.push(q);
  }

  liveAddTab("fyrirtaeki", "Fyrirtæki", [
    { label: "Efniseigandi", w: "30%" }, { label: "Færslur", w: "68px", align: "r" }, { label: "Kg", w: "13%", align: "r" },
    { label: "Bakki", w: "22%" }, { label: "Athugasemd", w: "auto" },
  ]);
  const pace = livePace(lines.map(L => L.kg), LIVE_BUDGET.companies);
  let running = 0, divider = false;
  const lineTrs = [];

  for (let li = 0; li < lines.length; li++) {
    const L = lines[li];
    const ms = pace[li];
    if (!divider && L.kg < thr) {
      divider = true;
      liveRow("fyrirtaeki", [{ text: `Undir ${fmt(thr)} kg: ný fyrirtæki fara sjálfkrafa í ${EINKA}, um þekkt fyrirtæki er spurt`, colspan: 5 }], { cls: "xl-divider" });
    }
    const tr = liveRow("fyrirtaeki", [{ text: L.efnis || "(autt)" }, {}, {}, {}, {}], { cls: "xl-new" });
    L.tr = tr;
    lineTrs.push(tr);
    const [tdName, tdN, tdKg, tdB, tdNote] = cellsOf(tr);
    liveSelect(tdName, L.efnis);

    // Kg = sum of this company's rows in Yfirlit
    const linkRows = () => L.idx.filter(i => i < (live.yfirlitTrs || []).length).map(i => live.yfirlitTrs[i]);
    liveLink(tdN, String(L.idx.length), "yfirlit", linkRows());
    tdN.dataset.f = `${L.idx.length} færslur í Yfirliti`;
    liveSelect(tdKg, yfirlitRefs(L.idx));
    await liveCount(token, tdKg, L.kg, ms * 0.5);

    // Questions about this company (same wording as before)
    for (const q of L.qs) await liveAsk(token, askQuestion, q, tr);

    // Rows the user chose to skip
    const kept = L.idx.filter(i => !state.excludedIndices.has(i));
    L.kept = kept;
    L.netKg = sumKg(kept, state.rows);
    if (kept.length !== L.idx.length) {
      tdN.querySelector(".xl-link").textContent = String(kept.length);
      liveSelect(tdKg, yfirlitRefs(kept));
      await liveCount(token, tdKg, L.netKg, 400, { from: L.kg });
    }

    const res = lineResultStandard(L);
    L.bucket = res.bucket;
    tdB.innerHTML = res.bucket ? bucketHTML(res.bucket) : "—";
    tdB.dataset.f = res.formula;
    tdNote.textContent = res.note;
    if (res.noteCls) tdNote.classList.add(res.noteCls);
    if (res.rowCls) tr.classList.add(res.rowCls);
    liveSelect(tdB);
    running += L.netKg;
    liveStatus(`Fyrirtæki <b>${li + 1}</b> af ${lines.length} · Summa: <b>${fmt(running)} kg</b>`);
    await liveSleep(token, ms * 0.5);
  }
  for (const q of orphans) await liveAsk(token, askQuestion, q, lineTrs[lineTrs.length - 1] || xl.wrap);

  const tot = liveRow("fyrirtaeki", [{ text: "Samtals" }, { text: "" }, { text: "" }, { text: `${lines.length} línur` }, {}], { cls: "xl-total" });
  const [, tN, tKg] = cellsOf(tot);
  tN.textContent = fmt(lines.reduce((s, L) => s + L.kept.length, 0));
  liveSelect(tKg, sheetRefs("Fyrirtæki", "C", lineTrs).replace("Fyrirtæki!", ""));
  await liveCount(token, tKg, running, 500);
  lines.totalTr = tot;
  await liveSleep(token, 400);
  return lines;
}

function lineResultStandard(L) {
  const EINKA = einkaBucketName();
  const thr = state.threshold;
  const e = L.efnis, c = L.cls;
  const notes = [];
  let noteCls = "", rowCls = "";
  // Big single rows (≥ 20 t) — asked earlier
  const sus = L.qs.filter(q => q.type === "suspicious");
  for (const q of sus) {
    const out = state.excludedIndices.has(q.idx);
    notes.push(`Stór færsla ${fmt(q.row.thyngd)} kg: ${out ? "sleppt" : "tekin með"} (þitt val)`);
    noteCls = out ? "xl-bad" : "xl-neutral";
  }
  if (!L.kept.length) return { bucket: null, formula: "Allar færslur sleppt", note: notes.join(" · "), noteCls: "xl-bad", rowCls: "xl-out" };

  const { bucket } = resolveRowBucket(state.perRow[L.kept[0]], state.unknownDecisions, state.knownDecisions, state.mergeDecisions);
  const asked = L.qs.some(q => q.type !== "suspicious");
  let formula;
  if (c.unknownSorpa) {
    notes.unshift(`Sorpa: staður ekki á lista (${L.sample.row.verk || L.sample.row.athug || "?"})`);
    noteCls = noteCls || "xl-neutral";
    formula = `="Sorpa-"&Verkstaður`;
  } else if (c.group === "sorpa") {
    const kw = sorpaKeyword(L);
    notes.unshift(`Sorpa eftir stað${kw ? `: „${kw}“ í verkstað` : ""}`);
    formula = `=VLOOKUP("${kw}";Sorpa-staðir;2;0)`;
  } else if (c.bucket === "Kópasker") {
    notes.unshift("Norðurþing með „Kópasker“ í athugasemd");
    formula = `=VLOOKUP("kópasker";Staðir;2;0)`;
  } else if (c.unknown) {
    if (asked) {
      const ans = state.mergeDecisions[e] ? `sameina við ${bucket}` : bucket === EINKA ? `setja í ${EINKA}` : "eigin bakki";
      notes.unshift(`Nýtt fyrirtæki · þitt svar: ${ans}`);
      noteCls = noteCls || "xl-neutral";
      formula = "Þitt svar í spjallinu";
    } else if (state.mergeDecisions[e]) {
      notes.unshift(`Sama nafn og ${bucket} · sameinað sjálfkrafa`);
      formula = `=VLOOKUP("${normalizeCompanyName(e)}";Bakkalisti;2;0)`;
    } else {
      notes.unshift(`Nýtt, undir ${fmt(thr)} kg → ${EINKA}`);
      formula = `=IF(C${L.tr.dataset.rn}<${thr};"${EINKA}";"spyrja")`;
    }
  } else if (asked) {
    const ans = bucket === EINKA ? `setja í ${EINKA}` : "halda bakka";
    notes.unshift(`Þekkt, undir ${fmt(thr)} kg · þitt svar: ${ans}`);
    noteCls = noteCls || "xl-neutral";
    formula = "Þitt svar í spjallinu";
  } else {
    notes.unshift(bucket === EINKA ? "Einkaaðili" : "Þekkt fyrirtæki");
    formula = `=VLOOKUP("${e}";Bakkalisti;2;0)`;
  }
  return { bucket, formula, note: notes.join(" · "), noteCls, rowCls };
}

// The final sheet, row by row, in the same order as the xlsx
function standardLayout(buckets) {
  const out = [];
  if (state.material === "dekk") {
    const groups = { fura: [], sorpa: [], ig: [] };
    for (const [name, info] of Object.entries(buckets)) (groups[info.group || "fura"] || groups.fura).push({ name, ...info });
    for (const g of Object.values(groups)) g.sort((a, b) => b.total - a.total);
    out.push({ type: "group", label: "Fura", items: groups.fura });
    out.push({ type: "group", label: "Sorpa", items: groups.sorpa });
    out.push({ type: "group", label: "Terra", items: [], placeholder: true });
    out.push({ type: "group", label: "Ísl.Gámafélagið", items: groups.ig, placeholder: !groups.ig.length });
  } else {
    const items = Object.entries(buckets).map(([name, info]) => ({ name, ...info }));
    items.sort((a, b) => a.name.localeCompare(b.name, "is"));
    out.push({ type: "flat", items });
  }
  return out;
}

async function livePhaseBucketsStandard(token, buckets, lines) {
  const timbur = state.material !== "dekk";
  const cols = timbur
    ? [{ label: "Flutningsaðili", w: "30%" }, { label: "Fjöldi ferða", w: "90px", align: "r" }, { label: "Þyngd", w: "84px", align: "r" },
       { label: "Meðalþungi", w: "92px", align: "r" }, { label: "Úr fyrirtækjum", w: "auto" }]
    : [{ label: "Bakki", w: "34%" }, { label: "Þyngd", w: "16%", align: "r" }, { label: "Úr fyrirtækjum", w: "50%" }];
  liveAddTab("bakkar", "Bakkar", cols);
  const kgCol = timbur ? "C" : "B";
  const kgIdx = timbur ? 2 : 1;
  const srcIdx = timbur ? 4 : 2;

  const parts = {};
  for (const L of lines) if (L.bucket) (parts[L.bucket] = parts[L.bucket] || []).push(L);
  const layout = standardLayout(buckets);
  const all = layout.flatMap(g => g.items);
  const pace = livePace(all.map(b => b.total), LIVE_BUDGET.buckets, 120, 1100);
  let pi = 0, running = 0;
  const groupTrs = [];

  const writeBucket = async (b) => {
    const ms = pace[pi++];
    const ls = (parts[b.name] || []).slice().sort((x, y) => y.netKg - x.netKg);
    const cells = timbur ? [{ html: bucketHTML(b.name) }, {}, {}, {}, {}] : [{ html: bucketHTML(b.name) }, {}, {}];
    const tr = liveRow("bakkar", cells, { cls: "xl-new" });
    const c = cellsOf(tr);
    liveSelect(c[0], b.name);
    const src = c[srcIdx];
    const names = ls.map(L => `${L.efnis} (${fmt(L.netKg)})`).join(", ");
    liveLink(src, `${ls.length} fyrirtæki`, "fyrirtaeki", ls.map(L => L.tr));
    src.insertAdjacentHTML("beforeend", ` <span class="xl-src">${xlEsc(names)}</span>`);
    src.dataset.f = names;
    if (timbur) {
      liveSelect(c[1], `=COUNT(færslur í ${b.name})`);
      c[1].textContent = fmt(b.trips);
    }
    liveSelect(c[kgIdx], sheetRefs("Fyrirtæki", "C", ls.map(L => L.tr)));
    await liveCount(token, c[kgIdx], b.total, ms * 0.6);
    if (timbur) {
      liveSelect(c[3], `=IF(B${tr.dataset.rn}=0;0;C${tr.dataset.rn}/B${tr.dataset.rn})`);
      c[3].textContent = b.trips ? (b.total / b.trips).toLocaleString("is-IS", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "0,00";
    }
    running += b.total;
    liveStatus(`Bakkar <b>${pi}</b> af ${all.length} · Summa: <b>${fmt(running)} kg</b>`);
    await liveSleep(token, ms * 0.4);
    return tr;
  };

  for (const g of layout) {
    if (g.type === "flat") {
      const trs = [];
      for (const b of g.items) trs.push(await writeBucket(b));
      const tot = liveRow("bakkar", [{ text: "Samtals:" }, {}, {}, {}, {}], { cls: "xl-total" });
      const c = cellsOf(tot);
      const f = trs.length ? `${trs[0].dataset.rn}:` : "";
      c[1].textContent = fmt(g.items.reduce((s, b) => s + b.trips, 0));
      c[1].dataset.f = `=SUM(B${f}B${tot.dataset.rn - 1})`;
      liveSelect(c[2], `=SUM(C${f}C${tot.dataset.rn - 1})`);
      await liveCount(token, c[2], running, 600);
      return `Bakkar!C${tot.dataset.rn}`;
    }
    // Dekk: group header, its rows, then fill the header with SUM()
    const head = liveRow("bakkar", [{ text: g.label }, {}, {}], { cls: "xl-group" + (g.placeholder ? " xl-placeholder" : "") });
    groupTrs.push(head);
    const trs = [];
    for (const b of g.items) trs.push(await writeBucket(b));
    if (g.placeholder && !g.items.length) {
      liveRow("bakkar", [{ text: "" }, { text: "0" }, { text: "Engin færsla (fast í sniðmáti)", cls: "xl-muted" }]);
    }
    const sum = g.items.reduce((s, b) => s + b.total, 0);
    const hc = cellsOf(head);
    const range = trs.length ? `=SUM(B${trs[0].dataset.rn}:B${trs[trs.length - 1].dataset.rn})` : "0";
    liveSelect(hc[1], range);
    await liveCount(token, hc[1], sum, trs.length ? 350 : 0);
    hc[2].textContent = trs.length ? `${trs.length} ${trs.length === 1 ? "bakki" : "bakkar"}` : "";
    await liveSleep(token, 150);
  }
  const tot = liveRow("bakkar", [{ text: "Samtals" }, {}, {}], { cls: "xl-total" });
  const tc = cellsOf(tot);
  liveSelect(tc[1], "=" + groupTrs.map(tr => `B${tr.dataset.rn}`).join("+"));
  await liveCount(token, tc[1], running, 600);
  await liveSleep(token, 300);
  return `Bakkar!B${tot.dataset.rn}`;
}

async function livePhaseCheckStandard(token, fileTotal, buckets, lines, samtalsRef) {
  const EINKA = einkaBucketName();
  const N = state.rows.length;
  const excl = [...state.excludedIndices];
  const exclKg = sumKg(excl, state.rows);
  const final = Object.values(buckets).reduce((s, b) => s + b.total, 0);
  const finalN = Object.values(buckets).reduce((s, b) => s + b.trips, 0);
  const einkaLines = lines.filter(L => L.bucket === EINKA);
  const einkaKg = buckets[EINKA] ? buckets[EINKA].total : 0;
  const steps = [
    { label: "Yfirlit — allar færslur", n: N, kg: fileTotal, f: `=${live.yfirlitTotalRef}` },
    { label: "Sleppt — stórar færslur (þitt val)", n: -excl.length, kg: -exclKg, f: excl.length ? yfirlitRefs(excl) : "=0", show: true },
    { label: "Í lokaskjali (Samtals)", n: finalN, kg: final, f: `=${samtalsRef}`, cls: "xl-total" },
  ];
  return livePhaseCheck(token, fileTotal, steps, final, exclKg, [
    { label: `Þar af í ${EINKA}`, text: `${einkaLines.length} fyrirtæki`, kg: einkaKg, rows: einkaLines.map(L => L.tr) },
  ]);
}

// Shared reconciliation sheet: start total − removed = final, must be 0 apart
async function livePhaseCheck(token, fileTotal, steps, final, removedKg, extras = []) {
  liveAddTab("afstemming", "Afstemming", [
    { label: "Liður", w: "46%" }, { label: "Færslur", w: "14%", align: "r" }, { label: "Kg", w: "18%", align: "r" }, { label: "Staða", w: "22%" },
  ]);
  const ms = LIVE_BUDGET.check / (steps.length + 2);
  const trs = [];
  for (const s of steps) {
    const tr = liveRow("afstemming", [{ text: s.label }, { text: fmt(s.n || 0) }, {}, {}], { cls: (s.cls || "") + " xl-new" });
    trs.push(tr);
    const c = cellsOf(tr);
    liveSelect(c[2], s.f);
    await liveCount(token, c[2], s.kg || 0, ms * 0.6);
    await liveSleep(token, ms * 0.4);
  }
  const diff = Math.round(fileTotal - removedKg - final);
  const ok = diff === 0;
  const tr = liveRow("afstemming", [{ text: "Mismunur (á að vera 0)" }, {}, { text: fmt(diff) }, { text: ok ? "✓ Stemmir" : "✗ Stemmir ekki", cls: ok ? "xl-good" : "xl-bad" }], { cls: "xl-new" });
  const c = cellsOf(tr);
  const rnFirst = trs[0].dataset.rn, rnLast = trs[trs.length - 1].dataset.rn;
  c[2].dataset.f = `=SUM(C${rnFirst}:C${+rnLast - 1})-C${rnLast}`;
  liveSelect(c[3], ok ? "Allt kílóið í Yfirliti er annaðhvort í lokaskjalinu eða sleppt/síað út" : "Kíló vantar eða eru tvítalin, athugaðu");
  for (const x of extras) {
    const r = liveRow("afstemming", [{ text: x.label }, {}, { text: fmt(x.kg) }, {}], { cls: "xl-info" });
    const rc = cellsOf(r);
    if (x.rows) liveLink(rc[1], xlEsc(x.text), "fyrirtaeki", x.rows); else rc[1].textContent = x.text;
  }
  await liveSleep(token, ms);
  return { ok, diff, fileTotal, removedKg, final };
}

function liveCheckMessage(c) {
  return c.ok
    ? `Afstemming: <b>${fmt(c.fileTotal)} kg</b> í Yfirliti − <b>${fmt(c.removedKg)} kg</b> sleppt/síað = <b>${fmt(c.final)} kg</b> í lokaskjali. ✓ Stemmir.`
    : `⚠️ Afstemming stemmir ekki: munar <b>${fmt(c.diff)} kg</b>. Skoðaðu flipann <b>Afstemming</b> áður en þú notar skjalið.`;
}

// ============================================================
// Málmar
// ============================================================
async function liveRunMalmar({ questions, fileTotal }) {
  const token = live.run;
  try {
    liveBegin();
    await livePhaseRead(token, fileTotal);
    await livePhaseEfni(token, questions.filter(q => q.type === "malmar-new-efnis"));
    const lines = await livePhaseCompaniesMalmar(token, questions.filter(q => q.type === "malmar-suspicious"));
    const buckets = computeMalmarFinal();
    const samtalsRef = await livePhaseBucketsMalmar(token, buckets, lines);
    const check = await livePhaseCheckMalmar(token, fileTotal, buckets, lines, samtalsRef);
    liveDone(token);
    botSay(liveCheckMessage(check));
    finishMalmarPipeline();
  } catch (e) {
    if (e instanceof LiveAbort) return;
    console.error(e);
    botSay(`Villa í vinnslu: <code>${xlEsc(e.message)}</code>`);
  }
}

// Step 2 (málmar) — Efnislýsing → dálkur, non-metals filtered out
async function livePhaseEfni(token, questions) {
  const map = new Map();
  state.rows.forEach((r, i) => {
    let L = map.get(r.lysing);
    if (!L) { L = { lysing: r.lysing, idx: [], kg: 0 }; map.set(r.lysing, L); }
    L.idx.push(i);
    L.kg += r.thyngd;
  });
  const lines = [...map.values()].sort((a, b) => b.kg - a.kg);
  liveAddTab("efni", "Efni", [
    { label: "Efnislýsing", w: "27%" }, { label: "Færslur", w: "68px", align: "r" }, { label: "Kg", w: "13%", align: "r" },
    { label: "Dálkur", w: "25%" }, { label: "Athugasemd", w: "auto" },
  ]);
  const pace = livePace(lines.map(L => L.kg), LIVE_BUDGET.efni, 60, 900);
  let included = 0;
  const inTrs = [];
  for (let li = 0; li < lines.length; li++) {
    const L = lines[li];
    const key = normKey(L.lysing);
    const tr = liveRow("efni", [{ text: L.lysing || "(autt)" }, {}, {}, {}, {}], { cls: "xl-new" });
    const [tdName, tdN, tdKg, tdCol, tdNote] = cellsOf(tr);
    liveSelect(tdName, L.lysing);
    liveLink(tdN, String(L.idx.length), "yfirlit", L.idx.filter(i => i < live.yfirlitTrs.length).map(i => live.yfirlitTrs[i]));
    liveSelect(tdKg, yfirlitRefs(L.idx));
    await liveCount(token, tdKg, L.kg, pace[li] * 0.5);

    let col = null, note = "", noteCls = "";
    if (!key || MALMAR_EFNIS_EXCLUDE.has(key)) {
      note = !key ? "Engin efnislýsing · síað út" : "Ekki málmar (eða útflutningur) · síað út";
      tr.classList.add("xl-out");
      tdCol.dataset.f = `=IF(ISNUMBER(MATCH("${L.lysing}";Útilokað;0));"síað út")`;
    } else if (MALMAR_EFNIS_TO_COL[key]) {
      col = MALMAR_EFNIS_TO_COL[key];
      tdCol.dataset.f = `=VLOOKUP("${L.lysing}";Efnislisti;2;0)`;
    } else {
      const q = questions.find(x => x.lysing === L.lysing);
      if (q) {
        await liveAsk(token, askMalmarQuestion, q, tr);
        const o = state.malmarEfnisOverrides[L.lysing];
        if (o === "skip") { note = "Óþekkt · þitt svar: sleppa"; noteCls = "xl-bad"; tr.classList.add("xl-out"); }
        else { col = o; note = `Óþekkt · þitt svar: ${XL_COL_LABELS[o]}`; noteCls = "xl-neutral"; }
        tdCol.dataset.f = "Þitt svar í spjallinu";
      } else {
        col = MALMAR_UNKNOWN_DEFAULT_COL;
        note = `Óþekkt efnislýsing, undir 1.000 kg → ${XL_COL_LABELS[col]}`;
        noteCls = "xl-neutral";
        tdCol.dataset.f = `=IFERROR(VLOOKUP("${L.lysing}";Efnislisti;2;0);"${col}")`;
      }
    }
    tdCol.textContent = col ? `${col} · ${XL_COL_LABELS[col]}` : "—";
    tdNote.textContent = note;
    if (noteCls) tdNote.classList.add(noteCls);
    liveSelect(tdCol);
    if (col) { included += L.kg; inTrs.push(tr); }
    liveStatus(`Efnislýsingar <b>${li + 1}</b> af ${lines.length} · Málmar: <b>${fmt(included)} kg</b>`);
    await liveSleep(token, pace[li] * 0.5);
  }
  const tot = liveRow("efni", [{ text: "Samtals málmar" }, {}, {}, { text: "" }, { text: "Fer áfram í flokkun" }], { cls: "xl-total" });
  const c = cellsOf(tot);
  liveSelect(c[2], sheetRefs("Efni", "C", inTrs).replace("Efni!", ""));
  await liveCount(token, c[2], included, 500);
  await liveSleep(token, 400);
}

function malmarReason(c) {
  const ek = normKey(c.efnis), fk = normKey(c.flutn);
  if (MALMAR_EFNIS_MAPPING[ek]) return { kind: "efnis", note: "Efniseigandi á eigin bakka", f: `=VLOOKUP("${c.efnis}";Efniseigendur;2;0)` };
  if (c.column === "E") {
    return MALMAR_CAR_EFNIS_MAPPING[ek]
      ? { kind: "car", note: "Bíll · eigandi bílsins á bakka", f: `=VLOOKUP("${c.efnis}";Bílaeigendur;2;0)` }
      : { kind: "ymsir", note: "Ekki á bakkalista → Ýmsir", f: `=IFERROR(VLOOKUP("${c.efnis}";Bílaeigendur;2;0);"Ýmsir")` };
  }
  return MALMAR_FLUTN_MAPPING[fk]
    ? { kind: "flutn", note: `Flutt af ${c.flutn}`, f: `=VLOOKUP("${c.flutn}";Flutningsaðilar;2;0)` }
    : { kind: "ymsir", note: "Ekki á bakkalista → Ýmsir", f: `=IFERROR(VLOOKUP("${c.flutn}";Flutningsaðilar;2;0);"Ýmsir")` };
}

// Step 3 (málmar) — company totals and which bakki they go to
async function livePhaseCompaniesMalmar(token, questions) {
  const withIdx = state.rows.map((r, i) => ({ ...r, __i: i }));
  const { classified } = classifyMalmarRows(withIdx, state.malmarEfnisOverrides || {});
  const map = new Map();
  for (const c of classified) {
    const why = malmarReason(c);
    const key = [c.efnis, c.bucket, why.kind].join("\u241F");
    let L = map.get(key);
    if (!L) { L = { key, efnis: c.efnis, bucket: c.bucket, why, idx: [], kg: 0 }; map.set(key, L); }
    L.idx.push(c.__i);
    L.kg += c.thyngd;
  }
  const lines = [...map.values()].sort((a, b) => b.kg - a.kg || a.efnis.localeCompare(b.efnis, "is"));
  const byIdx = new Map();
  lines.forEach(L => { L.qs = []; L.idx.forEach(i => byIdx.set(i, L)); });
  // Big rows on non-metal lines are already filtered out, so the answer wouldn't change anything — not asked
  for (const q of questions) { const L = byIdx.get(q.idx); if (L) L.qs.push(q); }

  liveAddTab("fyrirtaeki", "Fyrirtæki", [
    { label: "Efniseigandi", w: "30%" }, { label: "Færslur", w: "68px", align: "r" }, { label: "Kg", w: "13%", align: "r" },
    { label: "Bakki", w: "22%" }, { label: "Athugasemd", w: "auto" },
  ]);
  const pace = livePace(lines.map(L => L.kg), LIVE_BUDGET.companies);
  let running = 0;
  const lineTrs = [];
  for (let li = 0; li < lines.length; li++) {
    const L = lines[li];
    const tr = liveRow("fyrirtaeki", [{ text: L.efnis || "(autt)" }, {}, {}, {}, {}], { cls: "xl-new" });
    L.tr = tr;
    lineTrs.push(tr);
    const [tdName, tdN, tdKg, tdB, tdNote] = cellsOf(tr);
    liveSelect(tdName, L.efnis);
    liveLink(tdN, String(L.idx.length), "yfirlit", L.idx.filter(i => i < live.yfirlitTrs.length).map(i => live.yfirlitTrs[i]));
    liveSelect(tdKg, yfirlitRefs(L.idx));
    await liveCount(token, tdKg, L.kg, pace[li] * 0.5);

    for (const q of L.qs) await liveAsk(token, askMalmarQuestion, q, tr);
    L.kept = L.idx.filter(i => !state.excludedIndices.has(i));
    L.netKg = sumKg(L.kept, state.rows);
    const notes = [L.why.note];
    let noteCls = L.bucket === "Ýmsir" ? "xl-muted" : "";
    for (const q of L.qs) {
      const out = state.excludedIndices.has(q.idx);
      notes.push(`Stór færsla ${fmt(q.row.thyngd)} kg: ${out ? "sleppt" : "tekin með"} (þitt val)`);
      noteCls = out ? "xl-bad" : "xl-neutral";
    }
    if (L.kept.length !== L.idx.length) {
      tdN.querySelector(".xl-link").textContent = String(L.kept.length);
      liveSelect(tdKg, yfirlitRefs(L.kept));
      await liveCount(token, tdKg, L.netKg, 400, { from: L.kg });
    }
    if (!L.kept.length) { L.bucket = null; tr.classList.add("xl-out"); }
    tdB.innerHTML = L.bucket ? bucketHTML(L.bucket) : "—";
    tdB.dataset.f = L.why.f;
    tdNote.textContent = notes.join(" · ");
    if (noteCls) tdNote.classList.add(noteCls);
    liveSelect(tdB);
    running += L.netKg;
    liveStatus(`Fyrirtæki <b>${li + 1}</b> af ${lines.length} · Summa: <b>${fmt(running)} kg</b>`);
    await liveSleep(token, pace[li] * 0.5);
  }
  const tot = liveRow("fyrirtaeki", [{ text: "Samtals" }, {}, {}, { text: `${lines.length} línur` }, {}], { cls: "xl-total" });
  const [, tN, tKg] = cellsOf(tot);
  tN.textContent = fmt(lines.reduce((s, L) => s + L.kept.length, 0));
  liveSelect(tKg, sheetRefs("Fyrirtæki", "C", lineTrs).replace("Fyrirtæki!", ""));
  await liveCount(token, tKg, running, 500);
  await liveSleep(token, 400);
  return lines;
}

// Step 4 (málmar) — the final sheet, same rows and columns as the xlsx
async function livePhaseBucketsMalmar(token, buckets, lines) {
  const COLS = ["E", "F", "G", "H", "I", "J", "K"];
  liveAddTab("bakkar", "Bakkar", [
    { label: "Bakki", w: "auto" }, { label: "Ferðir", w: "46px", align: "r" }, { label: "Bílar", w: "42px", align: "r" },
    { label: "Bíll", w: "62px", align: "r" }, { label: "Rafg.", w: "52px", align: "r" }, { label: "Hvarfak.", w: "58px", align: "r" },
    { label: "Spennar", w: "56px", align: "r" }, { label: "Góðm.", w: "56px", align: "r" }, { label: "Stór h.", w: "50px", align: "r" },
    { label: "Annað", w: "66px", align: "r" }, { label: "Samtals", w: "74px", align: "r" },
  ], { minWidth: 760, compact: true });
  const parts = {};
  for (const L of lines) if (L.bucket) (parts[L.bucket] = parts[L.bucket] || []).push(L);
  const names = MALMAR_BUCKETS.filter(b => b !== "Bílar og varahlutir");
  const totalOf = b => b ? COLS.reduce((s, k) => s + (b[k] || 0), 0) : 0;
  const pace = livePace(names.map(n => totalOf(buckets[n])), LIVE_BUDGET.buckets, 90, 1100);
  let pi = 0, running = 0;
  const trs = [];
  for (const bname of MALMAR_BUCKETS) {
    if (bname === "Bílar og varahlutir") {
      liveRow("bakkar", [{ text: bname, colspan: 11 }], { cls: "xl-group" });
      continue;
    }
    const b = buckets[bname] || { trips: 0, carCount: 0 };
    const ms = pace[pi++];
    const total = totalOf(b);
    const tr = liveRow("bakkar", [{ html: bucketHTML(bname) }, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}], { cls: "xl-new" + (total ? "" : " xl-zero") });
    trs.push(tr);
    const c = cellsOf(tr);
    const ls = (parts[bname] || []).slice().sort((x, y) => y.netKg - x.netKg);
    if (ls.length) {
      liveLink(c[0], bucketHTML(bname), "fyrirtaeki", ls.map(L => L.tr));
      c[0].dataset.f = `${bname}: ${ls.length} fyrirtæki · ` + ls.map(L => `${L.efnis} (${fmt(L.netKg)})`).join(", ");
    }
    const rn = tr.dataset.rn;
    const vals = [
      [b.trips || 0, "Ferðir: færslur frá sama aðila innan 30 mín teljast ein ferð"],
      [b.carCount || 0, `=SUMIFS(Fjöldi;Bakki;"${bname}";Dálkur;"E")`],
      ...COLS.map(k => [b[k] || 0, `=SUMIFS(Þyngd;Bakki;"${bname}";Dálkur;"${k}")`]),
    ];
    const cellMs = total ? ms * 0.7 / vals.length : 0;
    for (let k = 0; k < vals.length; k++) {
      const [v, f] = vals[k];
      if (cellMs) { liveSelect(c[k + 1], f); await liveCount(token, c[k + 1], v, cellMs * 0.8); await liveSleep(token, cellMs * 0.2); }
      else { c[k + 1].textContent = fmt(v); c[k + 1].dataset.f = f; }
    }
    liveSelect(c[10], `=SUM(D${rn}:J${rn})`);
    await liveCount(token, c[10], total, total ? ms * 0.2 : 0);
    running += total;
    liveStatus(`Bakkar <b>${pi}</b> af ${names.length} · Summa: <b>${fmt(running)} kg</b>`);
    await liveSleep(token, total ? ms * 0.1 : Math.min(ms, 80));
  }
  const tot = liveRow("bakkar", [{ text: "Samtals:" }, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}], { cls: "xl-total" });
  const c = cellsOf(tot);
  const first = trs[0].dataset.rn, last = trs[trs.length - 1].dataset.rn;
  const all = names.map(n => buckets[n] || {});
  const colTotals = [
    all.reduce((s, b) => s + (b.trips || 0), 0),
    all.reduce((s, b) => s + (b.carCount || 0), 0),
    ...COLS.map(k => all.reduce((s, b) => s + (b[k] || 0), 0)),
  ];
  colTotals.forEach((v, k) => { c[k + 1].textContent = fmt(v); c[k + 1].dataset.f = `=SUM(${colLetter(k + 1)}${first}:${colLetter(k + 1)}${last})`; });
  liveSelect(c[10], `=SUM(K${first}:K${last})`);
  await liveCount(token, c[10], running, 600);
  await liveSleep(token, 300);
  return `Bakkar!K${tot.dataset.rn}`;
}

async function livePhaseCheckMalmar(token, fileTotal, buckets, lines, samtalsRef) {
  const COLS = ["E", "F", "G", "H", "I", "J", "K"];
  const rows = state.rows;
  const overrides = state.malmarEfnisOverrides || {};
  const filtered = [], skippedL = [], skippedBig = [];
  rows.forEach((r, i) => {
    const key = normKey(r.lysing);
    if (!key || MALMAR_EFNIS_EXCLUDE.has(key)) filtered.push(i);
    else if (overrides[r.lysing] === "skip") skippedL.push(i);
    else if (state.excludedIndices.has(i)) skippedBig.push(i);
  });
  const final = MALMAR_BUCKETS.reduce((s, n) => s + (buckets[n] ? COLS.reduce((t, k) => t + (buckets[n][k] || 0), 0) : 0), 0);
  const steps = [
    { label: "Yfirlit — allar færslur", n: rows.length, kg: fileTotal, f: `=${live.yfirlitTotalRef}` },
    { label: "Ekki málmar — síað út (dekk, timbur, útflutningur, „út“)", n: -filtered.length, kg: -sumKg(filtered, rows), f: yfirlitRefs(filtered) },
  ];
  if (skippedL.length) steps.push({ label: "Óþekkt efnislýsing sleppt (þitt val)", n: -skippedL.length, kg: -sumKg(skippedL, rows), f: yfirlitRefs(skippedL) });
  if (skippedBig.length) steps.push({ label: "Stórar færslur sleppt (þitt val)", n: -skippedBig.length, kg: -sumKg(skippedBig, rows), f: yfirlitRefs(skippedBig) });
  const keptN = rows.length - filtered.length - skippedL.length - skippedBig.length;
  steps.push({ label: "Í lokaskjali (Samtals)", n: keptN, kg: final, f: `=${samtalsRef}`, cls: "xl-total" });
  const removed = sumKg(filtered, rows) + sumKg(skippedL, rows) + sumKg(skippedBig, rows);
  const ymsir = lines.filter(L => L.bucket === "Ýmsir");
  const ymsirKg = buckets["Ýmsir"] ? COLS.reduce((t, k) => t + (buckets["Ýmsir"][k] || 0), 0) : 0;
  return livePhaseCheck(token, fileTotal, steps, final, removed, [
    { label: "Þar af í Ýmsir", text: `${new Set(ymsir.map(L => L.efnis)).size} fyrirtæki`, kg: ymsirKg, rows: ymsir.map(L => L.tr) },
  ]);
}
