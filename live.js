// ============================================================
// Fura — Utanumhald: live view
// Shows how the final numbers are reached, like watching someone work in
// Excel at 2–3× speed (~1 min, not counting time spent answering).
// Same data, same questions, same final xlsx.
//
// Clarity rules: one calculation on screen at a time, written in plain
// numbers and words (no cell references), at most 5 numbers shown
// (biggest first), the current row highlighted, zeros filled silently.
// ============================================================

// Time budget per step in ms (≈ 1 min without waiting for answers; málmar ≈ 1½ min)
const LIVE_BUDGET = { read: 2500, efni: 9000, companies: 36000, buckets: 12000, check: 4500 };
const CALC_MAX_TERMS = 5;

const XL_PALETTE = [
  "#2563eb", "#16a34a", "#d97706", "#9333ea", "#dc2626", "#0891b2", "#db2777", "#65a30d",
  "#7c3aed", "#ea580c", "#0d9488", "#4f46e5", "#b45309", "#be123c", "#0369a1", "#15803d",
];
const XL_COL_LABELS = { E: "Bíll", F: "Rafgeymar", G: "Hvarfakútar", H: "Spennar", I: "Góðmálmar", J: "Stór heimilistæki", K: "Annað brotajárn" };
const MALMAR_COLS = ["E", "F", "G", "H", "I", "J", "K"];

// Word pairs [singular, plural] — Icelandic uses singular for 1, 21, 31 … (not 11)
const W = {
  row: ["færsla", "færslur"],
  co: ["fyrirtæki", "fyrirtæki"],
  bk: ["bakki", "bakkar"],
  col: ["dálkur", "dálkar"],
  trip: ["ferð", "ferðir"],
  car: ["bíll", "bílar"],
  lys: ["efnislýsing", "efnislýsingar"],
  grp: ["hópur", "hópar"],
};
const pl = (n, w) => (Math.abs(n) % 10 === 1 && Math.abs(n) % 100 !== 11) ? w[0] : w[1];
const nw = (n, w) => `${fmt(n)} ${pl(n, w)}`;

const live = {
  run: 0,              // run token; bumped on reset so an old run stops
  paused: false,
  instant: false,      // "Klára strax": skip the animation, still stop for questions
  forceInstant: false, // test hook
  resume: null,
  waitMs: 0,
  startedAt: 0,
  yieldN: 0,
  tabs: {},
  activeTd: null,
  curTr: null,
  hl: [],
  colors: {},
  jumps: new WeakMap(), // td → { tab, rows: [tr] }
  calcs: new WeakMap(), // td → calculation shown in the bar
  yfirlitTrs: [],
  mismatches: [],       // calculations whose numbers don't add up (should always stay empty)
  backStack: [],        // where "← Til baka" returns to after clicking a blue number
  currentTab: null,
};
class LiveAbort extends Error {}

