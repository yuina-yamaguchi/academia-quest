// ゲームロジック: 日次・経験値・ランク・報酬・ガチャ・実績
import { store } from "./store.js";
import { SEED_SUBJECTS, PROBLEM_MATERIAL_SEED } from "./seed.js";
import { AVATARS } from "./avatars.js";

/* ---------- 日付ユーティリティ ---------- */

// 1日は AM4:00 に切り替わる（デイリークエスト・連続日数のリセット時刻）
const DAY_ROLLOVER_HOUR = 4;

function plainKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function todayKey(d = new Date()) {
  return plainKey(new Date(d.getTime() - DAY_ROLLOVER_HOUR * 3600000));
}

export function dateKeyOffset(base, offsetDays) {
  const d = new Date(base + "T12:00:00");
  d.setDate(d.getDate() + offsetDays);
  return plainKey(d);
}

export function daysBetween(fromKey, toKey) {
  const a = new Date(fromKey + "T00:00:00");
  const b = new Date(toKey + "T00:00:00");
  return Math.round((b - a) / 86400000);
}

/* ---------- カリキュラム・進捗 ---------- */

export function ensureCurriculum() {
  let curriculum = store.get("curriculum");
  if (!curriculum || !Array.isArray(curriculum) || curriculum.length === 0) {
    curriculum = structuredClone(SEED_SUBJECTS);
    store.set("curriculum", curriculum);
  }
  return curriculum;
}

/* ---------- 端末ID・同期補助 ---------- */

export function deviceId() {
  const meta = store.get("meta");
  if (!meta.deviceId) {
    meta.deviceId = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    store.set("meta", meta);
  }
  return meta.deviceId;
}

// カリキュラムの追加・改名・復元時に呼ぶ（削除墓標より新しいと判定される）
export function bumpCurriculumIds(ids) {
  const at = store.get("curriculumAt");
  const now = new Date().toISOString();
  for (const id of ids) if (id) at[id] = now;
  store.set("curriculumAt", at);
}

// 科目・単元の削除墓標
export function tombstoneCurriculum(ids) {
  const del = store.get("deletedCurriculum");
  const now = new Date().toISOString();
  for (const id of ids) if (id) del[id] = now;
  store.set("deletedCurriculum", del);
}

// セッション・模試・単語の削除墓標（同期マージで復活防止）
export function buryId(id) {
  const deleted = store.get("deleted");
  deleted.push(id);
  store.set("deleted", deleted.slice(-500));
}

export function allUnits(curriculum = ensureCurriculum()) {
  const list = [];
  for (const s of curriculum) for (const u of s.units) list.push({ subject: s, unit: u });
  return list;
}

export function subjectStats(subject, progress) {
  const total = subject.units.length;
  const done = subject.units.filter((u) => progress[u.id] === "done").length;
  const active = subject.units.filter((u) => progress[u.id] === "active").length;
  return { total, done, active, ratio: total ? done / total : 0 };
}

export function overallStats() {
  const curriculum = ensureCurriculum();
  const progress = store.get("progress");
  const units = allUnits(curriculum);
  const done = units.filter(({ unit }) => progress[unit.id] === "done").length;
  return { total: units.length, done, ratio: units.length ? done / units.length : 0 };
}

/* ---------- 経験値・ランク ---------- */

export function xpForRank(rank) {
  if (rank <= 1) return 0;
  return Math.floor(80 * Math.pow(rank - 1, 1.7));
}

export function rankInfo(xp = store.get("xp")) {
  let rank = 1;
  while (xpForRank(rank + 1) <= xp && rank < 999) rank++;
  const cur = xpForRank(rank);
  const next = xpForRank(rank + 1);
  return {
    rank,
    into: xp - cur,
    need: next - cur,
    ratio: next > cur ? (xp - cur) / (next - cur) : 1,
  };
}

/* ---------- 学習の記録 ---------- */

export function totalMinutes() {
  return store.get("sessions").reduce((sum, s) => sum + (s.minutes || 0), 0);
}

export function addSession({ minutes, unitId = null, subjectId = null, manual = false, start = null, end = null, source = null }) {
  const m = Math.max(1, Math.round(minutes));
  const sessions = store.get("sessions");
  const session = {
    id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    start: start || new Date(Date.now() - m * 60000).toISOString(),
    end: end || new Date().toISOString(),
    minutes: m,
    unitId,
    subjectId,
    manual,
    source,
  };
  sessions.push(session);
  store.set("sessions", sessions);

  // XPは学習記録の合計から導出（同期時の二重加算・欠落を防ぐ）
  store.set("xp", Math.max(store.get("xp"), totalMinutes()));
  awardPoints(m, { silent: true });

  // デイリー進捗
  ensureDaily();
  const daily = store.get("daily");
  for (const q of daily.quests) {
    if (q.id === "q_min") q.progress = Math.min(q.target, q.progress + m);
    if (q.id === "q_timer" && !manual) q.progress = q.target;
  }
  finalizeQuests(daily);
  store.set("daily", daily);

  const newAch = checkAchievements();
  return { session, newAch };
}

export function unitStatuses() {
  return store.get("progress");
}

export function setUnitStatus(unitId, status) {
  const progress = store.get("progress");
  if (status) progress[unitId] = status;
  else delete progress[unitId];
  store.set("progress", progress);
  const progressAt = store.get("progressAt");
  progressAt[unitId] = new Date().toISOString();
  store.set("progressAt", progressAt);

  ensureDaily();
  const daily = store.get("daily");
  if (status === "done") {
    for (const q of daily.quests) {
      if (q.id === "q_unit") q.progress = Math.min(q.target, q.progress + 1);
    }
    finalizeQuests(daily);
    store.set("daily", daily);
  }
  return checkAchievements();
}

/* ---------- デイリー ---------- */

const DAILY_DEFS = [
  { id: "q_timer", label: "学習タイマーを開始する", target: 1, reward: 30, icon: "⏱️" },
  { id: "q_min", label: "今日の目標時間まで学ぶ", target: 0, reward: 60, icon: "📖" },
  { id: "q_unit", label: "単元を1つ制覇する", target: 1, reward: 50, icon: "🚩" },
];
const DAILY_ALL_BONUS = 100;

// 英単語クエスト（単語がある日のみ・targetは語数に応じて最大5）
function wordsQuestDef(wordCount) {
  const target = Math.min(5, wordCount);
  return {
    id: "q_words",
    label: `英単語を${target}問復習する`,
    target,
    reward: 40,
    icon: "📇",
    progress: 0,
    done: false,
    claimed: false,
  };
}

