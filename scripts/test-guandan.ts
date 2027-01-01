// 掼蛋引擎测试：发牌 / 牌型判定+逢人配 / 大小比较 / 跟牌非法 / 进贡还贡抗贡 /
// 升级与过 A / 接风 / save-load / 超时 / 随机模拟整场不变量
import {
  guandanFactory,
  classify,
  canBeat,
  suggestPlay,
  sortHand,
  tributeCandidates,
  returnCandidates,
} from "../src/engine/guandan/engine.ts";
import { GAMES } from "../src/engine/registry.ts";

declare const process: any;

let passed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    passed++;
    console.log(`✓ ${name}`);
  } else {
    console.error(`✗ ${name} ${detail}`);
    process.exit(1);
  }
}
const names = ["甲", "乙", "丙", "丁"];
const mk = (dealer = 0) =>
  guandanFactory.create({ names: [...names], points: [0, 0, 0, 0], round: 0, dealer });

// 0) 注册表
check(
  "registry 注册 guandan（4 人）",
  GAMES.guandan === guandanFactory && guandanFactory.minPlayers === 4 && guandanFactory.maxPlayers === 4
);

// 1) 发牌 27×4=108 不重不漏（每种编码恰 2 张），首副打 2、dealer 领出、掩牌
{
  const e = mk(2);
  const st: any = (e as any).st;
  const all = st.hands.flat();
  const counts: Record<string, number> = {};
  for (const c of all) counts[c] = (counts[c] ?? 0) + 1;
  check(
    "发牌 27×4=108、每种编码恰 2 张",
    st.hands.every((h: string[]) => h.length === 27) &&
      all.length === 108 &&
      Object.keys(counts).length === 54 &&
      Object.values(counts).every((n) => n === 2),
    JSON.stringify(st.hands.map((h: string[]) => h.length))
  );
  const v: any = e.view(0);
  const spec: any = e.view(null);
  check(
    "首副打 2、dealer 领出、他人掩牌（无 revealedHand）、观战无手牌",
    st.level === "2" && st.turn === 2 && v.hand.length === 27 &&
      v.players.every((p: any) => p.revealedHand === undefined && p.handCount === 27) &&
      spec.hand === undefined && v.levels.join() === "2,2"
  );
  check("sortHand 大王在前", sortHand(["S3", "RJ", "BJ", "SA"], "2")[0] === "RJ");
}

// 2) 牌型判定各型 + 逢人配
{
  const L = "5"; // 打 5，逢人配 H5
  const t = (cards: string[], choice?: string) => classify(cards, L, choice)?.type ?? null;
  check("单张/对子/三同张", t(["RJ"]) === "single" && t(["BJ", "BJ"]) === "pair" && t(["S7", "H7", "C7"]) === "triple");
  check("三带二（含王对）", t(["S7", "H7", "C7", "S9", "H9"]) === "triplePair" && t(["S7", "H7", "C7", "RJ", "RJ"]) === "triplePair");
  check(
    "顺子 A作1 / 10JQKA 最大 / JQKA2 非法 / 23456 合法",
    classify(["SA", "H2", "S3", "C4", "D5"], "7")?.type === "straight" &&
      classify(["SA", "H2", "S3", "C4", "D5"], "7")?.mainStrength === 5 &&
      classify(["S10", "HJ", "SQ", "SK", "SA"], L)?.mainStrength === 14 &&
      t(["HJ", "SQ", "SK", "SA", "S2"]) === null &&
      classify(["S2", "H3", "S4", "C5", "D6"], "7")?.mainStrength === 6
  );
  check(
    "连对 AA2233 / QQKKAA，钢板 AAA222 / KKKAAA",
    classify(["SA", "HA", "S2", "H2", "S3", "H3"], L)?.type === "pairStraight" &&
      classify(["SQ", "HQ", "SK", "HK", "SA", "HA"], L)?.mainStrength === 14 &&
      classify(["SA", "HA", "CA", "S2", "H2", "C2"], L)?.type === "plate" &&
      classify(["SK", "HK", "CK", "SA", "HA", "CA"], L)?.mainStrength === 14
  );
  check(
    "炸弹 4~10 张 / 同花顺 / 四大天王",
    t(["S7", "H7", "C7", "D7"]) === "bomb" &&
      classify(["S7", "H7", "C7", "D7", "S7", "H7", "C7", "D7", "H5", "H5"], L, "7,7")?.size === 10 &&
      t(["S3", "S4", "S5", "S6", "S7"]) === "straightFlush" &&
      t(["RJ", "RJ", "BJ", "BJ"]) === "jokerBomb"
  );
  check(
    "逢人配：配对子/配梅花同花顺/配三带二/单张=级牌",
    classify(["S9", "H5"], L, "9")?.type === "pair" &&
      classify(["C4", "C6", "C7", "C8", "H5"], L, "5")?.type === "straightFlush" &&
      classify(["S9", "H9", "S3", "H3", "H5"], L, "9")?.mainRank === "9" &&
      classify(["H5"], L)?.mainStrength === 15 &&
      classify(["H5", "H5"], L)?.type === "pair"
  );
  check(
    "逢人配推断取最强解释（3399+配打7→三张9）且回填 choice",
    (() => {
      const c = classify(["S9", "H9", "S3", "H3", "H7"], "7");
      return c?.type === "triplePair" && c.mainRank === "9" && c.choice === "9";
    })()
  );
  check(
    "非法：逢人配配王 / 三王 / 同编码3张 / choice张数不符 / 混王对",
    t(["BJ", "H5"], "BJ") === null &&
      t(["RJ", "RJ", "BJ"]) === null &&
      t(["S7", "S7", "S7"]) === null &&
      classify(["S9", "H5"], L, "9,9") === null &&
      t(["RJ", "BJ"]) === null &&
      t(["S3", "H4"]) === null
  );
  check(
    "级牌在顺/连对中按自然点（打7：56789 main9，连对667788 main8）",
    classify(["S5", "H6", "S7", "C8", "D9"], "7")?.mainStrength === 9 &&
      classify(["S6", "H6", "S7", "C7", "S8", "H8"], "7")?.mainStrength === 8
  );
}