const xl = {
  root: document.getElementById("live-sheet"),
  calcTitle: document.getElementById("xl-calc-title"),
  calcSub: document.getElementById("xl-calc-sub"),
  calcExpr: document.getElementById("xl-calc-expr"),
  calcTotal: document.getElementById("xl-calc-total"),
  wrap: document.getElementById("xl-grid-wrap"),
  back: document.getElementById("xl-back"),
  backBtn: document.getElementById("xl-back-btn"),
  backText: document.getElementById("xl-back-text"),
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
const fmtDec = v => (Number(v) || 0).toLocaleString("is-IS", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const sumKg = (idx, rows) => idx.reduce((s, i) => s + rows[i].thyngd, 0);
const byBig = (a, b) => b.v - a.v;
const q = s => `„${xlEsc(s)}“`;
const kgB = v => `<b>${fmt(v)} kg</b>`;

// ---------- run control ----------
function liveReset() {
  live.run++;
  live.paused = false;
  live.instant = false;
  if (live.resume) { const r = live.resume; live.resume = null; r(); }
  live.tabs = {};
  live.activeTd = null;
  live.curTr = null;
  live.hl = [];
  live.colors = {};
  live.jumps = new WeakMap();
  live.calcs = new WeakMap();
  live.yfirlitTrs = [];
  live.mismatches = [];
  live.backStack = [];
  live.currentTab = null;
  xl.back.classList.add("hidden");
  xl.wrap.innerHTML = "";
  xl.tabs.innerHTML = "";
  xl.status.innerHTML = "";
  calcRender(null);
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
  xl.pause.textContent = "⏸ Hlé";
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

// ---------- the calculation bar ----------
// spec: { title, sub, terms: [{ v, cap }], total, unit, more, rule, result, text, badge, badgeCls }
function termHTML(t, first) {
  const neg = t.neg != null ? t.neg : t.v < 0;
  const op = first ? (neg ? `<span class="xl-op">−</span>` : "") : `<span class="xl-op">${neg ? "−" : "+"}</span>`;
  const cap = t.cap ? `<span class="xl-cap">${xlEsc(t.cap)}</span>` : "";
  return `${op}<span class="xl-term${neg ? " neg" : ""}">${cap}${(t.format || fmt)(Math.abs(t.v))}</span>`;
}
function unitText(spec, v) {
  const u = spec.unit === undefined ? "kg" : spec.unit;
  if (!u) return "";
  return " " + (Array.isArray(u) ? pl(v, u) : u);
}

function calcRender(spec, shown = null, running = null) {
  if (!spec) {
    xl.calcTitle.textContent = "";
    xl.calcSub.textContent = "";
    xl.calcExpr.innerHTML = "";
    xl.calcTotal.innerHTML = "";
    return;
  }
  const done = shown == null;
  xl.calcTitle.textContent = spec.title || "";
  xl.calcSub.textContent = spec.sub || "";
  xl.calcTotal.classList.toggle("done", done && !spec.pending);
  if (spec.rule != null) {
    xl.calcExpr.innerHTML = `<span class="xl-rule">${spec.rule}</span>`;
    xl.calcTotal.innerHTML = spec.result != null ? `<span class="xl-arrow">→</span>${spec.result}` : "";
    return;
  }
  // Total first, so the expression knows how much room is left
  const val = done ? spec.total : running;
  const f = spec.format || fmt;
  const badge = done && spec.badge ? `<span class="xl-badge ${spec.badgeCls || ""}">${spec.badge}</span>` : "";
  xl.calcTotal.innerHTML = val == null ? "" : `<span class="xl-op">=</span>${f(val)}${unitText(spec, val)}${badge}`;
  if (spec.text != null) {
    xl.calcExpr.innerHTML = `<span class="xl-rule">${spec.text}</span>`;
    return;
  }
  // Show only as many numbers as fit — never a half-cut number
  const terms = spec.terms || [];
  const n = done ? terms.length : shown;
  const build = vis => {
    let html = "";
    for (let i = 0; i < vis; i++) html += termHTML(terms[i], i === 0);
    if (n > vis) {
      const allNeg = terms.slice(vis, n).every(t => (t.neg != null ? t.neg : t.v < 0));
      html += `<span class="xl-op">${allNeg ? "−" : "+"}</span><span class="xl-more">${nw(n - vis, spec.more || W.row)} í viðbót</span>`;
    }
    return html;
  };
  let vis = Math.min(n, CALC_MAX_TERMS);
  xl.calcExpr.innerHTML = build(vis);
  while (vis > 1 && xl.calcExpr.scrollWidth > xl.calcExpr.clientWidth + 1) xl.calcExpr.innerHTML = build(--vis);
}

// Every calculation is checked before it is shown: its numbers must add up to its total
function setCalc(td, spec) {
  if (spec && spec.terms && spec.terms.length && spec.total != null) {
    const sum = spec.terms.reduce((t, x) => t + x.v, 0);
    if (Math.abs(sum - spec.total) > 0.5) {
      live.mismatches.push({ title: spec.title, sub: spec.sub, sum, total: spec.total });
      console.error("Útreikningur stemmir ekki:", spec.title, spec.sub, sum, "≠", spec.total);
    }
  }
  live.calcs.set(td, spec);
}

// Add up the terms one by one: the bar and the cell show the running total
async function liveSum(token, td, spec, ms) {
  liveSelect(td, { render: false });
  setCalc(td, spec);
  const terms = spec.terms || [];
  const N = terms.length;
  const f = spec.format || fmt;
  if (liveFast() || ms < 90 || !N) {
    calcRender(spec);
    td.textContent = f(spec.total);
    return;
  }
  // First terms one at a time (readable), the rest in a few quick chunks
  const steps = [];
  const head = Math.min(N, CALC_MAX_TERMS);
  for (let k = 1; k <= head; k++) steps.push(k);
  const chunks = Math.min(N - head, 5);
  for (let c = 1; c <= chunks; c++) steps.push(head + Math.round((N - head) * c / chunks));
  const per = ms * 0.85 / steps.length;
  let run = 0, j = 0;
  for (const k of steps) {
    while (j < k) run += terms[j++].v;
    calcRender(spec, k, run);
    td.textContent = f(run);
    await liveSleep(token, per);
  }
  calcRender(spec);
  td.textContent = f(spec.total);
  await liveSleep(token, ms * 0.15);
}

// Show a rule (why something goes where) for a cell
function liveRule(td, spec) {
  setCalc(td, spec);
  liveSelect(td);
}

// ---------- questions ----------
async function liveAsk(token, askFn, qq, tr) {
  liveCheck(token);
  tr.classList.remove("xl-new");
  tr.classList.add("xl-asking");
  liveScrollTo(tr);
  xl.wait.classList.remove("hidden");
  xl.pause.disabled = true;
  const t0 = performance.now();
  await new Promise(res => askFn(qq, res));
  live.waitMs += performance.now() - t0;
  liveCheck(token);
  tr.classList.remove("xl-asking");
  xl.wait.classList.add("hidden");
  xl.pause.disabled = live.instant;
}

// Why the program is asking — shown in the bar while it waits
function questionRule(qq) {
  const thr = state.threshold;
  switch (qq.type) {
    case "suspicious":
      return `Ein færsla upp á ${kgB(qq.row.thyngd)} er yfir 20.000 kg og gæti verið villa`;
    case "malmar-suspicious":
      return `Ein færsla upp á ${kgB(qq.row.thyngd)} er yfir 50.000 kg og gæti verið villa`;
    case "unknown-big":
      return `Nýtt fyrirtæki með ${kgB(qq.sum)} — yfir ${fmt(thr)} kg mörkunum`;
    case "similar-unknown":
      return `Nýtt nafn sem líkist ${q(qq.match.key)} (${Math.round(qq.match.score * 100)}% eins)`;
    case "known-small":
      return `Aðeins ${kgB(qq.sum)} — undir ${fmt(thr)} kg mörkunum`;
    case "malmar-new-efnis":
      return `${q(qq.lysing)} er ekki á efnislistanum og er ${kgB(qq.kg)} — yfir 1.000 kg`;
    default:
      return "Þarf þitt svar";
  }
}
async function liveAskAt(token, askFn, qq, tr, td, title) {
  liveRule(td, { title, sub: "Óljóst — þarf þitt svar", rule: questionRule(qq), result: `<span class="xl-ask">spurning í spjallinu</span>` });
  await liveAsk(token, askFn, qq, tr);
}

function liveDone(token) {
  liveCheck(token);
  xl.ctrls.classList.add("hidden");
  const secs = Math.round((performance.now() - live.startedAt - live.waitMs) / 1000);
  live.lastRunSecs = secs;
  if (live.activeTd) live.activeTd.classList.remove("xl-active");
  if (live.curTr) live.curTr.classList.remove("xl-current");
  live.hl.forEach(n => n.classList.remove("xl-hl"));
  calcRender({ title: "Tilbúið", sub: "", text: "Smelltu á tölu til að sjá hvernig hún er reiknuð. Bláar tölur sýna færslurnar á bak við." });
  liveStatus(`Tilbúið · ${secs} sek.`);
  setTimeout(() => el.downloadArea.scrollIntoView({ block: "nearest", behavior: "smooth" }), 50);
}

// ---------- sheet building ----------
function liveAddTab(id, label, cols, { minWidth = 0, compact = false } = {}) {
  liveClearBack();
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
  tabBtn.onclick = () => { liveClearBack(); liveShowTab(id); };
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
  live.currentTab = id;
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
    if (c.colspan) td.colSpan = c.colspan;
    tr.appendChild(td);
  });
  t.tbody.appendChild(tr);
  return tr;
}

const cellsOf = tr => [...tr.children].slice(1);

function liveSelect(td, { scroll = true, render = true } = {}) {
  if (!td) return;
  if (live.activeTd) live.activeTd.classList.remove("xl-active");
  live.hl.forEach(n => n.classList.remove("xl-hl"));
  td.classList.add("xl-active");
  live.activeTd = td;
  const tr = td.parentElement;
  if (live.curTr !== tr) {
    if (live.curTr) live.curTr.classList.remove("xl-current");
    if (!tr.classList.contains("xl-hdr")) tr.classList.add("xl-current");
    live.curTr = tr;
  }
  const table = tr.closest("table");
  let ci = 0;
  for (const c of cellsOf(tr)) { if (c === td) break; ci += c.colSpan || 1; }
  const colHead = table.tHead.rows[0].children[ci + 1];
  live.hl = [tr.firstChild, colHead].filter(Boolean);
  live.hl.forEach(n => n.classList.add("xl-hl"));
  if (render) {
    const spec = live.calcs.get(td);
    if (spec) calcRender(spec);
  }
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

// A blue "link" in a cell that jumps to the rows behind it
function liveLink(td, html, tab, rows) {
  td.innerHTML = `<span class="xl-link">${html}</span>`;
  live.jumps.set(td, { tab, rows });
}
const yfirlitRows = idx => idx.filter(i => i < live.yfirlitTrs.length).map(i => live.yfirlitTrs[i]);
const rowTerms = idx => idx.slice().sort((a, b) => a - b).map(i => ({ v: state.rows[i].thyngd }));

// Company lines: with many companies (málmar) the biggest ones always get time to be read,
// and the run is allowed to take a bit longer (up to ~1½ min in all)
function livePaceLines(kgs) {
  const n = kgs.length;
  const budget = LIVE_BUDGET.companies * Math.min(1.7, Math.max(1, n / 60));
  if (n <= 30) return livePace(kgs, budget);
  const K = 15, keyMs = 2000;
  const rest = livePace(kgs.slice(K), Math.max(budget - K * keyMs, (n - K) * 110), 110, 700);
  return [...kgs.slice(0, K).map(() => keyMs), ...rest];
}

// Pace items so the whole step takes ~budget ms; bigger items get more time
function livePace(kgs, budget, min = 45, max = 1800) {
  const top = Math.max(1, ...kgs);
  const w = kgs.map(k => 0.4 + 1.8 * Math.sqrt(Math.max(0, k) / top));
  const sum = w.reduce((a, b) => a + b, 0) || 1;
  return w.map(x => Math.max(min, Math.min(max, budget * x / sum)));
}

// Click a cell → its calculation in the bar. Click a blue link → the rows behind it.
// ---------- blue numbers: jump to the rows behind them, and back ----------
function liveJump(td) {
  const j = live.jumps.get(td);
  if (!j || !live.tabs[j.tab]) return;
  const from = live.tabs[live.currentTab];
  let name = (cellsOf(td.parentElement)[0]?.textContent || "").trim().replace(/^Þar af í /, "");
  const n = j.rows.length;
  const what = j.tab === "yfirlit" ? `${nw(n, W.row)} í Yfirliti` : nw(n, W.co);
  live.backStack.push({
    tab: live.currentTab,
    scrollTop: from ? from.sheet.scrollTop : 0,
    td,
    text: `Þú ert að skoða <b>${what}</b> á bak við <b>${q(name)}</b> · aðrar línur eru faldar`,
  });
  // The sum being checked stays in the bar while you look at its rows
  const spec = [live.calcs.get(td), ...cellsOf(td.parentElement).map(c => live.calcs.get(c))].find(x => x && x.terms && x.terms.length);
  liveShowTab(j.tab);
  const sheet = live.tabs[j.tab];
  sheet.tbody.querySelectorAll(".xl-flash").forEach(r => r.classList.remove("xl-flash"));
  j.rows.forEach(tr => tr.classList.add("xl-flash"));
  sheet.tbody.classList.add("xl-filtered");   // like an Excel filter: only these rows
  sheet.sheet.scrollTop = 0;
  if (j.rows[0]) liveSelect(cellsOf(j.rows[0])[0], { render: false });
  if (spec) calcRender(spec);
  liveBackBanner();
}

function liveBack() {
  const e = live.backStack.pop();
  if (!e) return liveClearBack();
  const leaving = live.tabs[live.currentTab];
  if (leaving) {
    leaving.tbody.querySelectorAll(".xl-flash").forEach(r => r.classList.remove("xl-flash"));
    leaving.tbody.classList.remove("xl-filtered");
  }
  liveShowTab(e.tab);
  const t = live.tabs[e.tab];
  if (t) t.sheet.scrollTop = e.scrollTop;
  if (e.td && e.td.isConnected) liveSelect(e.td, { scroll: false });
  liveBackBanner();
}

function liveBackBanner() {
  const top = live.backStack[live.backStack.length - 1];
  if (!top || !live.tabs[top.tab]) { xl.back.classList.add("hidden"); return; }
  xl.backText.innerHTML = top.text;
  xl.backBtn.textContent = `← Til baka í ${live.tabs[top.tab].label}`;
  xl.back.classList.remove("hidden");
}

function liveClearBack() {
  live.backStack = [];
  xl.wrap.querySelectorAll(".xl-flash").forEach(r => r.classList.remove("xl-flash"));
  xl.wrap.querySelectorAll(".xl-filtered").forEach(b => b.classList.remove("xl-filtered"));
  xl.back.classList.add("hidden");
}

xl.backBtn.addEventListener("click", liveBack);
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && !xl.back.classList.contains("hidden")) { e.preventDefault(); liveBack(); }
});