export function ensureDaily() {
  const today = todayKey();
  let daily = store.get("daily");
  const wordCount = store.get("words").length;
  if (!daily || daily.date !== today) {
    const goal = store.get("settings").dailyGoalMin || 120;
    const quests = DAILY_DEFS.map((d) => ({
      ...d,
      target: d.id === "q_min" ? goal : d.target,
      progress: 0,
      done: false,
      claimed: false,
    }));
    if (wordCount > 0) quests.push(wordsQuestDef(wordCount));
    daily = {
      date: today,
      quests,
      allDone: false,
      bonusClaimed: false,
    };
    store.set("daily", daily);
  } else {
    // 単語の追加・削除に応じて当日分のクエストを作成/除去/target更新
    const qw = daily.quests.find((q) => q.id === "q_words");
    if (wordCount > 0 && !qw) {
      daily.quests.push(wordsQuestDef(wordCount));
      store.set("daily", daily);
    } else if (wordCount === 0 && qw) {
      daily.quests = daily.quests.filter((q) => q.id !== "q_words");
      store.set("daily", daily);
    } else if (qw && !qw.done) {
      const t = Math.min(5, wordCount);
      if (qw.target !== t) {
        qw.target = t;
        qw.label = `英単語を${t}問復習する`;
        store.set("daily", daily);
      }
    }
  }
  return daily;
}

export function finalizeQuests(daily) {
  for (const q of daily.quests) {
    if (!q.done && q.progress >= q.target) {
      q.done = true;
      awardPoints(q.reward, { silent: true });
    }
  }
  if (!daily.allDone && daily.quests.every((q) => q.done)) {
    daily.allDone = true;
    awardPoints(DAILY_ALL_BONUS, { silent: true });
    checkAchievements();
  }
}

export function dailySummary() {
  const daily = ensureDaily();
  const doneCount = daily.quests.filter((q) => q.done).length;
  return {
    daily,
    doneCount,
    total: daily.quests.length,
    ratio: daily.quests.length ? doneCount / daily.quests.length : 0,
    earnedToday: daily.quests.reduce((s, q) => (q.done ? s + q.reward : s), 0) + (daily.allDone ? DAILY_ALL_BONUS : 0),
  };
}

/* ---------- 訪問（連続日数・ログインボーナス） ---------- */

const BONUS_CYCLE = [100, 100, 150, 150, 200, 200, 500];

export function visit() {
  ensureCurriculum();
  ensureDaily();
  const today = todayKey();
  const streak = store.get("streak");
  let newDay = false;

  if (streak.lastVisit !== today) {
    newDay = true;
    const yesterday = dateKeyOffset(today, -1);
    streak.current = streak.lastVisit === yesterday ? streak.current + 1 : 1;
    streak.best = Math.max(streak.best || 0, streak.current);
    streak.lastVisit = today;
    store.set("streak", streak);
  }

  const daily = store.get("daily");
  const bonusAvailable = newDay && !daily.bonusClaimed;
  const bonusDay = ((Math.max(streak.current, 1) - 1) % BONUS_CYCLE.length) + 1;
  const bonusAmount = BONUS_CYCLE[bonusDay - 1];

  return { newDay, bonusAvailable, bonusDay, bonusAmount, streak: store.get("streak") };
}

export function claimBonus() {
  const daily = store.get("daily");
  if (daily.bonusClaimed) return { claimed: false, amount: 0 };
  daily.bonusClaimed = true;
  store.set("daily", daily);
  const streak = store.get("streak");
  const bonusDay = ((Math.max(streak.current, 1) - 1) % BONUS_CYCLE.length) + 1;
  const amount = BONUS_CYCLE[bonusDay - 1];
  awardPoints(amount, { silent: true });
  return { claimed: true, amount, bonusDay };
}

/* ---------- ポイント ---------- */

// 残高 = 共通ベース + 端末ごとの獲得合計 - 端末ごとの消費合計
// 端末の獲得/消費は各端末のキーで加算するため、同期マージでも欠落・二重加算しない
export function pointsBalance() {
  const base = store.get("points") || 0;
  const earned = Object.values(store.get("pointsEarned")).reduce((s, n) => s + (Number(n) || 0), 0);
  const spent = Object.values(store.get("pointsSpent")).reduce((s, n) => s + (Number(n) || 0), 0);
  return Math.max(0, base + earned - spent);
}

export function awardPoints(amount, { silent = false } = {}) {
  const me = deviceId();
  store.update("pointsEarned", (m) => {
    m[me] = (Number(m[me]) || 0) + amount;
    return m;
  });
  return { amount, silent };
}

export function spendPoints(amount) {
  if (pointsBalance() < amount) return false;
  const me = deviceId();
  store.update("pointsSpent", (m) => {
    m[me] = (Number(m[me]) || 0) + amount;
    return m;
  });
  return true;
}

/* ---------- タイマー ---------- */

export function timerState() {
  const t = store.get("timer");
  if (t.startedAt) t.elapsedMs = Date.now() - t.startedAt;
  return t;
}

export function startTimer(unitId = null) {
  store.set("timer", { startedAt: Date.now(), unitId });
  ensureDaily();
  const daily = store.get("daily");
  for (const q of daily.quests) if (q.id === "q_timer") q.progress = q.target;
  finalizeQuests(daily);
  store.set("daily", daily);
  return store.get("timer");
}

export function stopTimer() {
  const t = store.get("timer");
  if (!t.startedAt) return null;
  const minutes = Math.max(1, Math.round((Date.now() - t.startedAt) / 60000));
  store.set("timer", { startedAt: null, unitId: null });
  let subjectId = null;
  if (t.unitId) {
    for (const s of ensureCurriculum()) {
      if (s.units.some((u) => u.id === t.unitId)) subjectId = s.id;
    }
  }
  return addSession({ minutes, unitId: t.unitId, subjectId, manual: false });
}

/* ---------- ガチャ ---------- */

const GACHA_COST_SINGLE = 100;
const GACHA_COST_TEN = 1000;
export const GACHA_PITY = 80; // 80連で★5確定

const EL = { 炎: "🔥", 氷: "❄️", 雷: "⚡", 風: "🌪️", 水: "💧", 岩: "🪨", 草: "🌿" };
export const ELEMENT_ICONS = EL;