// 3) 大小比较
{
  const L = "5";
  const c = (cards: string[], choice?: string) => classify(cards, L, choice)!;
  const bomb = (rank: string, n: number) =>
    c(["S", "H", "C", "D", "S", "H", "C", "D"].slice(0, n).map((s) => s + rank));
  const sf = c(["S3", "S4", "S5", "S6", "S7"]);
  check(
    "炸弹层级 4<5<同花顺<6<7<10<四大天王",
    canBeat(bomb("3", 5), bomb("A", 4)) &&
      canBeat(sf, bomb("A", 5)) &&
      canBeat(bomb("3", 6), sf) &&
      canBeat(bomb("3", 7), bomb("A", 6)) &&
      canBeat(c(["RJ", "RJ", "BJ", "BJ"]), bomb("5", 8)) &&
      !canBeat(bomb("A", 4), bomb("3", 5))
  );
  check(
    "同张数炸弹级牌最大；单张 大王>小王>级牌>A",
    canBeat(bomb("5", 4), bomb("A", 4)) &&
      canBeat(c(["RJ"]), c(["BJ"])) &&
      canBeat(c(["BJ"]), c(["S5"])) &&
      canBeat(c(["S5"]), c(["SA"])) &&
      !canBeat(c(["SA"]), c(["S5"]))
  );
  check(
    "非炸弹同型同张数才可压；三带二比三张；顺类比最大张",
    canBeat(c(["S9", "H9"]), c(["S8", "H8"])) &&
      !canBeat(c(["S9", "H9", "C9"]), c(["S8", "H8"])) &&
      canBeat(c(["S9", "H9", "C9", "S3", "H3"]), c(["S8", "H8", "C8", "SA", "HA"])) &&
      canBeat(classify(["S3", "H4", "C5", "D6", "S7"], "9")!, classify(["S2", "H3", "C4", "D5", "S6"], "9")!) &&
      canBeat(
        classify(["S2", "H2", "S3", "H3", "S4", "H4"], L)!,
        classify(["SA", "HA", "S2", "H2", "S3", "H3"], L)!
      ) &&
      canBeat(bomb("3", 4), c(["S10", "HJ", "SQ", "SK", "SA"])) &&
      !canBeat(c(["SA"]), bomb("3", 4))
  );
}

// 4) suggestPlay
{
  const L = "5";
  const lastPair9 = classify(["S9", "H9"], L)!;
  const sug = suggestPlay(["S10", "H10", "SK", "HK", "S3", "H3", "C3", "D3"], lastPair9, L);
  check("跟牌建议最小可压（对10 而非对K/炸弹）", sug?.combo.type === "pair" && sug.combo.mainRank === "10");
  check(
    "压不住建议过（null）；领出最小单张；整手成型全出",
    suggestPlay(["S3", "H4"], classify(["RJ"], L)!, L) === null &&
      suggestPlay(["SK", "S3", "SA"], null, L)?.cards[0] === "S3" &&
      suggestPlay(["S7", "H7", "C7", "S9", "H9"], null, L)?.combo.type === "triplePair"
  );
  const sugWild = suggestPlay(["S10", "H5", "S3"], lastPair9, L);
  check("跟牌建议用逢人配组对并给 choice", sugWild?.combo.type === "pair" && sugWild.choice === "10");
}