// Click a cell → its calculation in the bar. Click a blue number → the rows behind it.
xl.wrap.addEventListener("click", e => {
  const td = e.target.closest("td");
  if (!td || td.classList.contains("xl-rn")) return;
  liveSelect(td, { scroll: false });
  if (!live.calcs.get(td)) calcRender({ title: td.textContent.trim(), sub: "", text: "" });
  if (e.target.closest(".xl-link")) liveJump(td);
});
xl.wrap.addEventListener("mouseover", e => {
  const td = e.target.closest("td");
  if (td && !td.title && td.scrollWidth > td.clientWidth) td.title = td.textContent;
});
xl.pause.addEventListener("click", () => {
  live.paused = !live.paused;
  xl.pause.textContent = live.paused ? "▶ Áfram" : "⏸ Hlé";
  if (!live.paused && live.resume) { const r = live.resume; live.resume = null; r(); }
});
xl.skip.addEventListener("click", () => {
  live.instant = true;
  live.paused = false;
  xl.pause.textContent = "⏸ Hlé";
  xl.pause.disabled = true;
  xl.skip.disabled = true;
  if (live.resume) { const r = live.resume; live.resume = null; r(); }
});

// Shared "company line" columns
const COMPANY_COLS = [
  { label: "Efniseigandi", w: "30%" }, { label: "Færslur", w: "68px", align: "r" }, { label: "Kg", w: "13%", align: "r" },
  { label: "Bakki", w: "22%" }, { label: "Athugasemd", w: "auto" },
];

// ============================================================
// Step 1 — Yfirlit: read every row, running total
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
      const tr = liveRow("yfirlit", [
        { text: fmtDags(r.dags) }, { text: r.efnis }, { text: r.flutn }, { text: r.lysing }, { text: fmt(r.thyngd) },
      ]);
      setCalc(cellsOf(tr)[4], { title: r.efnis || "(autt)", sub: `${fmtDags(r.dags)} · ${r.lysing}`, text: "Ein færsla úr Yfirliti", total: r.thyngd });
      trs.push(tr);
    }
    if ((i + 1) % chunk === 0 || i === N - 1) {
      const last = trs[trs.length - 1];
      if (last) liveSelect(cellsOf(last)[4], { render: false });
      calcRender({ title: "Les Yfirlit", sub: "Allar færslur lagðar saman", text: `${fmt(i + 1)} af ${nw(N, W.row)}`, total: sum, pending: true }, 0, sum);
      liveStatus(`Les færslur <b>${fmt(i + 1)}</b> af ${fmt(N)}`);
      await liveSleep(token, 50);
    }
  }
  live.yfirlitTrs = trs;
  if (N > CAP) liveRow("yfirlit", [{ text: `… ${fmt(N - CAP)} færslur til viðbótar (taldar með í summu)`, colspan: 5, cls: "xl-muted" }]);
  const tot = liveRow("yfirlit", [{ text: "Samtals" }, {}, {}, { text: nw(N, W.row) }, { text: "" }], { cls: "xl-total" });
  const td = cellsOf(tot)[4];
  setCalc(td, { title: "Samtals í Yfirliti", sub: "Þetta er upphafstalan", text: `Allar ${nw(N, W.row)} lagðar saman`, total: fileTotal });
  liveSelect(td);
  await liveCount(token, td, fileTotal, 500);
  live.yfirlitTotalTd = td;
  await liveSleep(token, 700);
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
    await livePhaseBucketsStandard(token, final.buckets, lines);
    const check = await livePhaseCheckStandard(token, fileTotal, final.buckets, lines);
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