export const GACHA_ITEMS = [
  /* ----- 仲間（属性付き） ----- */
  { id: "cmp-hoshi", type: "companion", name: "星読みの幼竜", rarity: 5, icon: "🐉", element: "風" },
  { id: "cmp-tsuki", type: "companion", name: "月光の妖精", rarity: 5, icon: "🧚", element: "氷" },
  { id: "cmp-koitsu", type: "companion", name: "炎陽の小狐", rarity: 5, icon: "🦊", element: "炎" },
  { id: "cmp-mizukami", type: "companion", name: "水鏡の海豚", rarity: 5, icon: "🐬", element: "水" },
  { id: "cmp-neko", type: "companion", name: "三毛の案内猫", rarity: 4, icon: "🐈", element: "草" },
  { id: "cmp-usagi", type: "companion", name: "白兎の使い", rarity: 4, icon: "🐇", element: "氷" },
  { id: "cmp-tori", type: "companion", name: "笛吹きの小鳥", rarity: 4, icon: "🐦", element: "風" },
  { id: "cmp-ram", type: "companion", name: "雷雲の子羊", rarity: 4, icon: "🐏", element: "雷" },
  { id: "cmp-ishi", type: "companion", name: "岩角の小鬼", rarity: 4, icon: "🗿", element: "岩" },
  { id: "cmp-risu", type: "companion", name: "ころころリス", rarity: 3, icon: "🐿️", element: "草" },
  { id: "cmp-tako", type: "companion", name: "ぷくぷくタコ", rarity: 3, icon: "🐙", element: "水" },
  { id: "cmp-moju", type: "companion", name: "青の小毛獣", rarity: 3, icon: "🐾", element: "風" },
  { id: "cmp-hiyoko", type: "companion", name: "炎の雛鶏", rarity: 3, icon: "🐤", element: "炎" },
  { id: "cmp-penguin", type: "companion", name: "氷晶の鳥", rarity: 3, icon: "🐧", element: "氷" },
  { id: "cmp-tatemono", type: "companion", name: "土竜の子", rarity: 3, icon: "🦎", element: "岩" },
  { id: "cmp-bubble", type: "companion", name: "泡の精霊", rarity: 3, icon: "🫧", element: "水" },
  { id: "cmp-beetle", type: "companion", name: "雷の小虫", rarity: 3, icon: "🪲", element: "雷" },

  /* ----- 称号 ----- */
  { id: "ttl-seika", type: "title", name: "星辰の求道者", rarity: 5, icon: "✨" },
  { id: "ttl-zenkyo", type: "title", name: "全科目制覇者", rarity: 5, icon: "👑" },
  { id: "ttl-shichi", type: "title", name: "七日連続の証", rarity: 4, icon: "🔥" },
  { id: "ttl-manbun", type: "title", name: "万分の才", rarity: 4, icon: "🎓" },
  { id: "ttl-hyakuji", type: "title", name: "百時間の旅人", rarity: 4, icon: "⏳" },
  { id: "ttl-goukaku", type: "title", name: "合格圏の射手", rarity: 4, icon: "📝" },
  { id: "ttl-shippu", type: "title", name: "疾風の解答者", rarity: 4, icon: "⚡" },
  { id: "ttl-hajimari", type: "title", name: "初めの一歩", rarity: 3, icon: "🌱" },
  { id: "ttl-asanobird", type: "title", name: "早起きの鳥", rarity: 3, icon: "🌅" },
  { id: "ttl-yomihaya", type: "title", name: "夜更かしの学者", rarity: 3, icon: "🌙" },
  { id: "ttl-senmon", type: "title", name: "千問の解答者", rarity: 3, icon: "❓" },
  { id: "ttl-tsumidoko", type: "title", name: "積ん読の勇士", rarity: 3, icon: "📚" },
  { id: "ttl-hittou", type: "title", name: "筆頭の誉れ", rarity: 3, icon: "🖋️" },
  { id: "ttl-renzoku", type: "title", name: "連続記録の証", rarity: 3, icon: "📅" },
  { id: "ttl-kanpeki", type: "title", name: "完璧主義者", rarity: 3, icon: "🎯" },

  /* ----- 枠 ----- */
  { id: "frm-gold", type: "frame", name: "黄金の縁取り", rarity: 5, icon: "👑" },
  { id: "frm-obsidian", type: "frame", name: "黒曜の縁取り", rarity: 5, icon: "🖤" },
  { id: "frm-silver", type: "frame", name: "白銀の縁取り", rarity: 4, icon: "🥈" },
  { id: "frm-crimson", type: "frame", name: "真紅の縁取り", rarity: 4, icon: "🌹" },
  { id: "frm-jade", type: "frame", name: "翡翠の縁取り", rarity: 4, icon: "🍃" },
  { id: "frm-bronze", type: "frame", name: "青銅の縁取り", rarity: 3, icon: "🥉" },
  { id: "frm-crystal", type: "frame", name: "水晶の縁取り", rarity: 3, icon: "💎" },
  { id: "frm-rainbow", type: "frame", name: "虹色の縁取り", rarity: 3, icon: "🌈" },

  /* ----- 背景（名刺風） ----- */
  { id: "bg-starry", type: "background", name: "星空の書斎", rarity: 5, icon: "🌌", bg: "linear-gradient(160deg,#1a1f3d 0%,#2d2350 45%,#0f1226 100%)" },
  { id: "bg-dusk", type: "background", name: "黄昏の高台", rarity: 5, icon: "🌇", bg: "linear-gradient(160deg,#3d2a52 0%,#c96f4a 60%,#f2b25c 100%)" },
  { id: "bg-storm", type: "background", name: "稲光の雲海", rarity: 5, icon: "⛈️", bg: "linear-gradient(160deg,#1b2a4a 0%,#39507f 50%,#8fa8d6 100%)" },
  { id: "bg-dawn", type: "background", name: "朝焼けの窓辺", rarity: 4, icon: "🌅", bg: "linear-gradient(160deg,#f7d9c4 0%,#f1a7a0 55%,#c97b8e 100%)" },
  { id: "bg-abyss", type: "background", name: "深海の回廊", rarity: 4, icon: "🌊", bg: "linear-gradient(160deg,#082c3f 0%,#0d5a6e 60%,#1a8f8f 100%)" },
  { id: "bg-snow", type: "background", name: "雪原の夜", rarity: 4, icon: "❄️", bg: "linear-gradient(160deg,#cfe0ef 0%,#8fa8c9 55%,#3a4a6b 100%)" },
  { id: "bg-meadow", type: "background", name: "花畑の午後", rarity: 4, icon: "🌼", bg: "linear-gradient(160deg,#d8ecc8 0%,#a8d8a0 50%,#f2e39a 100%)" },
  { id: "bg-parchment", type: "background", name: "羊皮紙の机", rarity: 3, icon: "📜", bg: "linear-gradient(160deg,#f3e7cd 0%,#e2cfa5 100%)" },
  { id: "bg-sakura", type: "background", name: "桜色の朝", rarity: 3, icon: "🌸", bg: "linear-gradient(160deg,#ffe3ec 0%,#ffb7cd 100%)" },
  { id: "bg-forest", type: "background", name: "木漏れ日の森", rarity: 3, icon: "🌳", bg: "linear-gradient(160deg,#dcecd2 0%,#9fc98f 100%)" },
  { id: "bg-night", type: "background", name: "夜空の帳", rarity: 3, icon: "🌙", bg: "linear-gradient(160deg,#2b3358 0%,#4a5580 100%)" },

  /* ----- 装飾（ホームで複数装備可） ----- */
  { id: "dec-candle", type: "decoration", name: "黄金の燭台", rarity: 5, icon: "🕯️" },
  { id: "dec-dragon", type: "decoration", name: "竜の立像", rarity: 5, icon: "🐲" },
  { id: "dec-bookshelf", type: "decoration", name: "書棚", rarity: 4, icon: "📚" },
  { id: "dec-orrery", type: "decoration", name: "天球儀", rarity: 4, icon: "🪐" },
  { id: "dec-flag", type: "decoration", name: "学園の旗", rarity: 4, icon: "🚩" },
  { id: "dec-sword", type: "decoration", name: "飾り剣", rarity: 4, icon: "🗡️" },
  { id: "dec-plant", type: "decoration", name: "観葉植物", rarity: 3, icon: "🪴" },
  { id: "dec-mug", type: "decoration", name: "魔法のマグカップ", rarity: 3, icon: "☕" },
  { id: "dec-clock", type: "decoration", name: "置き時計", rarity: 3, icon: "⏰" },
  { id: "dec-books", type: "decoration", name: "積ん読の山", rarity: 3, icon: "📖" },
  { id: "dec-trophy", type: "decoration", name: "賞杯", rarity: 3, icon: "🏆" },

  /* ----- アバター（SVGアート） ----- */
  { id: "ava-starbud", type: "avatar", name: "星のつぼみ精霊", rarity: 5, icon: "🌸", art: "avatar-starbud" },
  { id: "ava-shadow", type: "avatar", name: "影刃の戦士", rarity: 5, icon: "🥷", art: "avatar-shadow" },
  { id: "ava-dragon", type: "avatar", name: "白銀の竜騎士", rarity: 5, icon: "⚔️", art: "avatar-dragon" },
  { id: "ava-mike", type: "avatar", name: "三毛の小妖精", rarity: 4, icon: "🐱", art: "avatar-mike" },
  { id: "ava-raichi", type: "avatar", name: "雷のちび獣", rarity: 4, icon: "⚡", art: "avatar-raichi" },
  { id: "ava-flame", type: "avatar", name: "焔の剣士", rarity: 4, icon: "🔥", art: "avatar-flame" },
  { id: "ava-abyss", type: "avatar", name: "深海の騎士", rarity: 4, icon: "🌊", art: "avatar-abyss" },
  { id: "ava-pixie", type: "avatar", name: "雛のピクシー", rarity: 3, icon: "🐥", art: "avatar-pixie" },
  { id: "ava-sweets", type: "avatar", name: "菓子精霊", rarity: 3, icon: "🍬", art: "avatar-sweets" },
  { id: "ava-flower", type: "avatar", name: "花の子", rarity: 3, icon: "🌺", art: "avatar-flower" },
  { id: "ava-bookgolem", type: "avatar", name: "書物のゴーレム", rarity: 3, icon: "📖", art: "avatar-bookgolem" },
  { id: "ava-stone", type: "avatar", name: "石の小兵", rarity: 3, icon: "🗿", art: "avatar-stone" },
];