// 工具：把引擎摆到指定局面（打 5）
function setup(hands: string[][], turn: number) {
  const e = mk(0);
  const st: any = (e as any).st;
  st.level = "5";
  st.levelsIdx = [3, 3];
  st.hands = hands.map((h) => [...h]);
  st.played = [[], [], [], []];
  st.turn = turn;
  st.phase = "playing";
  st.lastPlay = null;
  st.trick = [];
  st.passes = 0;
  st.finishOrder = [];
  st.ranks = [null, null, null, null];
  st.tribute = null;
  return { e, st };
}

// 5) 跟牌非法拒绝且不改状态；一圈都过领出者再领
{
  const { e, st } = setup(
    [["S9", "H9", "S3"], ["S8", "H8", "S4"], ["S10", "H10", "S6"], ["BJ", "S7", "S8"]],
    0
  );
  check("领出对9", e.action(0, { type: "play", cards: ["S9", "H9"] }).ok && st.turn === 1);
  const before = JSON.stringify(st.hands);
  const r1 = e.action(2, { type: "pass" }); // 没轮到
  const r2 = e.action(1, { type: "play", cards: ["S8", "H8"] }); // 压不过
  const r3 = e.action(1, { type: "play", cards: ["SA", "HA"] }); // 没这牌
  const r4 = e.action(1, { type: "play", cards: ["S8", "S8"] }); // 重复张数不足
  check(
    "非法跟牌全拒绝且状态不变",
    !r1.ok && !r2.ok && !r3.ok && !r4.ok && JSON.stringify(st.hands) === before && st.turn === 1,
    JSON.stringify([r1, r2, r3, r4])
  );
  e.action(1, { type: "pass" });
  e.action(2, { type: "pass" });
  const r5 = e.action(3, { type: "pass" });
  check("一圈都过后最后出牌者领出", r5.ok && st.turn === 0 && st.lastPlay === null);
  check("领出不能过", !e.action(0, { type: "pass" }).ok);
  const v: any = e.view(0);
  check("报牌标记（剩1张）+ hint 最小单张", v.players[0].reported === true && v.hint?.cards[0] === "S3");
}

// 6) 接风：头游最后一手无人压 → 对家领出；被压则压牌者领出
{
  const { e, st } = setup([["SK"], ["S3", "S4"], ["S6", "S7"], ["S8", "S9"]], 0);
  e.action(0, { type: "play", cards: ["SK"] });
  e.action(1, { type: "pass" });
  e.action(2, { type: "pass" });
  e.action(3, { type: "pass" });
  check(
    "接风：头游出完无人压，对家(2)领出",
    st.turn === 2 && st.lastPlay === null && st.ranks[0] === 1,
    `turn=${st.turn}`
  );
}
{
  const { e, st } = setup([["SK"], ["SA", "S4"], ["S6", "S7"], ["S8", "S9"]], 0);
  e.action(0, { type: "play", cards: ["SK"] });
  e.action(1, { type: "play", cards: ["SA"] }); // 压过头游最后一手
  e.action(2, { type: "pass" });
  e.action(3, { type: "pass" });
  check("头游末手被压：压牌者(1)领出，不接风", st.turn === 1 && st.lastPlay === null);
}