// One company line: add up its rows, ask its questions, then decide the bakki
async function liveCompanyLine(token, L, ms, askFn, tab, resultFn) {
  const tr = liveRow(tab, [{ text: L.efnis || "(autt)" }, {}, {}, {}, {}], { cls: "xl-new" });
  L.tr = tr;
  const [tdName, tdN, tdKg, tdB, tdNote] = cellsOf(tr);
  liveSelect(tdName, { render: false });
  liveLink(tdN, String(L.idx.length), "yfirlit", yfirlitRows(L.idx));
  setCalc(tdN, { title: L.efnis, sub: "Smelltu á bláu töluna til að sjá færslurnar", text: "Fjöldi færslna í Yfirliti", total: L.idx.length, unit: W.row });

  // Kg = this company's rows in Yfirlit, added up
  await liveSum(token, tdKg, { title: L.efnis, sub: `${nw(L.idx.length, W.row)} í Yfirliti`, terms: rowTerms(L.idx), total: L.kg }, ms * 0.5);

  for (const qq of L.qs) await liveAskAt(token, askFn, qq, tr, tdB, L.efnis);

  // Rows the user chose to skip
  L.kept = L.idx.filter(i => !state.excludedIndices.has(i));
  L.netKg = sumKg(L.kept, state.rows);
  if (L.kept.length !== L.idx.length) {
    const out = L.idx.filter(i => state.excludedIndices.has(i));
    tdN.querySelector(".xl-link").textContent = String(L.kept.length);
    await liveSum(token, tdKg, {
      title: L.efnis, sub: "Stór færsla sleppt (þitt val)",
      terms: [{ v: L.kg, cap: "allar færslur" }, ...out.map(i => ({ v: -state.rows[i].thyngd, cap: "sleppt" }))],
      total: L.netKg,
    }, 700);
  }

  const res = resultFn(L);
  L.bucket = res.bucket;
  tdB.innerHTML = res.bucket ? bucketHTML(res.bucket) : "—";
  tdNote.textContent = res.note;
  if (res.noteCls) tdNote.classList.add(res.noteCls);
  if (res.rowCls) tr.classList.add(res.rowCls);
  liveRule(tdB, { title: L.efnis, sub: "Í hvaða bakka?", rule: res.rule, result: res.bucket ? `<b>${bucketHTML(res.bucket)}</b>` : "<b>—</b>" });
  await liveSleep(token, ms * 0.5);
}

// Total row under the company lines
async function liveCompanyTotal(token, tab, lines, running) {
  const tot = liveRow(tab, [{ text: "Samtals" }, {}, {}, { text: nw(lines.length, W.co) }, {}], { cls: "xl-total" });
  const [, tN, tKg] = cellsOf(tot);
  tN.textContent = fmt(lines.reduce((s, L) => s + L.kept.length, 0));
  const terms = lines.filter(L => L.netKg).map(L => ({ v: L.netKg, cap: L.efnis })).sort(byBig);
  await liveSum(token, tKg, { title: "Samtals öll fyrirtæki", sub: "Á að vera jafnt og Yfirlit, að frádregnu því sem var sleppt", terms, total: running, more: W.co }, 1100);
  await liveSleep(token, 500);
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
  for (const qq of questions) {
    const L = qq.type === "suspicious" ? byIdx.get(qq.idx) : firstByEfnis.get(qq.efnis);
    if (L) L.qs.push(qq); else orphans.push(qq);
  }

  liveAddTab("fyrirtaeki", "Fyrirtæki", COMPANY_COLS);
  const pace = livePaceLines(lines.map(L => L.kg));
  let running = 0, divider = false;
  for (let li = 0; li < lines.length; li++) {
    const L = lines[li];
    if (!divider && L.kg < thr) {
      divider = true;
      liveRow("fyrirtaeki", [{ text: `Hér fyrir neðan: undir ${fmt(thr)} kg. Ný fyrirtæki fara í ${EINKA}, um þekkt fyrirtæki er spurt.`, colspan: 5 }], { cls: "xl-divider" });
    }
    await liveCompanyLine(token, L, pace[li], askQuestion, "fyrirtaeki", lineResultStandard);
    running += L.netKg;
    liveStatus(`Fyrirtæki <b>${li + 1}</b> af ${lines.length}`);
  }
  const lastTr = lines.length ? lines[lines.length - 1].tr : null;
  for (const qq of orphans) if (lastTr) await liveAsk(token, askQuestion, qq, lastTr);
  await liveCompanyTotal(token, "fyrirtaeki", lines, running);
  return lines;
}