// アイテムの描画文字列（アバターはSVG、他は絵文字）
export function itemArt(item) {
  if (item && item.type === "avatar" && item.art) return AVATARS[item.art] || item.icon;
  return item ? item.icon : "";
}

export const GACHA_RATES = { 5: 0.006, 4: 0.051 };

function rollRarity() {
  const r = Math.random();
  if (r < GACHA_RATES[5]) return 5;
  if (r < GACHA_RATES[5] + GACHA_RATES[4]) return 4;
  return 3;
}

function pickItem(rarity) {
  const pool = GACHA_ITEMS.filter((i) => i.rarity === rarity);
  return pool[Math.floor(Math.random() * pool.length)];
}

export function pullGacha(count) {
  const cost = count === 10 ? GACHA_COST_TEN : GACHA_COST_SINGLE;
  if (!spendPoints(cost)) return { ok: false, reason: "ポイントが足りません" };

  const gacha = store.get("gacha");
  let pity = gacha.pity || 0;

  const results = [];
  for (let i = 0; i < count; i++) {
    pity += 1;
    let rarity;
    if (pity >= GACHA_PITY) {
      rarity = 5; // 天井: ★5確定
    } else {
      rarity = rollRarity();
    }
    if (rarity === 5) pity = 0;
    results.push(pickItem(rarity));
  }

  // 10連は★4以上を1枠保証
  if (count === 10 && !results.some((i) => i.rarity >= 4)) {
    results[results.length - 1] = pickItem(4);
  }

  let refund = 0;
  for (const item of results) {
    const owned = gacha.owned[item.id];
    if (owned) {
      owned.count += 1;
      refund += 30; // 重複は星塵に還元
    } else {
      gacha.owned[item.id] = { count: 1, firstAt: new Date().toISOString() };
    }
    gacha.history.unshift({ ...item, at: new Date().toISOString() });
  }
  gacha.history = gacha.history.slice(0, 50);
  gacha.pity = pity;
  store.set("gacha", gacha);
  if (refund > 0) awardPoints(refund, { silent: true });

  const newAch = checkAchievements();
  return { ok: true, results, refund, newAch, cost, pity };
}

export function pityState() {
  const gacha = store.get("gacha");
  const pity = gacha.pity || 0;
  return { pity, remaining: Math.max(0, GACHA_PITY - pity), ratio: Math.min(1, pity / GACHA_PITY) };
}

/* ---------- 装備 ---------- */

// 単一装備カテゴリ: 同じIDでトグル解除。装飾のみ複数同時装備（配列トグル）
export function equipItem(id, type) {
  const settings = store.get("settings");
  const item = GACHA_ITEMS.find((i) => i.id === id);
  if (!item || item.type !== type) return settings;

  if (type === "decoration") {
    const list = Array.isArray(settings.decorations) ? settings.decorations : [];
    settings.decorations = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  } else if (type === "avatar") {
    settings.avatar = settings.avatar === id ? "" : id;
  } else if (type === "background") {
    settings.background = settings.background === id ? "" : id;
  } else if (type === "companion") {
    settings.companion = settings.companion === id ? "" : id;
  } else if (type === "title") {
    settings.title = settings.title === id ? "" : id;
  } else if (type === "frame") {
    settings.frame = settings.frame === id ? "" : id;
  }
  store.set("settings", settings);
  return settings;
}

export function isEquipped(id, type, settings = store.get("settings")) {
  if (type === "decoration") return Array.isArray(settings.decorations) && settings.decorations.includes(id);
  const key = type;
  return settings[key] === id;
}

export function totalPulls() {
  const gacha = store.get("gacha");
  return Object.values(gacha.owned).reduce((s, o) => s + o.count, 0);
}

export function ownedIds(type) {
  const gacha = store.get("gacha");
  return Object.entries(gacha.owned)
    .filter(([id]) => GACHA_ITEMS.some((i) => i.id === id && i.type === type))
    .map(([id]) => id);
}

/* ---------- 英単語カード（手入力・間隔復習） ---------- */