// 辅助：摆到本副将结束并打完，返回结算后引擎
function finishDeal(opts: {
  ranksOrder: number[]; // 出完顺序（前三名座位）
  levelsIdx?: [number, number];
  dealerTeam?: number;
  level?: string;
}) {
  // ranksOrder[0..2] 依次出完，剩下的是末游；双下时只给前两名同队
  const hands = [[], [], [], []] as string[][];
  const cards = ["S3", "S4", "S6", "S7"];
  opts.ranksOrder.forEach((s, i) => (hands[s] = [cards[i]]));
  const rest = [0, 1, 2, 3].filter((s) => !opts.ranksOrder.includes(s));
  rest.forEach((s, i) => (hands[s] = [cards[3], "S8", "S9"].slice(0, 2 + i)));
  const { e, st } = setup(hands, opts.ranksOrder[0]);
  if (opts.levelsIdx) st.levelsIdx = [...opts.levelsIdx];
  if (opts.dealerTeam !== undefined) st.dealerTeam = opts.dealerTeam;
  if (opts.level) st.level = opts.level;
  // 依次领出单张：每人出完后其余都过（或双下提前结束）
  for (const s of opts.ranksOrder) {
    if (st.phase !== "playing") break;
    st.turn = s;
    st.lastPlay = null;
    st.trick = [];
    st.passes = 0;
    const r = e.action(s, { type: "play", cards: [st.hands[s][0]] });
    if (!r.ok) throw new Error(`finishDeal play fail seat=${s} ${JSON.stringify(r)}`);
    // 其余有牌者都过，直到领出权转移或结算
    for (let i = 0; i < 4 && st.phase === "playing" && st.lastPlay; i++) {
      e.action(st.turn, { type: "pass" });
    }
  }
  return { e, st };
}

// 7) 升级 +3/+2/+1
{
  const a = finishDeal({ ranksOrder: [0, 2], levelsIdx: [3, 3], dealerTeam: 0 }); // 双下
  check(
    "双下 +3（打5→打8）、并列末游 rank4/4",
    a.st.phase === "over" && a.st.lastResult.upgrade === 3 &&
      a.st.lastResult.ranks.join() === "1,4,2,4" && a.st.levelsIdx[0] === 6,
    JSON.stringify(a.st.lastResult)
  );
  const b = finishDeal({ ranksOrder: [0, 1, 2], levelsIdx: [3, 3], dealerTeam: 0 }); // 头+三
  check("头游+三游 +2", b.st.lastResult.upgrade === 2 && b.st.levelsIdx[0] === 5);
  const c = finishDeal({ ranksOrder: [0, 1, 3], levelsIdx: [3, 3], dealerTeam: 0 }); // 头+末
  check("头游+末游 +1", c.st.lastResult.upgrade === 1 && c.st.levelsIdx[0] === 4);
}

// 8) 过 A / 打 A 失败留 A
{
  const win = finishDeal({ ranksOrder: [0, 1, 2], levelsIdx: [12, 5], dealerTeam: 0, level: "A" });
  check(
    "打A头游+三游过A整场胜 finished()",
    win.st.phase === "matchOver" && win.e.finished() && win.st.matchWinner === 0
  );
  const fail = finishDeal({ ranksOrder: [0, 1, 3], levelsIdx: [12, 5], dealerTeam: 0, level: "A" });
  check(
    "打A头游+末游不过：留A、aFails+1、未整场结束",
    fail.st.phase === "over" && !fail.e.finished() &&
      fail.st.levelsIdx[0] === 12 && fail.st.aFails[0] === 1
  );
  const opp = finishDeal({ ranksOrder: [1, 0, 3], levelsIdx: [12, 5], dealerTeam: 0, level: "A" });
  check(
    "打A对方上游：对方升级、A方留A记失败",
    opp.st.levelsIdx[1] === 7 && opp.st.levelsIdx[0] === 12 && opp.st.aFails[0] === 1,
    JSON.stringify(opp.st.levelsIdx)
  );
  // 整场结束后 next 开新整场
  const r = win.e.action(1, { type: "next" });
  check(
    "matchOver 后 next 重置级数开新整场",
    r.ok && win.st.phase === "playing" && win.st.levelsIdx.join() === "0,0" && win.st.level === "2"
  );
}