function lineResultStandard(L) {
  const EINKA = einkaBucketName();
  const thr = state.threshold;
  const e = L.efnis, c = L.cls;
  const notes = [];
  let noteCls = "", rowCls = "";
  const big = L.qs.filter(x => x.type === "suspicious");
  for (const x of big) {
    const out = state.excludedIndices.has(x.idx);
    notes.push(`Stór færsla ${fmt(x.row.thyngd)} kg ${out ? "sleppt" : "tekin með"} (þitt val)`);
    noteCls = out ? "xl-bad" : "xl-neutral";
  }
  if (!L.kept.length) return { bucket: null, rule: "Allar færslur sleppt (þitt val)", note: notes.join(" · "), noteCls: "xl-bad", rowCls: "xl-out" };

  const { bucket } = resolveRowBucket(state.perRow[L.kept[0]], state.unknownDecisions, state.knownDecisions, state.mergeDecisions);
  const asked = L.qs.find(x => x.type !== "suspicious");
  let rule;
  if (c.unknownSorpa) {
    const where = L.sample.row.verk || L.sample.row.athug || "?";
    rule = `Sorpa, en staðurinn ${q(where)} er ekki á staðalistanum`;
    notes.unshift("Sorpa: óþekktur staður");
    noteCls = noteCls || "xl-neutral";
  } else if (c.group === "sorpa") {
    const kw = sorpaKeyword(L);
    rule = `Sorpa — verkstaðurinn er ${q(kw || "?")}`;
    notes.unshift("Sorpa eftir stað");
  } else if (c.bucket === "Kópasker") {
    rule = `Norðurþing með ${q("Kópasker")} í athugasemd`;
    notes.unshift("Kópasker");
  } else if (c.unknown) {
    if (asked) {
      const ans = state.mergeDecisions[e] ? `sameina við ${bucket}` : bucket === EINKA ? `setja í ${EINKA}` : "sér lína";
      rule = `${questionRule(asked)} · þú valdir: <b>${xlEsc(ans)}</b>`;
      notes.unshift(`Nýtt · þitt svar: ${ans}`);
      noteCls = noteCls || "xl-neutral";
    } else if (state.mergeDecisions[e]) {
      rule = `Sama nafn og ${q(bucket)}, sem er með sér línu (ehf./hf. ekki talið með)`;
      notes.unshift("Sameinað við þekkt nafn");
    } else {
      rule = `Nýtt fyrirtæki með ${kgB(L.kg)} — undir ${fmt(thr)} kg mörkunum`;
      notes.unshift(`Nýtt, undir ${fmt(thr)} kg`);
    }
  } else if (asked) {
    const ans = bucket === EINKA ? `setja í ${EINKA}` : "halda sér línu";
    rule = `${questionRule(asked)} · þú valdir: <b>${xlEsc(ans)}</b>`;
    notes.unshift(`Undir ${fmt(thr)} kg · þitt svar: ${ans}`);
    noteCls = noteCls || "xl-neutral";
  } else {
    rule = bucket === EINKA ? `${q(e)} er merkt sem einkaaðili` : `${q(e)} er með sér línu í lokaskjalinu`;
    notes.unshift(bucket === EINKA ? "Einkaaðili" : "Þekkt fyrirtæki");
  }
  return { bucket, rule, note: notes.join(" · "), noteCls, rowCls };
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
  const kgIdx = timbur ? 2 : 1;
  const srcIdx = timbur ? 4 : 2;

  const parts = {};
  for (const L of lines) if (L.bucket) (parts[L.bucket] = parts[L.bucket] || []).push(L);
  const layout = standardLayout(buckets);
  const all = layout.flatMap(g => g.items);
  const pace = livePace(all.map(b => b.total), LIVE_BUDGET.buckets, 250, 1600);
  let pi = 0, running = 0;
  const groupTotals = [];

  const writeBucket = async (b) => {
    const ms = pace[pi++];
    const ls = (parts[b.name] || []).slice().sort((x, y) => y.netKg - x.netKg);
    const cells = timbur ? [{ html: bucketHTML(b.name) }, {}, {}, {}, {}] : [{ html: bucketHTML(b.name) }, {}, {}];
    const tr = liveRow("bakkar", cells, { cls: "xl-new" });
    const c = cellsOf(tr);
    liveSelect(c[0], { render: false });
    const src = c[srcIdx];
    liveLink(src, nw(ls.length, W.co), "fyrirtaeki", ls.map(L => L.tr));
    src.insertAdjacentHTML("beforeend", ` <span class="xl-src">${xlEsc(ls.map(L => L.efnis).join(", "))}</span>`);
    const kgSpec = { title: b.name, sub: `${nw(ls.length, W.co)} lögð saman`, terms: ls.map(L => ({ v: L.netKg, cap: L.efnis })), total: b.total, more: W.co };
    setCalc(src, kgSpec);
    if (timbur) {
      await liveSum(token, c[1], { title: b.name, sub: "Hver færsla er ein ferð", terms: ls.map(L => ({ v: L.kept.length, cap: L.efnis })), total: b.trips, unit: W.trip, more: W.co }, ms * 0.3);
    }
    await liveSum(token, c[kgIdx], kgSpec, ms * (timbur ? 0.45 : 0.75));
    if (timbur) {
      const avg = b.trips ? b.total / b.trips : 0;
      c[3].textContent = avg.toLocaleString("is-IS", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      liveRule(c[3], { title: b.name, sub: "Meðalþungi á ferð", rule: `${kgB(b.total)} ÷ <b>${nw(b.trips, W.trip)}</b>`, result: `<b>${c[3].textContent} kg</b>` });
      await liveSleep(token, ms * 0.25);
    }
    running += b.total;
    liveStatus(`Bakki <b>${pi}</b> af ${all.length}`);
    return tr;
  };

  for (const g of layout) {
    if (g.type === "flat") {
      for (const b of g.items) await writeBucket(b);
      const tot = liveRow("bakkar", [{ text: "Samtals:" }, {}, {}, {}, {}], { cls: "xl-total" });
      const c = cellsOf(tot);
      const trips = g.items.reduce((s, b) => s + b.trips, 0);
      c[1].textContent = fmt(trips);
      setCalc(c[1], { title: "Samtals ferðir", sub: "", terms: g.items.map(b => ({ v: b.trips, cap: b.name })).sort(byBig), total: trips, unit: W.trip, more: W.bk });
      await liveSum(token, c[2], { title: "Samtals í lokaskjali", sub: `${nw(g.items.length, W.bk)} lagðir saman`, terms: g.items.map(b => ({ v: b.total, cap: b.name })).sort(byBig), total: running, more: W.bk }, 1200);
      live.finalTotalTd = c[2];
      await liveSleep(token, 500);
      return;
    }
    // Dekk: group header, its rows, then the group sum
    const head = liveRow("bakkar", [{ text: g.label }, {}, {}], { cls: "xl-group" + (g.placeholder ? " xl-placeholder" : "") });
    for (const b of g.items) await writeBucket(b);
    if (g.placeholder && !g.items.length) {
      liveRow("bakkar", [{ text: "" }, { text: "0" }, { text: "Engin færsla (fast í sniðmáti)", cls: "xl-muted" }]);
    }
    const sum = g.items.reduce((s, b) => s + b.total, 0);
    const hc = cellsOf(head);
    groupTotals.push({ v: sum, cap: g.label });
    await liveSum(token, hc[1], { title: g.label, sub: "Bakkarnir í þessum hópi lagðir saman", terms: g.items.map(b => ({ v: b.total, cap: b.name })).sort(byBig), total: sum, more: W.bk }, g.items.length ? 700 : 200);
    hc[2].textContent = g.items.length ? nw(g.items.length, W.bk) : "";
    await liveSleep(token, 200);
  }
  const tot = liveRow("bakkar", [{ text: "Samtals" }, {}, {}], { cls: "xl-total" });
  const tc = cellsOf(tot);
  await liveSum(token, tc[1], { title: "Samtals í lokaskjali", sub: "Hóparnir lagðir saman", terms: groupTotals.slice().sort(byBig), total: running, more: W.grp }, 1200);
  live.finalTotalTd = tc[1];
  await liveSleep(token, 500);
}

async function livePhaseCheckStandard(token, fileTotal, buckets, lines) {
  const EINKA = einkaBucketName();
  const N = state.rows.length;
  const excl = [...state.excludedIndices];
  const exclKg = sumKg(excl, state.rows);
  const final = Object.values(buckets).reduce((s, b) => s + b.total, 0);
  const finalN = Object.values(buckets).reduce((s, b) => s + b.trips, 0);
  const einkaLines = lines.filter(L => L.bucket === EINKA);
  const steps = [
    { label: "Yfirlit — allar færslur", n: N, kg: fileTotal, cap: "Yfirlit",
      spec: { title: "Upphafstala", sub: "Samtals í Yfirliti", text: `${nw(N, W.row)} í skránni`, total: fileTotal } },
    { label: "Sleppt — stórar færslur (þitt val)", n: -excl.length, kg: -exclKg || 0, cap: "sleppt",
      spec: { title: "Sleppt", sub: excl.length ? "Þú valdir að sleppa þessum færslum" : "Engu var sleppt", terms: excl.map(i => ({ v: -state.rows[i].thyngd, cap: state.rows[i].efnis, neg: true })), total: -exclKg || 0 } },
    { label: "Í lokaskjali (Samtals)", n: finalN, kg: final, cap: "lokaskjal", cls: "xl-total",
      spec: { title: "Í lokaskjali", sub: "Samtals úr flipanum Bakkar", terms: Object.entries(buckets).map(([n, b]) => ({ v: b.total, cap: n })).sort(byBig), total: final, more: W.bk } },
  ];
  return livePhaseCheck(token, fileTotal, steps, [
    { label: `Þar af í ${EINKA}`, text: nw(einkaLines.length, W.co), kg: buckets[EINKA] ? buckets[EINKA].total : 0, rows: einkaLines.map(L => L.tr) },
  ]);
}

// Reconciliation: Yfirlit − removed − final must be exactly 0
async function livePhaseCheck(token, fileTotal, steps, extras = []) {
  liveAddTab("afstemming", "Afstemming", [
    { label: "Liður", w: "46%" }, { label: "Færslur", w: "14%", align: "r" }, { label: "Kg", w: "18%", align: "r" }, { label: "Staða", w: "22%" },
  ]);
  liveStatus("Afstemming");
  const ms = LIVE_BUDGET.check / (steps.length + 2);
  for (const s of steps) {
    const tr = liveRow("afstemming", [{ text: s.label }, { text: fmt(s.n || 0) }, {}, {}], { cls: (s.cls || "") + " xl-new" });
    await liveSum(token, cellsOf(tr)[2], s.spec, ms);
    await liveSleep(token, ms * 0.3);
  }
  const final = steps[steps.length - 1].kg;
  const removed = -steps.slice(1, -1).reduce((t, s) => t + s.kg, 0) || 0;
  const diff = Math.round(fileTotal - removed - final);
  const ok = diff === 0;
  const tr = liveRow("afstemming", [{ text: "Mismunur (á að vera 0)" }, {}, {}, { text: ok ? "✓ Stemmir" : "✗ Stemmir ekki", cls: ok ? "xl-good" : "xl-bad" }], { cls: "xl-new" });
  await liveSum(token, cellsOf(tr)[2], {
    title: "Afstemming", sub: "Yfirlit − það sem var tekið út − lokaskjal",
    terms: [
      { v: fileTotal, cap: "Yfirlit" },
      { v: -removed, cap: "tekið út", neg: true },
      { v: -final, cap: "lokaskjal", neg: true },
    ],
    total: diff, badge: ok ? "✓ Stemmir" : "✗ Stemmir ekki", badgeCls: ok ? "good" : "bad",
  }, ms * 1.5);
  for (const x of extras) {
    const r = liveRow("afstemming", [{ text: x.label }, {}, { text: fmt(x.kg) }, {}], { cls: "xl-info" });
    const rc = cellsOf(r);
    if (x.rows) liveLink(rc[1], xlEsc(x.text), "fyrirtaeki", x.rows); else rc[1].textContent = x.text;
  }
  liveSelect(cellsOf(tr)[2]);
  await liveSleep(token, ms);
  return { ok, diff, fileTotal, removedKg: removed, final };
}

function liveCheckMessage(c) {
  return c.ok
    ? `Afstemming: <b>${fmt(c.fileTotal)} kg</b> í Yfirliti − <b>${fmt(c.removedKg)} kg</b> tekið út = <b>${fmt(c.final)} kg</b> í lokaskjali. ✓ Stemmir.`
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
    await livePhaseEfni(token, questions.filter(x => x.type === "malmar-new-efnis"));
    const lines = await livePhaseCompaniesMalmar(token, questions.filter(x => x.type === "malmar-suspicious"));
    const buckets = computeMalmarFinal();
    await livePhaseBucketsMalmar(token, buckets, lines);
    const check = await livePhaseCheckMalmar(token, fileTotal, buckets, lines);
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
  const pace = livePace(lines.map(L => L.kg), LIVE_BUDGET.efni, 100, 1600);
  let included = 0;
  const inLines = [];
  for (let li = 0; li < lines.length; li++) {
    const L = lines[li];
    const key = normKey(L.lysing);
    const name = L.lysing || "(autt)";
    const tr = liveRow("efni", [{ text: name }, {}, {}, {}, {}], { cls: "xl-new" });
    const [tdName, tdN, tdKg, tdCol, tdNote] = cellsOf(tr);
    liveSelect(tdName, { render: false });
    liveLink(tdN, String(L.idx.length), "yfirlit", yfirlitRows(L.idx));
    await liveSum(token, tdKg, { title: name, sub: `${nw(L.idx.length, W.row)} í Yfirliti`, terms: rowTerms(L.idx), total: L.kg }, pace[li] * 0.5);

    let col = null, note = "", noteCls = "", rule;
    if (!key || MALMAR_EFNIS_EXCLUDE.has(key)) {
      rule = !key ? "Engin efnislýsing" : `${q(L.lysing)} er ekki málmur (eða útflutningur)`;
      note = "Síað út";
      tr.classList.add("xl-out");
    } else if (MALMAR_EFNIS_TO_COL[key]) {
      col = MALMAR_EFNIS_TO_COL[key];
      rule = `${q(L.lysing)} er á efnislistanum`;
    } else {
      const qq = questions.find(x => x.lysing === L.lysing);
      if (qq) {
        await liveAskAt(token, askMalmarQuestion, qq, tr, tdCol, name);
        const o = state.malmarEfnisOverrides[L.lysing];
        if (o === "skip") { rule = `${questionRule(qq)} · þú valdir: <b>sleppa</b>`; note = "Óþekkt · þitt svar: sleppa"; noteCls = "xl-bad"; tr.classList.add("xl-out"); }
        else { col = o; rule = `${questionRule(qq)} · þú valdir: <b>${XL_COL_LABELS[o]}</b>`; note = `Óþekkt · þitt svar: ${XL_COL_LABELS[o]}`; noteCls = "xl-neutral"; }
      } else {
        col = MALMAR_UNKNOWN_DEFAULT_COL;
        rule = `${q(L.lysing)} er ekki á efnislistanum, ${kgB(L.kg)} — undir 1.000 kg`;
        note = "Óþekkt, undir 1.000 kg";
        noteCls = "xl-neutral";
      }
    }
    tdCol.textContent = col ? `${col} · ${XL_COL_LABELS[col]}` : "—";
    tdNote.textContent = note;
    if (noteCls) tdNote.classList.add(noteCls);
    liveRule(tdCol, { title: name, sub: "Í hvaða dálk?", rule, result: `<b>${col ? xlEsc(XL_COL_LABELS[col]) : "síað út"}</b>` });
    if (col) { included += L.kg; inLines.push(L); }
    liveStatus(`Efnislýsing <b>${li + 1}</b> af ${lines.length}`);
    await liveSleep(token, pace[li] * 0.5);
  }
  const tot = liveRow("efni", [{ text: "Samtals málmar" }, {}, {}, { text: "" }, { text: "Fer áfram í flokkun" }], { cls: "xl-total" });
  const c = cellsOf(tot);
  await liveSum(token, c[2], { title: "Samtals málmar", sub: "Það sem fer áfram — annað er síað út", terms: inLines.map(L => ({ v: L.kg, cap: L.lysing })), total: included, more: W.lys }, 1100);
  await liveSleep(token, 500);
}

function malmarReason(c) {
  const ek = normKey(c.efnis), fk = normKey(c.flutn);
  if (MALMAR_EFNIS_MAPPING[ek]) return { kind: "efnis", note: "Efniseigandi með sér línu", rule: `Efniseigandinn ${q(c.efnis)} er með sér línu í lokaskjalinu` };
  if (c.column === "E") {
    return MALMAR_CAR_EFNIS_MAPPING[ek]
      ? { kind: "car", note: "Bíll · eigandinn með sér línu", rule: `Bíll í eigu ${q(c.efnis)}, sem er með sér línu í lokaskjalinu` }
      : { kind: "ymsir", note: "Engin sér lína → Ýmsir", rule: `Bíll í eigu ${q(c.efnis)}, sem er ekki með sér línu` };
  }
  return MALMAR_FLUTN_MAPPING[fk]
    ? { kind: "flutn", note: `Flutt af ${c.flutn}`, rule: `Flutt inn af ${q(c.flutn)}, sem er með sér línu` }
    : { kind: "ymsir", note: "Engin sér lína → Ýmsir", rule: `Hvorki ${q(c.efnis)} né flutningsaðilinn ${q(c.flutn)} er með sér línu` };
}

// Step 3 (málmar) — company totals and which bakki they go to
async function livePhaseCompaniesMalmar(token, questions) {
  const withIdx = state.rows.map((r, i) => ({ ...r, __i: i }));
  const { classified } = classifyMalmarRows(withIdx, state.malmarEfnisOverrides || {});
  live.colOf = {};
  const map = new Map();
  for (const c of classified) {
    live.colOf[c.__i] = c.column;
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
  for (const qq of questions) { const L = byIdx.get(qq.idx); if (L) L.qs.push(qq); }

  liveAddTab("fyrirtaeki", "Fyrirtæki", COMPANY_COLS);
  const pace = livePaceLines(lines.map(L => L.kg));
  let running = 0;
  for (let li = 0; li < lines.length; li++) {
    const L = lines[li];
    await liveCompanyLine(token, L, pace[li], askMalmarQuestion, "fyrirtaeki", lineResultMalmar);
    // Per-column kg and car count for this line (used in the Bakkar step)
    L.col = {};
    L.cars = 0;
    for (const i of L.kept) {
      const k = live.colOf[i];
      L.col[k] = (L.col[k] || 0) + state.rows[i].thyngd;
      if (k === "E") L.cars += (state.rows[i].fjoldi || 1);
    }
    running += L.netKg;
    liveStatus(`Fyrirtæki <b>${li + 1}</b> af ${lines.length}`);
  }
  await liveCompanyTotal(token, "fyrirtaeki", lines, running);
  return lines;
}

function lineResultMalmar(L) {
  const notes = [L.why.note];
  let noteCls = L.bucket === "Ýmsir" ? "xl-muted" : "";
  for (const x of L.qs) {
    const out = state.excludedIndices.has(x.idx);
    notes.push(`Stór færsla ${fmt(x.row.thyngd)} kg ${out ? "sleppt" : "tekin með"} (þitt val)`);
    noteCls = out ? "xl-bad" : "xl-neutral";
  }
  if (!L.kept.length) return { bucket: null, rule: "Allar færslur sleppt (þitt val)", note: notes.join(" · "), noteCls: "xl-bad", rowCls: "xl-out" };
  return { bucket: L.bucket, rule: L.why.rule, note: notes.join(" · "), noteCls };
}

// Step 4 (málmar) — the final sheet, same rows and columns as the xlsx
async function livePhaseBucketsMalmar(token, buckets, lines) {
  liveAddTab("bakkar", "Bakkar", [
    { label: "Bakki", w: "auto" }, { label: "Ferðir", w: "46px", align: "r" }, { label: "Bílar", w: "42px", align: "r" },
    { label: "Bíll", w: "62px", align: "r" }, { label: "Rafg.", w: "52px", align: "r" }, { label: "Hvarfak.", w: "60px", align: "r" },
    { label: "Spennar", w: "56px", align: "r" }, { label: "Góðm.", w: "56px", align: "r" }, { label: "Stór h.", w: "50px", align: "r" },
    { label: "Annað", w: "66px", align: "r" }, { label: "Samtals", w: "74px", align: "r" },
  ], { minWidth: 760, compact: true });
  const parts = {};
  for (const L of lines) if (L.bucket) (parts[L.bucket] = parts[L.bucket] || []).push(L);
  const names = MALMAR_BUCKETS.filter(b => b !== "Bílar og varahlutir");
  const totalOf = b => b ? MALMAR_COLS.reduce((s, k) => s + (b[k] || 0), 0) : 0;
  const pace = livePace(names.map(n => totalOf(buckets[n])), LIVE_BUDGET.buckets * 1.5, 120, 2600);
  let pi = 0, running = 0;
  const bucketTotals = [];
  for (const bname of MALMAR_BUCKETS) {
    if (bname === "Bílar og varahlutir") {
      liveRow("bakkar", [{ text: bname, colspan: 11 }], { cls: "xl-group" });
      continue;
    }
    const b = buckets[bname] || { trips: 0, carCount: 0 };
    const ms = pace[pi++];
    const total = totalOf(b);
    const tr = liveRow("bakkar", [{ html: bucketHTML(bname) }, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}], { cls: "xl-new" + (total ? "" : " xl-zero") });
    const c = cellsOf(tr);
    liveSelect(c[0], { render: false });
    const ls = (parts[bname] || []).slice().sort((x, y) => y.netKg - x.netKg);
    if (ls.length) {
      liveLink(c[0], bucketHTML(bname), "fyrirtaeki", ls.map(L => L.tr));
      setCalc(c[0], { title: bname, sub: "Smelltu á nafnið til að sjá fyrirtækin", terms: ls.map(L => ({ v: L.netKg, cap: L.efnis })), total, more: W.co });
    }
    bucketTotals.push({ v: total, cap: bname });

    // Values: only non-zero cells get the cursor; zeros fill in silently
    const nRows = ls.reduce((s, L) => s + L.kept.length, 0);
    const cells = [
      { td: c[1], v: b.trips || 0, spec: { title: bname, sub: "Ferðir", rule: `${nw(nRows, W.row)} · færslur frá sama aðila innan 30 mín teljast ein ferð`, result: `<b>${nw(b.trips || 0, W.trip)}</b>` } },
      { td: c[2], v: b.carCount || 0, spec: { title: `${bname} · bílar`, sub: "Dálkurinn Fjöldi í Yfirliti", terms: ls.filter(L => L.cars).map(L => ({ v: L.cars, cap: L.efnis })), total: b.carCount || 0, unit: W.car, more: W.co } },
      ...MALMAR_COLS.map((k, j) => ({
        td: c[3 + j], v: b[k] || 0,
        spec: { title: `${bname} · ${XL_COL_LABELS[k]}`, sub: "Fyrirtækin í þessum bakka", terms: ls.filter(L => L.col && L.col[k]).map(L => ({ v: L.col[k], cap: L.efnis })).sort(byBig), total: b[k] || 0, more: W.co },
      })),
    ];
    const live_ = cells.filter(x => x.v);
    const cellMs = total ? ms * 0.75 / (live_.length + 1) : 0;
    for (const x of cells) {
      if (x.v && cellMs) {
        if (x.spec.rule) { x.td.textContent = fmt(x.v); liveRule(x.td, x.spec); await liveSleep(token, cellMs); }
        else await liveSum(token, x.td, x.spec, cellMs);
      } else {
        x.td.textContent = fmt(x.v);
        setCalc(x.td, x.spec);
      }
    }
    const sumSpec = { title: bname, sub: "Dálkarnir lagðir saman", terms: MALMAR_COLS.filter(k => b[k]).map(k => ({ v: b[k], cap: XL_COL_LABELS[k] })).sort(byBig), total, more: W.col };
    if (total) await liveSum(token, c[10], sumSpec, Math.max(cellMs * 1.3, 200));
    else { c[10].textContent = "0"; setCalc(c[10], sumSpec); }
    running += total;
    liveStatus(`Bakki <b>${pi}</b> af ${names.length}`);
    await liveSleep(token, total ? ms * 0.1 : 60);
  }
  const tot = liveRow("bakkar", [{ text: "Samtals:" }, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}], { cls: "xl-total" });
  const c = cellsOf(tot);
  const all = names.map(n => ({ n, b: buckets[n] || {} }));
  const colSpec = (label, get, unit) => {
    const terms = all.map(({ n, b }) => ({ v: get(b), cap: n })).filter(t => t.v).sort(byBig);
    return { title: `Samtals · ${label}`, sub: "Allir bakkar", terms, total: terms.reduce((s, t) => s + t.v, 0), unit, more: W.bk };
  };
  const specs = [colSpec("ferðir", b => b.trips || 0, W.trip), colSpec("bílar", b => b.carCount || 0, W.car), ...MALMAR_COLS.map(k => colSpec(XL_COL_LABELS[k], b => b[k] || 0))];
  specs.forEach((s, k) => { c[k + 1].textContent = fmt(s.total); setCalc(c[k + 1], s); });
  await liveSum(token, c[10], { title: "Samtals í lokaskjali", sub: "Allir bakkar lagðir saman", terms: bucketTotals.filter(t => t.v).sort(byBig), total: running, more: W.bk }, 1200);
  await liveSleep(token, 500);
}