// 復習間隔（分）: 10分 → 1日 → 3日 → 7日 → 14日 → 30日
const WORD_INTERVALS_MIN = [10, 1440, 4320, 10080, 20160, 43200];
const WORD_DAILY_TARGET = 5;

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function addWord(en, ja) {
  const e = String(en || "").trim();
  const j = String(ja || "").trim();
  if (!e || !j) return null;
  const words = store.get("words");
  if (words.some((w) => w.en.toLowerCase() === e.toLowerCase())) return null;
  const word = {
    id: `w-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    en: e,
    ja: j,
    createdAt: new Date().toISOString(),
  };
  words.push(word);
  store.set("words", words);
  ensureDaily(); // 単語クエストの追加を反映
  return word;
}

export function deleteWord(id) {
  const before = store.get("words").length;
  store.set(
    "words",
    store.get("words").filter((w) => w.id !== id)
  );
  const prog = store.get("wordProgress");
  if (prog[id]) {
    delete prog[id];
    store.set("wordProgress", prog);
  }
  buryId(id);
  ensureDaily(); // 単語クエストの除去を反映
  return store.get("words").length < before;
}

export function updateWord(id, patch) {
  const words = store.get("words");
  const w = words.find((x) => x.id === id);
  if (!w) return null;
  if (patch.en !== undefined) w.en = String(patch.en);
  if (patch.ja !== undefined) w.ja = String(patch.ja);
  store.set("words", words);
  return w;
}

export function wordStats() {
  const words = store.get("words");
  const prog = store.get("wordProgress");
  const now = Date.now();
  let due = 0;
  let learned = 0;
  for (const w of words) {
    const p = prog[w.id];
    if (!p) continue;
    if (Date.parse(p.dueAt || 0) <= now) due++;
    else learned++;
  }
  return { total: words.length, due, learned };
}

// 復習セッションのキュー: 期限切れ優先、足りなければ未期限から補充（最大5枚）
export function buildWordQueue() {
  const words = store.get("words");
  if (!words.length) return [];
  const prog = store.get("wordProgress");
  const now = Date.now();
  const due = [];
  const later = [];
  for (const w of words) {
    const p = prog[w.id];
    if (!p || Date.parse(p.dueAt || 0) <= now) due.push(w.id);
    else later.push(w.id);
  }
  shuffleInPlace(due);
  shuffleInPlace(later);
  const target = Math.min(WORD_DAILY_TARGET, words.length);
  const need = Math.max(0, target - due.length);
  return due.concat(later.slice(0, need));
}

export function reviewWord(id, known) {
  if (!store.get("words").some((w) => w.id === id)) return null;
  const prog = store.get("wordProgress");
  const p = prog[id] || { level: 0, correct: 0, wrong: 0 };
  const now = Date.now();
  if (known) {
    p.level = Math.min((p.level || 0) + 1, WORD_INTERVALS_MIN.length - 1);
    p.correct = (p.correct || 0) + 1;
  } else {
    p.level = 0;
    p.wrong = (p.wrong || 0) + 1;
  }
  p.dueAt = new Date(now + WORD_INTERVALS_MIN[p.level] * 60000).toISOString();
  p.lastReviewedAt = new Date(now).toISOString();
  prog[id] = p;
  store.set("wordProgress", prog);

  // デイリークエスト「英単語の復習」
  ensureDaily();
  const daily = store.get("daily");
  for (const q of daily.quests) {
    if (q.id === "q_words") q.progress = Math.min(q.target, q.progress + 1);
  }
  finalizeQuests(daily);
  store.set("daily", daily);
  return p;
}

/* ---------- 問題復習（教材・回・問題・周回） ---------- */

export const PROBLEM_STATUS = {
  ok: { mark: "○", label: "解けた", cls: "p-ok" },
  unsure: { mark: "△", label: "迷った", cls: "p-unsure" },
  fail: { mark: "×", label: "解けなかった", cls: "p-fail" },
};

export const PROBLEM_FILTERS = [
  { id: "all", label: "すべて" },
  { id: "review", label: "要復習" },
  { id: "round", label: "今周まだ" },
  { id: "fail", label: "× 解けなかった" },
  { id: "unsure", label: "△ 迷った" },
  { id: "ok", label: "○ 解けた" },
];

export const PROBLEM_UNITS = ["回", "章", "巻"];

const PROBLEM_SEED_AT = "2026-01-01T00:00:00.000Z";
const PROBLEM_STATUS_CYCLE = [null, "ok", "unsure", "fail"];

function problemNowISO() {
  return new Date().toISOString();
}

function normalizeProblemUnit(unit) {
  return PROBLEM_UNITS.includes(unit) ? unit : "回";
}

export function materialUnit(material) {
  return PROBLEM_UNITS.includes(material?.unit) ? material.unit : "回";
}

function clampInt(n, min, max) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

export function problemKey(materialId, fileNo, problemNo) {
  return `${materialId}|${fileNo}|${problemNo}`;
}

export function parseProblemKey(key) {
  const [materialId, fileNo, problemNo] = String(key).split("|");
  return { materialId, fileNo: Number(fileNo), problemNo: Number(problemNo) };
}

export function ensureProblemMaterials() {
  let list = store.get("problemMaterials");
  if (!Array.isArray(list)) {
    list = [];
    for (const [subjectId, materials] of Object.entries(PROBLEM_MATERIAL_SEED)) {
      for (const m of materials) {
        list.push({
          id: m.id,
          subjectId,
          name: m.name,
          parentId: m.parentId || null,
          count: m.count || 0,
          problemsPerFile: m.problemsPerFile || 0,
          group: !!m.group,
          unit: normalizeProblemUnit(m.unit),
          order: m.order || 0,
          at: PROBLEM_SEED_AT,
        });
      }
    }
    store.set("problemMaterials", list);
    return list;
  }
  return migrateProblemMaterials(list);
}

// 旧シード（個別計算問題集が6回の葉）を「個別計算問題集1〜3」へ移行
// 旧シード（例題集レジュメが32回の葉）を「例題集レジュメ1・2」へ移行
function migrateProblemMaterials(list) {
  list = migrateIndividual(list);
  list = migrateTextExamples(list);
  return list;
}

// 個別計算問題集の移行
function migrateIndividual(list) {
  const legacy = list.find((m) => m.id === "pm-finc-individual" && !m.group);
  const hasNew = list.some(
    (m) => m.id === "pm-finc-individual-1" || m.id === "pm-finc-individual-books-1"
  );
  if (!legacy || hasNew) return list;

  const at = problemNowISO();
  const oldId = legacy.id;
  const progress = store.get("problemProgress");
  const files = store.get("problemFiles");
  const hasData =
    Object.keys(progress).some((k) => k.startsWith(`${oldId}|`)) ||
    Object.keys(files[oldId] || {}).length > 0 ||
    (legacy.problemsPerFile || 0) > 0 ||
    (legacy.count || 0) !== 6;
  const hasKids = list.some((m) => m.parentId === oldId);

  if (hasData || hasKids) {
    const groupId = "pm-finc-individual-books";
    if (list.some((m) => m.id === groupId)) return list;
    const oldOrder = legacy.order || 4;
    legacy.name = "個別計算問題集（旧記録）";
    legacy.parentId = groupId;
    legacy.order = 4;
    legacy.at = at;
    list.push(
      {
        id: groupId,
        subjectId: legacy.subjectId,
        name: "個別計算問題集",
        parentId: null,
        count: 3,
        problemsPerFile: 0,
        group: true,
        unit: "巻",
        order: oldOrder,
        at,
      },
      ...[1, 2, 3].map((n) => ({
        id: `${groupId}-${n}`,
        subjectId: legacy.subjectId,
        name: `個別計算問題集${n}`,
        parentId: groupId,
        count: 0,
        problemsPerFile: 0,
        group: false,
        unit: "章",
        order: n,
        at,
      }))
    );
    store.set("problemMaterials", list);
    return list;
  }

  const replacement = [
    {
      id: oldId,
      subjectId: legacy.subjectId,
      name: "個別計算問題集",
      parentId: null,
      count: 3,
      problemsPerFile: 0,
      group: true,
      unit: "巻",
      order: legacy.order || 4,
      at,
    },
    ...[1, 2, 3].map((n) => ({
      id: `${oldId}-${n}`,
      subjectId: legacy.subjectId,
      name: `個別計算問題集${n}`,
      parentId: oldId,
      count: 0,
      problemsPerFile: 0,
      group: false,
      unit: "章",
      order: n,
      at,
    })),
  ];
  const idx = list.findIndex((m) => m.id === oldId);
  if (idx >= 0) list.splice(idx, 1, ...replacement);
  else list.push(...replacement);
  store.set("problemMaterials", list);
  if (files[oldId]) {
    delete files[oldId];
    store.set("problemFiles", files);
  }
  return list;
}

// 例題集レジュメの移行（32回の葉 → グループ＋レジュメ1・2 章構成）
function migrateTextExamples(list) {
  const OLD_ID = "pm-finc-text-examples";
  const legacy = list.find((m) => m.id === OLD_ID && !m.group);
  const hasNew = list.some(
    (m) => m.id === "pm-finc-text-examples-1" || m.id === "pm-finc-text-examples-books-1"
  );
  if (!legacy || hasNew) return list;

  const at = problemNowISO();
  const progress = store.get("problemProgress");
  const files = store.get("problemFiles");
  const hasData =
    Object.keys(progress).some((k) => k.startsWith(`${OLD_ID}|`)) ||
    Object.keys(files[OLD_ID] || {}).length > 0 ||
    (legacy.problemsPerFile || 0) > 0 ||
    (legacy.count || 0) !== 32;
  const hasKids = list.some((m) => m.parentId === OLD_ID);

  if (hasData || hasKids) {
    // 既存データがある場合は旧教材を「旧記録」として残し、新グループを追加
    const groupId = "pm-finc-text-examples-books";
    if (list.some((m) => m.id === groupId)) return list;
    const oldOrder = legacy.order || 2;
    legacy.name = "例題集レジュメ（旧記録）";
    legacy.parentId = groupId;
    legacy.order = 3;
    legacy.at = at;
    list.push(
      {
        id: groupId,
        subjectId: legacy.subjectId,
        name: "例題集レジュメ",
        parentId: "pm-finc-text",
        count: 2,
        problemsPerFile: 0,
        group: true,
        unit: "巻",
        order: oldOrder,
        at,
      },
      ...[1, 2].map((n) => ({
        id: `${groupId}-${n}`,
        subjectId: legacy.subjectId,
        name: `例題集レジュメ${n}`,
        parentId: groupId,
        count: 0,
        problemsPerFile: 0,
        group: false,
        unit: "章",
        order: n,
        at,
      }))
    );
    store.set("problemMaterials", list);
    return list;
  }

  // データがない場合はクリーンに置き換え
  const replacement = [
    {
      id: OLD_ID,
      subjectId: legacy.subjectId,
      name: "例題集レジュメ",
      parentId: "pm-finc-text",
      count: 2,
      problemsPerFile: 0,
      group: true,
      unit: "巻",
      order: legacy.order || 2,
      at,
    },
    ...[1, 2].map((n) => ({
      id: `${OLD_ID}-${n}`,
      subjectId: legacy.subjectId,
      name: `例題集レジュメ${n}`,
      parentId: OLD_ID,
      count: 0,
      problemsPerFile: 0,
      group: false,
      unit: "章",
      order: n,
      at,
    })),
  ];
  const idx = list.findIndex((m) => m.id === OLD_ID);
  if (idx >= 0) list.splice(idx, 1, ...replacement);
  else list.push(...replacement);
  store.set("problemMaterials", list);
  if (files[OLD_ID]) {
    delete files[OLD_ID];
    store.set("problemFiles", files);
  }
  return list;
}

function byMaterialOrder(a, b) {
  return (a.order || 0) - (b.order || 0) || String(a.id).localeCompare(String(b.id));
}

export function problemMaterialsForSubject(subjectId) {
  return ensureProblemMaterials()
    .filter((m) => m.subjectId === subjectId)
    .sort(byMaterialOrder);
}

export function findProblemMaterial(id) {
  return ensureProblemMaterials().find((m) => m.id === id) || null;
}

export function addProblemMaterial({ subjectId, name, count = 1, problemsPerFile = 0, parentId = null, unit = "回" }) {
  const list = ensureProblemMaterials();
  const nm = String(name || "").trim();
  if (!nm || !subjectId) return null;
  const maxOrder = list
    .filter((m) => m.subjectId === subjectId)
    .reduce((mx, m) => Math.max(mx, m.order || 0), 0);
  const item = {
    id: `pm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    subjectId,
    name: nm,
    parentId: parentId || null,
    count: clampInt(count, 0, 999),
    problemsPerFile: clampInt(problemsPerFile, 0, 99),
    group: false,
    unit: normalizeProblemUnit(unit),
    order: maxOrder + 1,
    at: problemNowISO(),
  };
  list.push(item);
  store.set("problemMaterials", list);
  return item;
}