// 9) 进贡/还贡（单贡，含头游+末游搭档进贡）+ 非法拒绝
{
  // 上副 0 头游、2 末游（搭档进贡），升 1 级打 6（levelsIdx 3->4）
  const fin9 = finishDeal({ ranksOrder: [0, 1, 3], levelsIdx: [3, 3], dealerTeam: 0 });
  const e = fin9.e;
  let st: any = fin9.st;
  // 找一个不抗贡的种子开下一副（load 会替换 st 对象，须取新引用）
  const saved = JSON.stringify(e.save());
  let opened = false;
  for (let seed = 1; seed < 200 && !opened; seed++) {
    e.load(JSON.parse(saved));
    st = (e as any).st;
    st.rngState = seed;
    e.action(0, { type: "next" });
    opened = st.phase === "tribute";
  }
  check("下一副进入进贡阶段（打6，末游2进贡给头游0）", opened && st.level === "6" &&
    st.tribute.pairs[0].from === 2 && st.tribute.pairs[0].to === 0);
  // 摆定手牌：进贡者2 最大 BJ、含逢人配 H6 与小牌；收贡者0 含 K 与 3
  const filler = (n: number, c: string) => Array.from({ length: n }, () => c);
  st.hands[2] = ["RJ", "H6", "S4", ...filler(24, "S3")];
  st.hands[0] = ["SK", "S3", ...filler(25, "S4")];
  st.hands[1] = filler(27, "S7");
  st.hands[3] = filler(27, "S8");
  check(
    "进贡候选=最大牌 RJ；还贡候选不含级牌/逢人配/>10",
    tributeCandidates(st.hands[2], "6").join() === "RJ" &&
      returnCandidates(["SK", "S6", "H6", "S10", "S2", "RJ"], "6").sort().join() === "S10,S2"
  );
  const bad1 = e.action(2, { type: "tribute", cards: ["S4"] });
  const bad2 = e.action(2, { type: "tribute", cards: ["H6"] });
  const bad3 = e.action(1, { type: "tribute", cards: ["S7"] });
  check("进贡非最大/逢人配/无关座位全拒绝", !bad1.ok && !bad2.ok && !bad3.ok && st.phase === "tribute");
  const okT = e.action(2, { type: "tribute", cards: ["RJ"] });
  check(
    "进贡 RJ 后转还贡，收贡者 28 张、进贡者 26 张",
    okT.ok && st.phase === "return" && st.hands[0].length === 28 && st.hands[2].length === 26
  );
  const vOther: any = e.view(1);
  const vFrom: any = e.view(2);
  check(
    "贡牌公开；还贡前无 returned",
    vOther.tribute.pairs[0].card === "RJ" && vFrom.tribute.pairs[0].returned === null
  );
  const badR = e.action(0, { type: "return", cards: ["SK"] });
  check("还贡 >10 拒绝", !badR.ok && st.phase === "return");
  const okR = e.action(0, { type: "return", cards: ["S3"] });
  const vAfterOther: any = e.view(1);
  const vAfterFrom: any = e.view(2);
  check(
    "还贡 ≤10 后开打、进贡者领出、各 27 张、还贡牌对第三方掩牌",
    okR.ok && st.phase === "playing" && st.turn === 2 &&
      st.hands.every((h: string[]) => h.length === 27) &&
      vAfterOther.tribute.pairs[0].returned === null &&
      vAfterFrom.tribute.pairs[0].returned === "S3"
  );
}

// 10) 双贡分配（大给上游/小给二游；同点上游下家给上游）+ 抗贡
function openNextWithSeed(e: any, wantPhase: string): any {
  const saved = JSON.stringify(e.save());
  for (let seed = 1; seed < 500; seed++) {
    e.load(JSON.parse(saved));
    const st: any = (e as any).st;
    st.rngState = seed;
    e.action(0, { type: "next" });
    if (st.phase === wantPhase) return st;
  }
  return null;
}
{
  const { e } = finishDeal({ ranksOrder: [0, 2], levelsIdx: [3, 3], dealerTeam: 0 }); // 双下
  const st: any = openNextWithSeed(e, "tribute");
  check("双下后下一副进贡阶段", !!st && st.tribute.kind === "double");
  const filler = (n: number, c: string) => Array.from({ length: n }, () => c);
  st.hands[1] = ["SA", ...filler(26, "S3")]; // 贡 A
  st.hands[3] = ["SK", ...filler(26, "S4")]; // 贡 K
  st.hands[0] = filler(27, "S6");
  st.hands[2] = filler(27, "S7");
  e.action(1, { type: "tribute", cards: ["SA"] });
  const vMid: any = e.view(3);
  check("双贡未齐时贡牌对他人掩牌", vMid.tribute.pairs.find((p: any) => p.from === 1).card === null);
  e.action(3, { type: "tribute", cards: ["SK"] });
  const pairs = st.tribute.pairs;
  check(
    "双贡大(A)给上游0、小(K)给二游2",
    st.phase === "return" &&
      pairs.find((p: any) => p.from === 1).to === 0 &&
      pairs.find((p: any) => p.from === 3).to === 2
  );
  e.action(0, { type: "return", cards: ["S6"] });
  e.action(2, { type: "return", cards: ["S7"] });
  check("双贡还后进贡给上游者(1)领出", st.phase === "playing" && st.turn === 1);
}
{
  const { e } = finishDeal({ ranksOrder: [0, 2], levelsIdx: [3, 3], dealerTeam: 0 });
  const st: any = openNextWithSeed(e, "tribute");
  check("双下后下一副进贡阶段（同点局）", !!st);
  const filler = (n: number, c: string) => Array.from({ length: n }, () => c);
  st.hands[1] = ["SA", ...filler(26, "S3")];
  st.hands[3] = ["HA", ...filler(26, "S4")];
  st.hands[0] = filler(27, "S6");
  st.hands[2] = filler(27, "S7");
  e.action(3, { type: "tribute", cards: ["HA"] });
  e.action(1, { type: "tribute", cards: ["SA"] });
  check(
    "双贡同点：上游下家(1)进上游0",
    st.tribute.pairs.find((p: any) => p.from === 1).to === 0 &&
      st.tribute.pairs.find((p: any) => p.from === 3).to === 2
  );
}
{
  // 抗贡：单贡下游握两张大王
  const { e } = finishDeal({ ranksOrder: [0, 1, 2], levelsIdx: [3, 3], dealerTeam: 0 });
  const st: any = openNextWithSeed(e, "playing");
  const ok = !!st;
  check(
    "抗贡免贡、上游领出、tribute.anti 标记",
    ok && st.tribute.anti === true && st.turn === 0 &&
      st.hands[3].filter((c: string) => c === "RJ").length === 2,
    `phase=${st.phase} anti=${st.tribute?.anti}`
  );
}