async function livePhaseCheckMalmar(token, fileTotal, buckets, lines) {
  const rows = state.rows;
  const overrides = state.malmarEfnisOverrides || {};
  const filtered = [], skippedL = [], skippedBig = [];
  rows.forEach((r, i) => {
    const key = normKey(r.lysing);
    if (!key || MALMAR_EFNIS_EXCLUDE.has(key)) filtered.push(i);
    else if (overrides[r.lysing] === "skip") skippedL.push(i);
    else if (state.excludedIndices.has(i)) skippedBig.push(i);
  });
  const totalOf = b => b ? MALMAR_COLS.reduce((t, k) => t + (b[k] || 0), 0) : 0;
  const final = MALMAR_BUCKETS.reduce((s, n) => s + totalOf(buckets[n]), 0);
  // Group removed rows by efnislýsing so the bar stays short
  const byLys = idx => {
    const m = new Map();
    idx.forEach(i => m.set(rows[i].lysing || "(autt)", (m.get(rows[i].lysing || "(autt)") || 0) + rows[i].thyngd));
    return [...m.entries()].map(([cap, v]) => ({ v: -v, cap })).sort((a, b) => a.v - b.v);
  };
  const removalStep = (label, idx, sub, cap) => ({
    label, n: -idx.length, kg: -sumKg(idx, rows) || 0, cap,
    spec: { title: label, sub: idx.length ? sub : "Ekkert", terms: byLys(idx), total: -sumKg(idx, rows) || 0, more: W.lys },
  });
  const steps = [
    { label: "Yfirlit — allar færslur", n: rows.length, kg: fileTotal, cap: "Yfirlit",
      spec: { title: "Upphafstala", sub: "Samtals í Yfirliti", text: `${nw(rows.length, W.row)} í skránni`, total: fileTotal } },
    removalStep("Ekki málmar — síað út", filtered, "Dekk, timbur, útflutningur, „út“-færslur …", "síað út"),
  ];
  if (skippedL.length) steps.push(removalStep("Óþekkt efnislýsing sleppt (þitt val)", skippedL, "Þú valdir að sleppa", "sleppt"));
  if (skippedBig.length) steps.push(removalStep("Stórar færslur sleppt (þitt val)", skippedBig, "Þú valdir að sleppa", "sleppt"));
  const keptN = rows.length - filtered.length - skippedL.length - skippedBig.length;
  steps.push({ label: "Í lokaskjali (Samtals)", n: keptN, kg: final, cap: "lokaskjal", cls: "xl-total",
    spec: { title: "Í lokaskjali", sub: "Samtals úr flipanum Bakkar", terms: MALMAR_BUCKETS.map(n => ({ v: totalOf(buckets[n]), cap: n })).filter(t => t.v).sort(byBig), total: final, more: W.bk } });
  const ymsir = lines.filter(L => L.bucket === "Ýmsir");
  return livePhaseCheck(token, fileTotal, steps, [
    { label: "Þar af í Ýmsir", text: nw(new Set(ymsir.map(L => L.efnis)).size, W.co), kg: totalOf(buckets["Ýmsir"]), rows: ymsir.map(L => L.tr) },
  ]);
}