export function updateProblemMaterial(id, patch = {}) {
  const list = ensureProblemMaterials();
  const m = list.find((x) => x.id === id);
  if (!m) return null;
  if (patch.name !== undefined) {
    const nm = String(patch.name).trim();
    if (nm) m.name = nm;
  }
  if (patch.count !== undefined) m.count = clampInt(patch.count, 0, 999);
  if (patch.problemsPerFile !== undefined) m.problemsPerFile = clampInt(patch.problemsPerFile, 0, 99);
  if (patch.parentId !== undefined) m.parentId = patch.parentId || null;
  if (patch.group !== undefined) m.group = !!patch.group;
  if (patch.unit !== undefined) m.unit = normalizeProblemUnit(patch.unit);
  m.at = problemNowISO();
  store.set("problemMaterials", list);
  return m;
}

export function deleteProblemMaterial(id) {
  const list = ensureProblemMaterials();
  if (!list.some((m) => m.id === id)) return false;
  const ids = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of list) {
      if (m.parentId && ids.has(m.parentId) && !ids.has(m.id)) {
        ids.add(m.id);
        grew = true;
      }
    }
  }
  const deleted = store.get("deletedProblemMaterials");
  const at = problemNowISO();
  for (const x of ids) deleted[x] = at;
  store.set("deletedProblemMaterials", deleted);
  store.set("problemMaterials", list.filter((m) => !ids.has(m.id)));
  return true;
}

export function moveProblemMaterial(id, dir) {
  const list = ensureProblemMaterials();
  const item = list.find((m) => m.id === id);
  if (!item) return false;
  const siblings = list
    .filter((m) => m.subjectId === item.subjectId && (m.parentId || null) === (item.parentId || null))
    .sort(byMaterialOrder);
  const idx = siblings.findIndex((m) => m.id === id);
  const swapIdx = idx + dir;
  if (idx < 0 || swapIdx < 0 || swapIdx >= siblings.length) return false;
  const a = siblings[idx];
  const b = siblings[swapIdx];
  const tmp = a.order || 0;
  a.order = b.order || 0;
  b.order = tmp;
  const at = problemNowISO();
  a.at = at;
  b.at = at;
  store.set("problemMaterials", list);
  return true;
}

export function setMaterialCount(materialId, count) {
  return updateProblemMaterial(materialId, { count });
}