// 11) save/load 往返 + 继续打
{
  const e = mk(0);
  const st: any = (e as any).st;
  const v: any = e.view(st.turn);
  e.action(st.turn, { type: "play", cards: v.hint.cards, choice: v.hint.choice });
  const saved = JSON.parse(JSON.stringify(e.save()));
  const e2 = mk(1);
  e2.load(saved);
  const st2: any = (e2 as any).st;
  check(
    "save/load 往返（手牌/轮次/级数/种子一致）",
    JSON.stringify(st2.hands) === JSON.stringify(st.hands) &&
      st2.turn === st.turn && st2.level === st.level && st2.rngState === st.rngState
  );
  const v2: any = e2.view(st2.turn);
  const r = v2.hint
    ? e2.action(st2.turn, { type: "play", cards: v2.hint.cards, choice: v2.hint.choice })
    : e2.action(st2.turn, { type: "pass" });
  check("load 后可继续出牌", r.ok);
}

// 12) onTimeout：未到期不触发；跟牌自动过；领出自动最小单张；进贡自动
{
  const { e, st } = setup([["S9", "S3"], ["S10", "S4"], ["BJ", "S6"], ["SQ", "S7"]], 0);
  check("未到期 onTimeout=false", e.onTimeout() === false);
  st.turnDeadline = Date.now() - 1;
  check("领出超时自动出最小单张", e.onTimeout() === true && st.lastPlay?.cards[0] === "S3" && st.turn === 1);
  st.turnDeadline = Date.now() - 1;
  check("跟牌超时自动过", e.onTimeout() === true && st.turn === 2);
}
{
  const { e } = finishDeal({ ranksOrder: [0, 1, 2], levelsIdx: [3, 3], dealerTeam: 0 });
  const st: any = openNextWithSeed(e, "tribute");
  st.turnDeadline = Date.now() - 1;
  const changed = e.onTimeout();
  check("进贡超时自动进最大牌转还贡", changed && st.phase === "return");
  st.turnDeadline = Date.now() - 1;
  check("还贡超时自动还牌开打", e.onTimeout() === true && st.phase === "playing");
}

