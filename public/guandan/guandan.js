// 掼蛋 UI 原型（mock 数据驱动，不含引擎规则；引擎见 src/engine/guandan/，甜甜负责）
// 牌面编码与接口契约一致：花色 S/H/C/D + 点数 2-10/J/Q/K/A，小王 SJ、大王 BJ。
// 动作形状对齐 EngineAction：{type:"play"|"pass"|"tribute"|"return", cards?:string[], choice?:string}
"use strict";
const $ = (s) => document.querySelector(s);
function syncAppHeight() {
  const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  document.documentElement.style.setProperty("--app-h", h + "px");
}
syncAppHeight();
addEventListener("resize", () => { syncAppHeight(); renderHand(); });
if (window.visualViewport) visualViewport.addEventListener("resize", syncAppHeight);

const LEVEL = "7"; // 本局级数（mock）
const SUITS = { S: "♠", H: "♥", C: "♣", D: "♦" };
const SEATS = [
  { name: "东方不败", avatar: "/avatars/shorekeeper.webp", ally: true },
  { name: "南宫问天", avatar: "/avatars/camellya.webp", ally: false },
  { name: "西门吹雪", avatar: "/avatars/yinlin.webp", ally: true },
  { name: "北冥有鱼", avatar: "/avatars/tifa.webp", ally: false },
];
// mock 手牌 27 张：含两张逢人配 ♥7、其他级牌 7、大小王、炸弹素材
let hand = ["BJ","SJ","S2","H2","HA","SA","SK","HK","SQ","HQ","CJ","DJ","S10","H10","C10","S9","H9","C9","S8","H8","H7","H7","S7","C7","S5","H5","S3"]
  .map((code, i) => ({ id: i, code }));
let selected = new Set();
let sortMode = "rank"; // rank | suit
let state = "play"; // play | tribute | return | settle

const RANK_ORDER = ["2","3","4","5","6","7","8","9","10","J","Q","K","A"]; // 掼蛋自然序 2 最小
function rankOf(code) { return code === "BJ" || code === "SJ" ? code : code.slice(1); }
function strength(code) {
  if (code === "BJ") return 100;
  if (code === "SJ") return 99;
  const r = rankOf(code);
  if (r === LEVEL) return 98;
  return RANK_ORDER.indexOf(r);
}
function sortedHand() {
  const arr = [...hand];
  if (sortMode === "rank") arr.sort((a, b) => strength(b.code) - strength(a.code) || a.code.localeCompare(b.code));
  else arr.sort((a, b) => (strength(b.code) > 98) - (strength(a.code) > 98) || a.code[0].localeCompare(b.code[0]) || strength(b.code) - strength(a.code));
  return arr;
}
function isWild(code) { return code === "H" + LEVEL; }
function isLevel(code) { return rankOf(code) === LEVEL; }

function cardEl(code, cls) {
  const d = document.createElement("div");
  let c = "pcard " + (cls || "");
  if (code === "back") { d.className = c + " back"; return d; }
  if (code === "BJ" || code === "SJ") {
    d.className = c + " joker " + (code === "BJ" ? "big" : "small");
    d.innerHTML = `<div class="corner"><div class="rank">王</div><div class="suit">${code === "BJ" ? "★" : "☆"}</div></div><div class="center">${code === "BJ" ? "大王" : "小王"}</div>`;
    return d;
  }
  const suit = code[0], rank = rankOf(code);
  if (suit === "H") c += " red";
  if (suit === "D") c += " dia";
  if (isWild(code)) c += " wild";
  else if (isLevel(code)) c += " level";
  d.className = c;
  const badge = isWild(code) ? `<span class="wildbadge">配</span>`
    : isLevel(code) ? `<span class="lvbadge">级</span>` : "";
  const center = "JQK".includes(rank)
    ? `<div class="center"><div class="facebadge">${rank}</div></div>`
    : `<div class="center">${SUITS[suit]}</div>`;
  d.innerHTML = `<div class="corner"><div class="rank${rank === "10" ? " ten" : ""}">${rank}</div><div class="suit">${SUITS[suit]}</div></div>${badge}${center}`;
  d.title = code + (isWild(code) ? "（逢人配）" : isLevel(code) ? "（级牌）" : "");
  return d;
}