export function addProblemChapter(materialId) {
  const list = ensureProblemMaterials();
  const m = list.find((x) => x.id === materialId);
  if (!m || m.group) return 0;
  m.count = clampInt((m.count || 0) + 1, 0, 999);
  m.at = problemNowISO();
  store.set("problemMaterials", list);
  return m.count;
}

export function setProblemsPerFile(materialId, n) {
  return updateProblemMaterial(materialId, { problemsPerFile: n });
}

export function setFileProblems(materialId, fileNo, n) {
  const files = store.get("problemFiles");
  const f = Number(fileNo);
  const problems = clampInt(n, 0, 99);
  if (!files[materialId]) files[materialId] = {};
  const prev = files[materialId][f] || {};
  if (problems <= 0 && !prev.name) delete files[materialId][f];
  else files[materialId][f] = { ...prev, problems, at: problemNowISO() };
  store.set("problemFiles", files);
  return problems;
}

export function setFileName(materialId, fileNo, name) {
  const files = store.get("problemFiles");
  const f = Number(fileNo);
  const nm = String(name || "").trim();
  if (!files[materialId]) files[materialId] = {};
  const prev = files[materialId][f] || {};
  if (!nm && !prev.problems) delete files[materialId][f];
  else files[materialId][f] = { ...prev, name: nm, at: problemNowISO() };
  store.set("problemFiles", files);
  return nm;
}

export function problemFileName(materialId, fileNo) {
  const files = store.get("problemFiles");
  return files[materialId]?.[Number(fileNo)]?.name || "";
}

function overrideProblems(material, files, fileNo) {
  const byFile = files[material.id];
  const ov = byFile && byFile[fileNo];
  if (ov && Number.isFinite(ov.problems)) return Math.max(0, ov.problems);
  return Math.max(0, material.problemsPerFile || 0);
}

export function problemFileProblems(materialId, fileNo) {
  const m = findProblemMaterial(materialId);
  if (!m) return 0;
  return overrideProblems(m, store.get("problemFiles"), Number(fileNo));
}

export function materialRoundOf(materialId) {
  const rounds = store.get("problemRound");
  return rounds[materialId]?.round || 1;
}

function ensureProblemRound(materialId) {
  const rounds = store.get("problemRound");
  if (!rounds[materialId]) {
    rounds[materialId] = { round: 1, at: problemNowISO() };
    store.set("problemRound", rounds);
  }
  return rounds[materialId].round;
}

export function advanceMaterialRound(materialId) {
  const rounds = store.get("problemRound");
  const cur = rounds[materialId]?.round || 1;
  rounds[materialId] = { round: cur + 1, at: problemNowISO() };
  store.set("problemRound", rounds);
  return cur + 1;
}

export function advanceSubjectRound(subjectId) {
  const mats = problemMaterialsForSubject(subjectId).filter((m) => !m.group && (m.count || 0) > 0);
  const rounds = store.get("problemRound");
  const at = problemNowISO();
  for (const m of mats) rounds[m.id] = { round: (rounds[m.id]?.round || 1) + 1, at };
  store.set("problemRound", rounds);
  return mats.length;
}

export function setProblemStatus(key, status) {
  const { materialId } = parseProblemKey(key);
  const m = findProblemMaterial(materialId);
  if (!m || m.group) return null;
  const round = ensureProblemRound(materialId);
  const prog = store.get("problemProgress");
  if (!status) delete prog[key];
  else prog[key] = { status, round, lastAt: problemNowISO() };
  store.set("problemProgress", prog);
  return prog[key] || null;
}

export function problemStatusOf(key) {
  return store.get("problemProgress")[key] || null;
}

export function cycleProblemStatus(key) {
  const cur = problemStatusOf(key)?.status || null;
  const idx = PROBLEM_STATUS_CYCLE.indexOf(cur);
  const next = PROBLEM_STATUS_CYCLE[(idx + 1) % PROBLEM_STATUS_CYCLE.length];
  return setProblemStatus(key, next);
}

function cellsForMaterials(materials) {
  const prog = store.get("problemProgress");
  const files = store.get("problemFiles");
  const cells = [];
  for (const m of materials) {
    if (!m || m.group) continue;
    const count = Math.max(0, m.count || 0);
    for (let f = 1; f <= count; f++) {
      const n = overrideProblems(m, files, f);
      for (let p = 1; p <= n; p++) {
        const key = problemKey(m.id, f, p);
        cells.push({ materialId: m.id, fileNo: f, problemNo: p, key, progress: prog[key] || null });
      }
    }
  }
  return cells;
}

function matchesProblemFilter(progress, round, mode) {
  switch (mode) {
    case "review":
      return progress?.status === "unsure" || progress?.status === "fail";
    case "round":
      return !progress || progress.round < round;
    case "fail":
      return progress?.status === "fail";
    case "unsure":
      return progress?.status === "unsure";
    case "ok":
      return progress?.status === "ok";
    default:
      return true;
  }
}

export function filterProblemKeys({ subjectId = null, materialId = null, mode = "all" } = {}) {
  const materials = materialId
    ? [findProblemMaterial(materialId)].filter(Boolean)
    : problemMaterialsForSubject(subjectId);
  const rounds = store.get("problemRound");
  const out = [];
  for (const cell of cellsForMaterials(materials)) {
    const round = rounds[cell.materialId]?.round || 1;
    if (matchesProblemFilter(cell.progress, round, mode)) out.push(cell);
  }
  return out;
}

function countCells(cells) {
  const c = { total: 0, ok: 0, unsure: 0, fail: 0, todo: 0, reviewed: 0 };
  for (const cell of cells) {
    c.total++;
    const st = cell.progress?.status;
    if (st === "ok") c.ok++;
    else if (st === "unsure") c.unsure++;
    else if (st === "fail") c.fail++;
    else c.todo++;
    if (st) c.reviewed++;
  }
  return c;
}

export function materialProblemStats(materialId) {
  const m = findProblemMaterial(materialId);
  if (!m) {
    return { total: 0, ok: 0, unsure: 0, fail: 0, todo: 0, reviewed: 0, round: 1, thisRound: 0, roundRatio: 0, fileCount: 0 };
  }
  const cells = cellsForMaterials([m]);
  const counts = countCells(cells);
  const round = materialRoundOf(materialId);
  let thisRound = 0;
  let roundOk = 0;
  let roundUnsure = 0;
  let roundFail = 0;
  for (const cell of cells) {
    if (cell.progress?.round !== round) continue;
    thisRound++;
    if (cell.progress.status === "ok") roundOk++;
    else if (cell.progress.status === "unsure") roundUnsure++;
    else if (cell.progress.status === "fail") roundFail++;
  }
  return {
    ...counts,
    round,
    thisRound,
    roundOk,
    roundUnsure,
    roundFail,
    roundRatio: counts.total ? thisRound / counts.total : 0,
    fileCount: Math.max(0, m.count || 0),
  };
}

export function subjectProblemStats(subjectId) {
  const mats = problemMaterialsForSubject(subjectId).filter((m) => !m.group);
  const cells = cellsForMaterials(mats);
  const counts = countCells(cells);
  return { ...counts, materials: mats.length };
}