// 12b) Antigravity 审查回归：suggest 顺子不误烧同花顺 / 畸形入参 / 二游接风 /
// 双下分持大王抗贡 / 还贡兜底 / over 超时自动开下一副
{
  const last23456 = classify(["S2", "H3", "C4", "D5", "S6"], "9")!;
  const sug = suggestPlay(["S3", "H3", "S4", "S5", "S6", "S7"], last23456, "9");
  check(
    "suggest 跟顺子选普通顺子不误烧同花顺",
    sug?.combo.type === "straight" && sug.combo.bombTier === 0 && sug.cards.includes("H3"),
    JSON.stringify(sug)
  );
  check(
    "classify 畸形 choice 不抛异常；view 浮点座位回观战视图",
    classify(["S9", "H5"], "5", 123 as any) === null &&
      (mk(0).view(1.5) as any).hand === undefined
  );
  // fuzz 反例：逢人配在顺子首位时同花色判定不能把逢人配的红桃算进去
  const sugA = suggestPlay(
    ["H6", "C6", "C7", "C8", "C9", "S9"],
    classify(["S3", "C4", "D5", "H6", "S7"], "6")!,
    "6"
  );
  const sugB = suggestPlay(
    ["H6", "CJ", "CQ", "CK", "CA", "SJ"],
    classify(["S9", "C10", "DJ", "HQ", "SK"], "6")!,
    "6"
  );
  check(
    "suggest 逢人配顺子不误烧同花顺/不跳过小顺（fuzz 回归）",
    sugA?.combo.type === "straight" && sugA.combo.mainStrength === 9 &&
      sugB?.combo.type === "straight" && sugB.combo.bombTier === 0,
    JSON.stringify([sugA, sugB])
  );
  // view 返回对象改动不污染引擎状态
  const ev = mk(0);
  const stv: any = (ev as any).st;
  const hv: any = ev.view(stv.turn);
  ev.action(stv.turn, { type: "play", cards: hv.hint.cards, choice: hv.hint.choice });
  const vv: any = ev.view(1);
  vv.lastPlay.combo.mainStrength = -999;
  check("view 深拷贝隔离（改 view 不污染状态）", stv.lastPlay.combo.mainStrength !== -999);
}
{
  // 二游接风：0 已头游出完，1 打完最后一手无人压 → 搭档 3 领出
  const { e, st } = setup([[], ["SK"], ["S3", "S4"], ["S6", "S7"]], 1);
  st.finishOrder = [0];
  st.ranks = [1, null, null, null];
  e.action(1, { type: "play", cards: ["SK"] });
  e.action(2, { type: "pass" });
  e.action(3, { type: "pass" });
  check("二游末手无人压，搭档(3)借风领出", st.turn === 3 && st.ranks[1] === 2);
}
{
  // 双下分持两张大王抗贡：找种子使双下方各 1 张 RJ
  const { e } = finishDeal({ ranksOrder: [0, 2], levelsIdx: [3, 3], dealerTeam: 0 });
  const saved = JSON.stringify(e.save());
  let st: any = null;
  for (let seed = 1; seed < 2000 && !st; seed++) {
    e.load(JSON.parse(saved));
    const s: any = (e as any).st;
    s.rngState = seed;
    e.action(0, { type: "next" });
    if (
      s.phase === "playing" && s.tribute?.anti &&
      s.hands[1].filter((c: string) => c === "RJ").length === 1 &&
      s.hands[3].filter((c: string) => c === "RJ").length === 1
    ) st = s;
  }
  check("双下分持两张大王合计抗贡、上游领出", !!st && st.turn === 0);
}
{
  check(
    "还贡兜底：全>10含逢人配还除逢人配外最小；打2时2不可还",
    returnCandidates(["RJ", "BJ", "SK", "SA", "H6"], "6").join() === "SK" &&
      returnCandidates(["S2", "H2", "S3"], "2").join() === "S3"
  );
  const { e, st } = finishDeal({ ranksOrder: [0, 1, 2], levelsIdx: [3, 3], dealerTeam: 0 });
  st.turnDeadline = Date.now() - 1;
  check(
    "over 超时自动开下一副",
    e.onTimeout() === true && (st.phase === "tribute" || st.phase === "playing")
  );
}