function seatHtml(i, count, sub, turn) {
  const s = SEATS[i];
  const backs = count > 0
    ? `<div class="backstack">${[0,1,2].map((k) =>
        `<div class="pcard back" style="left:${k*3}px;top:${k*2}px"></div>`).join("")}
       <span class="cnt${count <= 5 ? " low" : ""}">${count}</span></div>` : "";
  return `<img src="${s.avatar}" alt=""><div><div class="sname"><span class="teamdot ${s.ally ? "ally" : "foe"}"></span>${s.name}</div>
    <div class="ssub">${sub}</div></div>${backs}`;
}
function renderSeats() {
  $("#seat2").innerHTML = seatHtml(2, 19, "对家 · 余19张", false);
  $("#seat1").innerHTML = seatHtml(1, 22, "下家 · 余22张", true);
  $("#seat3").innerHTML = seatHtml(3, 5, "上家 · 报牌！", false);
  $("#seat1").classList.add("turn");
}
function playSlot(el, codes, tag) {
  el.innerHTML = "";
  if (!codes) { el.innerHTML = `<span class="passstamp">不出</span>`; return; }
  codes.forEach((c) => el.appendChild(cardEl(c, "mini")));
  if (tag) { const t = document.createElement("span"); t.className = "typetag"; t.textContent = tag; el.appendChild(t); }
}
function renderPlays() {
  playSlot($("#play2"), ["S9","H9","C9","S4","H4"], "三带二");
  playSlot($("#play1"), null);
  playSlot($("#play3"), ["D6","D7","D8","D9","D10"], "同花顺");
  playSlot($("#play0"), []);
}

function candidateOk(card) {
  if (state === "tribute") return !isWild(card.code); // 进贡：除红桃级牌外最大牌（mock 不强制最大）
  if (state === "return") { // 还贡 ≤10（官方试行）；大小王/级牌/JQKA 不可，2 可还
    const r = rankOf(card.code);
    return card.code !== "BJ" && card.code !== "SJ" && !isLevel(card.code) && RANK_ORDER.indexOf(r) <= RANK_ORDER.indexOf("10");
  }
  return true;
}
function renderHand() {
  const wrap = $("#hand");
  wrap.innerHTML = "";
  const cards = sortedHand();
  const mobile = matchMedia("(max-width: 1139px)").matches;
  const rows = mobile && cards.length > 14
    ? [cards.slice(0, Math.ceil(cards.length / 2)), cards.slice(Math.ceil(cards.length / 2))]
    : [cards];
  rows.forEach((row) => {
    const r = document.createElement("div");
    r.className = "handrow";
    row.forEach((card) => {
      const el = cardEl(card.code);
      el.dataset.id = card.id;
      if (selected.has(card.id)) el.classList.add("sel");
      if (!candidateOk(card)) el.classList.add("dim");
      r.appendChild(el);
    });
    wrap.appendChild(r);
  });
  $("#myCount").textContent = hand.length;
  updateActions();
}
function mockTypeLabel(codes) {
  const n = codes.length;
  if (!n) return "请选牌";
  const ranks = codes.map(rankOf);
  const same = ranks.every((r) => r === ranks[0]);
  if (n === 1) return "单张";
  if (n === 2 && same) return "对子";
  if (n === 3 && same) return "三同张";
  if (n === 4 && codes.every((c) => c === "BJ" || c === "SJ")) return "四大天王";
  if (n >= 4 && same) return n + "张炸弹";
  if (n === 5) return "顺子 / 三带二（原型提示）";
  if (n === 6) return "三连对 / 三同连张（原型提示）";
  return "已选 " + n + " 张（原型提示，牌型以引擎为准）";
}
function updateActions() {
  const sel = hand.filter((c) => selected.has(c.id));
  const pill = $("#hintPill");
  const btn = $("#playBtn");
  if (state === "tribute" || state === "return") {
    pill.textContent = sel.length === 1 ? "已选 " + sel[0].code : (state === "tribute" ? "选一张进贡" : "选一张 ≤10 还贡");
    pill.classList.toggle("ok", sel.length === 1);
    btn.textContent = state === "tribute" ? "确认进贡" : "确认还贡";
    btn.disabled = sel.length !== 1;
    $("#passBtn").classList.add("hidden");
  } else {
    pill.textContent = mockTypeLabel(sel.map((c) => c.code));
    pill.classList.toggle("ok", sel.length > 0);
    btn.textContent = "出牌";
    btn.disabled = sel.length === 0;
    $("#passBtn").classList.remove("hidden");
  }
  renderTributeSlot(sel);
}
function renderTributeSlot(sel) {
  const slot = $("#tributeSlot");
  if (!slot) return;
  slot.innerHTML = "";
  if (sel && sel.length === 1) slot.appendChild(cardEl(sel[0].code, "mini"));
  else slot.innerHTML = `<div class="emptyslot">?</div>`;
}
function setState(next) {
  state = next;
  selected.clear();
  document.querySelectorAll("#mockbar button").forEach((b) => b.classList.toggle("on", b.dataset.state === next));
  const tc = $("#tributeCard");
  if (next === "tribute" || next === "return") {
    tc.classList.remove("hidden");
    tc.innerHTML = next === "tribute"
      ? `<h3>进贡阶段（单下）</h3><div class="flow">东方不败（我） ──▶ 南宫问天</div>
         <div class="rule">选除红桃级牌（逢人配）外的最大单牌进贡</div>
         <div class="slot" id="tributeSlot"></div>`
      : `<h3>还贡阶段</h3><div class="flow">东方不败（我） ──▶ 北冥有鱼</div>
         <div class="rule">选一张 ≤10 的单牌还贡（官方试行规则）</div>
         <div class="slot" id="tributeSlot"></div>`;
  } else tc.classList.add("hidden");
  $("#settleOverlay").classList.toggle("hidden", next !== "settle");
  if (next === "settle") renderRanks();
  renderHand();
}
function renderRanks() {
  const rows = [
    ["头游", 0, "我方"], ["二游", 3, "对方 · 余4张"], ["三游", 2, "我方 · 余9张"], ["末游", 1, "对方 · 余13张"],
  ];
  $("#ranks").innerHTML = rows.map(([rank, i, sub]) =>
    `<div class="rankrow"><span class="rankbadge">${rank}</span><img src="${SEATS[i].avatar}" alt="">
     <span class="rname"><span class="teamdot ${SEATS[i].ally ? "ally" : "foe"}"></span>${SEATS[i].name}</span>
     <span class="rsub">${sub}</span></div>`).join("");
}