export function problemFileAggregates(materialId) {
  const m = findProblemMaterial(materialId);
  const out = {};
  if (!m || m.group) return out;
  const prog = store.get("problemProgress");
  const files = store.get("problemFiles");
  const rounds = store.get("problemRound");
  const round = rounds[m.id]?.round || 1;
  for (let f = 1; f <= Math.max(0, m.count || 0); f++) {
    const n = overrideProblems(m, files, f);
    const c = { total: n, ok: 0, unsure: 0, fail: 0, todo: 0, thisRound: 0 };
    for (let p = 1; p <= n; p++) {
      const pr = prog[problemKey(m.id, f, p)];
      const st = pr?.status;
      if (st === "ok") c.ok++;
      else if (st === "unsure") c.unsure++;
      else if (st === "fail") c.fail++;
      else c.todo++;
      if (pr?.round === round) c.thisRound++;
    }
    let agg = "empty";
    if (n > 0) {
      if (c.fail) agg = "fail";
      else if (c.unsure) agg = "unsure";
      else if (c.todo === 0) agg = "ok";
      else if (c.todo === n) agg = "todo";
      else agg = "partial";
    }
    c.agg = agg;
    c.ratio = n ? c.thisRound / n : 0;
    out[f] = c;
  }
  return out;
}

export function buildProblemQueue({ subjectId = null, materialId = null, mode = "review" } = {}) {
  return shuffleInPlace(filterProblemKeys({ subjectId, materialId, mode }));
}

export function problemContext(key) {
  const { materialId, fileNo, problemNo } = parseProblemKey(key);
  const material = findProblemMaterial(materialId);
  const subject = material ? ensureCurriculum().find((s) => s.id === material.subjectId) : null;
  const parent = material?.parentId ? findProblemMaterial(material.parentId) : null;
  return {
    material,
    subject,
    parent,
    materialId,
    fileNo,
    problemNo,
    unit: materialUnit(material),
    fileName: material ? problemFileName(materialId, fileNo) : "",
  };
}

/* ---------- 実績 ---------- */

export const ACHIEVEMENTS = [
  { code: "first_session", icon: "🎯", name: "最初のクエスト", desc: "学習を1回記録する" },
  { code: "streak_3", icon: "🔥", name: "3日連続の戦果", desc: "3日連続でログインする" },
  { code: "streak_7", icon: "⚡", name: "週間コンボ", desc: "7日連続でログインする" },
  { code: "streak_30", icon: "🌋", name: "月間の猛者", desc: "30日連続でログインする" },
  { code: "hours_10", icon: "📚", name: "十時間の積み重ね", desc: "累計10時間の学習" },
  { code: "hours_50", icon: "🏯", name: "五十時間の城", desc: "累計50時間の学習" },
  { code: "hours_300", icon: "🏰", name: "三百時間の王城", desc: "累計300時間の学習" },
  { code: "rank_10", icon: "🎖️", name: "ランク10到達", desc: "冒険ランク10になる" },
  { code: "subject_master", icon: "🌈", name: "一科目制覇", desc: "ある科目の単元を全て制覇する" },
  { code: "all_units", icon: "👑", name: "全科目制覇", desc: "全単元を制覇する" },
  { code: "daily_all", icon: "🌟", name: "デイリー完遂", desc: "デイリークエストを全部達成する" },
  { code: "exam_pass", icon: "📝", name: "合格圏の記録", desc: "模試で70%以上を記録する" },
  { code: "gacha_10", icon: "🎰", name: "祈りの手", desc: "ガチャを10回分引く" },
  { code: "words_30", icon: "📇", name: "単語の達人", desc: "単語カードを30枚登録する" },
];

function achievementCondition(code) {
  const progress = store.get("progress");
  const curriculum = ensureCurriculum();
  switch (code) {
    case "first_session":
      return store.get("sessions").length >= 1;
    case "streak_3":
      return (store.get("streak").current || 0) >= 3;
    case "streak_7":
      return (store.get("streak").current || 0) >= 7;
    case "streak_30":
      return (store.get("streak").current || 0) >= 30;
    case "hours_10":
      return totalMinutes() >= 600;
    case "hours_50":
      return totalMinutes() >= 3000;
    case "hours_300":
      return totalMinutes() >= 18000;
    case "rank_10":
      return rankInfo().rank >= 10;
    case "subject_master":
      return curriculum.some((s) => s.units.length > 0 && s.units.every((u) => progress[u.id] === "done"));
    case "all_units": {
      const units = allUnits(curriculum);
      return units.length > 0 && units.every(({ unit }) => progress[unit.id] === "done");
    }
    case "daily_all":
      return !!store.get("daily")?.allDone;
    case "exam_pass":
      return store.get("exams").some((e) => examRatio(e) >= 0.7);
    case "gacha_10":
      return totalPulls() >= 10;
    case "words_30":
      return store.get("words").length >= 30;
    default:
      return false;
  }
}

export function checkAchievements() {
  const unlocked = store.get("achievements");
  const newly = [];
  for (const a of ACHIEVEMENTS) {
    if (!unlocked[a.code] && achievementCondition(a.code)) {
      unlocked[a.code] = new Date().toISOString();
      newly.push(a);
    }
  }
  if (newly.length) store.set("achievements", unlocked);
  return newly;
}

/* ---------- 模試 ---------- */

export function examRatio(exam) {
  const items = Array.isArray(exam?.items) ? exam.items : [];
  const got = items.reduce((s, i) => s + (Number(i.got) || 0), 0);
  const max = items.reduce((s, i) => s + (Number(i.max) || 0), 0);
  return max ? got / max : 0;
}

export function examTotal(exam) {
  const items = Array.isArray(exam?.items) ? exam.items : [];
  return {
    got: items.reduce((s, i) => s + (Number(i.got) || 0), 0),
    max: items.reduce((s, i) => s + (Number(i.max) || 0), 0),
  };
}

/* ---------- 試験日カウントダウン ---------- */

export function examCountdown() {
  const { examDate, examLabel } = store.get("settings");
  if (!examDate) return null;
  const days = daysBetween(todayKey(), examDate);
  return { examDate, examLabel, days: Math.max(0, days), past: days < 0 };
}

/* ---------- 週間集計 ---------- */

export function weeklyMinutes() {
  const sessions = store.get("sessions");
  const out = [];
  for (let i = 6; i >= 0; i--) {
    const key = dateKeyOffset(todayKey(), -i);
    const minutes = sessions
      .filter((s) => todayKey(new Date(s.start)) === key)
      .reduce((sum, s) => sum + (s.minutes || 0), 0);
    out.push({ date: key, minutes, label: "日月火水木金土"[new Date(key + "T00:00:00").getDay()] });
  }
  return out;
}

export function heatmapDays(days) {
  const sessions = store.get("sessions");
  const totals = new Map();
  for (const s of sessions) {
    const key = todayKey(new Date(s.start));
    totals.set(key, (totals.get(key) || 0) + (s.minutes || 0));
  }
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = dateKeyOffset(todayKey(), -i);
    out.push({ date: key, minutes: totals.get(key) || 0 });
  }
  return out;
}