// 13) 随机模拟整场：简单策略（hint 最小跟牌/压不住过），不变量全程成立
{
  const e = mk(0);
  const st: any = (e as any).st;
  let deals = 0;
  let steps = 0;
  let invariantOk = true;
  let detail = "";
  const checkInvariant = () => {
    const all = [...st.hands.flat(), ...st.played.flat()];
    const counts: Record<string, number> = {};
    for (const c of all) counts[c] = (counts[c] ?? 0) + 1;
    if (all.length !== 108 || Object.values(counts).some((n) => n > 2)) {
      invariantOk = false;
      detail = `total=${all.length} phase=${st.phase} deal=${st.deal}`;
    }
  };
  while (!e.finished() && deals < 200 && steps < 60000) {
    steps++;
    checkInvariant();
    if (!invariantOk) break;
    if (st.phase === "over") {
      deals++;
      const r = e.action(0, { type: "next" });
      if (!r.ok) { invariantOk = false; detail = `next fail ${JSON.stringify(r)}`; break; }
      continue;
    }
    if (st.phase === "tribute" || st.phase === "return") {
      const pending = st.tribute.pairs.filter((p: any) =>
        st.phase === "tribute" ? !p.tributeDone : !p.returnDone
      );
      for (const p of pending) {
        const seat = st.phase === "tribute" ? p.from : p.to;
        const v: any = e.view(seat);
        const card = v.eligibleCards[0];
        const r = e.action(seat, { type: st.phase, cards: [card] });
        if (!r.ok) { invariantOk = false; detail = `${st.phase} fail ${JSON.stringify(r)}`; break; }
      }
      continue;
    }
    // playing
    const seat = st.turn;
    if (seat < 0 || st.hands[seat].length === 0) {
      invariantOk = false;
      detail = `bad turn ${seat} phase=${st.phase}`;
      break;
    }
    const v: any = e.view(seat);
    // 对家正赢且自己不是最后一手时偶尔过，模拟配合（也加速整场）
    const partnerWinning = st.lastPlay && st.lastPlay.seat === (seat + 2) % 4;
    let r;
    if (v.hint && !(partnerWinning && st.hands[seat].length > 3)) {
      r = e.action(seat, { type: "play", cards: v.hint.cards, choice: v.hint.choice });
    } else {
      r = e.action(seat, { type: "pass" });
    }
    if (!r.ok) {
      invariantOk = false;
      detail = `play/pass fail seat=${seat} ${JSON.stringify(r)} hint=${JSON.stringify(v.hint)}`;
      break;
    }
  }
  checkInvariant();
  check(
    `随机模拟整场打完（${deals} 副、${steps} 步）不变量成立`,
    invariantOk && e.finished() && st.matchWinner !== null,
    detail || `deals=${deals} steps=${steps} levels=${st.levelsIdx}`
  );
  console.log(
    `  整场结果：胜方队 ${st.matchWinner}，共 ${st.history.length} 副，` +
      `级数 ${st.levelsIdx}，打A失败 ${st.aFails}`
  );
}

// 回归（2027-01-01 Chao 实机）：没有比上家大的牌时——可正常过牌、
// hint=null 且 canPass=true（前端据此禁用出牌/高亮不出）；有炸弹/同花顺/
// 四大天王时可压任意普通牌型；领出任意合法牌型可出。
{
  const { e, st } = setup(
    [
      ["SK", "HK", "S3"],
      ["S8", "H8", "S4", "H4"], // 无大过对K的牌（对8/对4）
      ["S6", "H6", "C6", "D6", "S7"], // 四张6炸弹
      ["S9", "S10", "SJ", "SQ", "SK", "S3"], // 黑桃同花顺
    ],
    0
  );
  check("回归：领出对K", e.action(0, { type: "play", cards: ["SK", "HK"] }).ok && st.turn === 1);
  const v1: any = e.view(1);
  check(
    "回归：无大牌时 hint=null、canPass=true",
    v1.myTurn === true && v1.hint === null && v1.canPass === true,
    JSON.stringify({ hint: v1.hint, canPass: v1.canPass })
  );
  check("回归：无大牌时出小对被拒", !e.action(1, { type: "play", cards: ["S8", "H8"] }).ok);
  check("回归：无大牌时可正常过牌", e.action(1, { type: "pass" }).ok && st.turn === 2);
  const v2: any = e.view(2);
  check(
    "回归：有炸弹时 hint 给炸弹",
    v2.hint?.combo?.bombTier > 0 && v2.canPass === true,
    JSON.stringify(v2.hint)
  );
  check(
    "回归：四张炸弹压对K",
    e.action(2, { type: "play", cards: ["S6", "H6", "C6", "D6"] }).ok && st.turn === 3
  );
  check(
    "回归：同花顺压四张炸弹",
    e.action(3, { type: "play", cards: ["S9", "S10", "SJ", "SQ", "SK"] }).ok
  );
}
{
  const { e, st } = setup(
    [["SA", "HA", "S3"], ["RJ", "RJ", "BJ", "BJ", "S4"], ["S6", "S7"], ["S8", "S9"]],
    0
  );
  e.action(0, { type: "play", cards: ["SA", "HA"] });
  check(
    "回归：四大天王压对A",
    e.action(1, { type: "play", cards: ["RJ", "RJ", "BJ", "BJ"] }).ok && st.turn === 2
  );
  e.action(2, { type: "pass" });
  e.action(3, { type: "pass" });
  e.action(0, { type: "pass" });
  check("回归：一圈过后天王出牌者领出", st.turn === 1 && st.lastPlay === null);
  const v: any = e.view(1);
  check("回归：领出 canPass=false、hint 有牌", v.canPass === false && v.hint !== null);
  check("回归：领出任意合法单张可出", e.action(1, { type: "play", cards: ["S4"] }).ok);
}

console.log(`\n掼蛋引擎测试全部通过（${passed} 项）`);