// 选牌：点按 + 横向滑动多选（pointermove 命中，避开触控隐式捕获；只切 .sel 不重建 DOM）
let sweeping = null;
function cardAt(e) {
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const card = el && el.closest ? el.closest(".hand .pcard") : null;
  return card && !card.classList.contains("dim") ? card : null;
}
$("#hand").addEventListener("pointerdown", (e) => {
  const el = cardAt(e);
  if (!el) return;
  const id = Number(el.dataset.id);
  sweeping = selected.has(id) ? "off" : "on";
  applySelect(id, sweeping);
  e.preventDefault();
});
$("#hand").addEventListener("pointermove", (e) => {
  if (!sweeping || !(e.buttons & 1)) return;
  if (state === "tribute" || state === "return") return; // 单选阶段不滑选
  const el = cardAt(e);
  if (el) applySelect(Number(el.dataset.id), sweeping);
});
const endSweep = () => { sweeping = null; };
addEventListener("pointerup", endSweep);
addEventListener("pointercancel", endSweep);
addEventListener("blur", endSweep);
function applySelect(id, mode) {
  if (state === "tribute" || state === "return") {
    selected.clear();
    document.querySelectorAll(".hand .pcard.sel").forEach((el) => el.classList.remove("sel"));
  }
  if (mode === "on") selected.add(id); else selected.delete(id);
  const el = document.querySelector(`.hand .pcard[data-id="${id}"]`);
  if (el) el.classList.toggle("sel", selected.has(id));
  updateActions();
}

$("#sortBtn").addEventListener("click", () => {
  sortMode = sortMode === "rank" ? "suit" : "rank";
  $("#sortBtn").textContent = "理牌：" + (sortMode === "rank" ? "按点数" : "按花色");
  renderHand();
});
$("#passBtn").addEventListener("click", () => { console.log("[guandan-proto] action", { type: "pass" }); playSlot($("#play0"), null); selected.clear(); renderHand(); });
$("#playBtn").addEventListener("click", () => {
  const sel = hand.filter((c) => selected.has(c.id));
  if (!sel.length) return;
  const action = { type: state === "play" ? "play" : state, cards: sel.map((c) => c.code) };
  const wilds = sel.filter((c) => isWild(c.code)).length;
  if (wilds) action.choice = Array(wilds).fill(LEVEL).join(","); // 逢人配配点占位，联调时由玩家选
  console.log("[guandan-proto] action", action);
  if (state === "play") playSlot($("#play0"), action.cards, mockTypeLabel(action.cards));
  hand = hand.filter((c) => !selected.has(c.id));
  selected.clear();
  if (state !== "play") setState("play"); else renderHand();
});
document.querySelectorAll("#mockbar button").forEach((b) =>
  b.addEventListener("click", () => setState(b.dataset.state)));
$("#viewBtn").addEventListener("click", () => setState("play"));
$("#nextBtn").addEventListener("click", () => setState("tribute"));

renderSeats();
renderPlays();
setState("play");
