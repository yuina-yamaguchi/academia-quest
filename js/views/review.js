import { store } from "../store.js";
import * as game from "../game.js";

// 画面再描画をまたいで維持する状態
let selectedSubject = "subj-finance-calc";
let filter = "all";
const openFiles = new Set(); // `${materialId}|${fileNo}`
let editing = null; // { mode:"add" } | { mode:"edit", id }
let session = null; // { queue, idx, results, done, earned, mode, subjectId }

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const BULK_STATUS_WORDS = [
  { re: /^(ok|o|○|◯|〇|まる|解けた|できた)$/i, status: "ok" },
  { re: /^(unsure|△|迷った|あいまい|微妙)$/i, status: "unsure" },
  { re: /^(fail|x|×|✕|✖|ばつ|解けなかった|できなかった|ng)$/i, status: "fail" },
];

function parseBulkToken(token) {
  const t = String(token)
    .trim()
    .replace(/^[\s:：・,、。.()（）[\]【】「」『』]+|[\s:：・,、。.()（）[\]【】「」『』]+$/g, "");
  if (!t) return null;
  for (const { re, status } of BULK_STATUS_WORDS) {
    if (re.test(t)) return status;
  }
  return null;
}

// 「1○ 2△ 4-6×」「7 解けなかった」のようなテキストを問題番号と状態へ変換
export function parseBulkStatuses(text) {
  const entries = [];
  const errors = [];
  const seen = new Set();
  const re = /(\d+)(?:\s*[-−–—〜～]\s*(\d+))?\s*([^\s\d]+)/g;
  const src = String(text || "");
  let m;
  while ((m = re.exec(src))) {
    const status = parseBulkToken(m[3]);
    if (!status) continue;
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    if (!Number.isInteger(from) || from < 1) {
      errors.push(`問題番号 ${m[1]} は1以上で入力してください`);
      continue;
    }
    const a = Math.min(from, to);
    const b = Math.max(from, to);
    if (b - a > 99) {
      errors.push(`「${m[0]}」の範囲が広すぎます`);
      continue;
    }
    for (let p = a; p <= b; p++) {
      if (p > 99) {
        errors.push(`問題番号 ${p} は99以下にしてください`);
        break;
      }
      if (!seen.has(p)) {
        seen.add(p);
        entries.push({ problemNo: p, status });
      }
    }
  }
  return { entries, errors };
}

function fileShortLabel(m, f) {
  const unit = game.materialUnit(m);
  if (unit === "章") return `第${f}章`;
  if (unit === "巻") return `第${f}巻`;
  return `第${f}回`;
}

function fileFullLabel(m, f) {
  const name = game.problemFileName(m.id, f);
  const base = fileShortLabel(m, f);
  return name ? `${base} ${name}` : base;
}

function legendMarkup() {
  return `
    <div class="review-legend">
      <span class="lg"><i class="sw s-todo"></i>未着手</span>
      <span class="lg"><i class="sw s-ok"></i>○ 解けた</span>
      <span class="lg"><i class="sw s-unsure"></i>△ 迷った</span>
      <span class="lg"><i class="sw s-fail"></i>× 解けなかった</span>
      <span class="lg"><i class="sw s-stale"></i>前周のまま</span>
    </div>`;
}

function fileCell(m, f, agg, matchCount = null) {
  const lvl = Math.round((agg?.ratio || 0) * 3);
  const mark =
    agg?.agg === "fail"
      ? '<span class="fc-mark m-fail">×</span>'
      : agg?.agg === "unsure"
      ? '<span class="fc-mark m-unsure">△</span>'
      : agg?.agg === "ok"
      ? '<span class="fc-mark m-ok">○</span>'
      : "";
  const count = matchCount != null ? matchCount : agg && agg.total ? agg.total : 0;
  const cnt = count ? `<span class="fc-count">${count}</span>` : "";
  const titleCount = matchCount != null ? ` / 該当${matchCount}問` : agg ? ` / ${agg.total}問` : "";
  const open = openFiles.has(`${m.id}|${f}`);
  return `<button class="file-cell fp-${lvl}${open ? " open" : ""}" data-action="file-toggle" data-material-id="${m.id}" data-file="${f}" title="${fileShortLabel(m, f)}${titleCount}">${f}${cnt}${mark}</button>`;
}

function problemCell(materialId, fileNo, problemNo, prog, round) {
  const key = game.problemKey(materialId, fileNo, problemNo);
  const pr = prog[key];
  const st = pr?.status || "todo";
  const stale = !!pr && pr.round < round;
  const meta = game.PROBLEM_STATUS[st];
  return `<button class="prob-btn p-${st}${stale ? " stale" : ""}" data-action="problem-cycle" data-key="${key}" title="No.${problemNo} ${meta ? meta.label : "未着手"}${stale ? "（前周）" : ""}"><span class="prob-no">${problemNo}</span>${
    meta ? `<span class="pm">${meta.mark}</span>` : ""
  }</button>`;
}

function filePanel(m, f) {
  const prog = store.get("problemProgress");
  const round = game.materialRoundOf(m.id);
  const isChapter = game.materialUnit(m) === "章";
  const name = isChapter ? game.problemFileName(m.id, f) : "";
  const total = game.problemFileProblems(m.id, f);
  let nos;
  if (filter === "all") {
    nos = Array.from({ length: total }, (_, i) => i + 1);
  } else {
    nos = game
      .filterProblemKeys({ materialId: m.id, mode: filter })
      .filter((c) => c.fileNo === f)
      .map((c) => c.problemNo)
      .sort((a, b) => a - b);
  }
  return `
    <div class="file-panel">
      <div class="file-panel-head">
        <b>${fileShortLabel(m, f)}${name ? ` ${esc(name)}` : ""}</b>
        ${
          isChapter
            ? `<input class="chapter-name" type="text" maxlength="40" value="${esc(name)}" placeholder="章名（任意）" data-file-name="${m.id}" data-file="${f}" />`
            : ""
        }
        <label class="mini">問題数 <input type="number" min="0" max="99" value="${total}" data-file-problems="${m.id}" data-file="${f}" /></label>
        <span class="hint">${filter === "all" ? `${total}問` : `絞り込み ${nos.length}問`}</span>
      </div>
      ${
        nos.length
          ? `<div class="problem-grid">${nos.map((p) => problemCell(m.id, f, p, prog, round)).join("")}</div>`
          : `<div class="hint">問題数を設定するか、まとめて入力を使ってください</div>`
      }
      ${
        isChapter
          ? `<form class="bulk-form" data-bulk-material="${m.id}" data-bulk-file="${f}">
              <div class="bulk-head">まとめて入力 <span class="hint">例: 1○ 2△ 4-6× / 7 解けなかった</span></div>
              <textarea name="bulk" rows="3" placeholder="1○ 2△ 3×&#10;4-6×&#10;7 解けなかった"></textarea>
              <div class="bulk-actions">
                <button class="btn btn-sm btn-primary" type="submit">記録する</button>
                <span class="hint">指定した問題だけ更新し、最大番号まで問題数を自動で増やします</span>
              </div>
            </form>`
          : ""
      }
    </div>`;
}

function materialCard(m) {
  const stats = game.materialProblemStats(m.id);
  const aggs = game.problemFileAggregates(m.id);
  const total = Math.max(0, m.count || 0);
  const unit = game.materialUnit(m);
  const isChapter = unit === "章";

  let matchByFile = null;
  let matchCount = 0;
  if (filter !== "all") {
    const cells = game.filterProblemKeys({ materialId: m.id, mode: filter });
    if (!cells.length) return "";
    matchByFile = new Map();
    for (const c of cells) {
      if (!matchByFile.has(c.fileNo)) matchByFile.set(c.fileNo, 0);
      matchByFile.set(c.fileNo, matchByFile.get(c.fileNo) + 1);
    }
    matchCount = cells.length;
  }

  const fileNos = [];
  for (let f = 1; f <= total; f++) {
    if (matchByFile && !matchByFile.has(f)) continue;
    fileNos.push(f);
  }

  return `
    <div class="prob-material">
      <div class="prob-mat-head">
        <span class="prob-mat-name">${esc(m.name)}</span>
        <span class="round-badge">第${stats.round}周</span>
        <span class="hint">${total}${unit} ・ ${stats.total}問${filter !== "all" ? ` ・ 絞り込み${matchCount}` : ""}</span>
        <span class="prob-mat-actions">
          <button class="icon-btn" data-action="material-move" data-material-id="${m.id}" data-dir="-1" title="上へ">▲</button>
          <button class="icon-btn" data-action="material-move" data-material-id="${m.id}" data-dir="1" title="下へ">▼</button>
          <button class="icon-btn" data-action="material-edit" data-material-id="${m.id}" title="編集">✎</button>
          <button class="icon-btn" data-action="material-delete" data-material-id="${m.id}" title="削除">🗑</button>
        </span>
      </div>
      <div class="prob-mat-sub">○${stats.ok} △${stats.unsure} ×${stats.fail} ・ 今周 ${stats.thisRound}/${stats.total}（○${stats.roundOk} △${stats.roundUnsure} ×${stats.roundFail}）</div>
      <div class="gauge slim" style="--gauge-color:#c9a96a;margin-top:5px"><i style="width:${(stats.roundRatio * 100).toFixed(1)}%"></i></div>
      <div class="prob-mat-controls">
        ${
          unit === "回"
            ? `<label>1回あたり <input type="number" min="0" max="99" value="${Math.max(0, m.problemsPerFile || 0)}" data-material-problems="${m.id}" /> 問</label>`
            : isChapter
            ? `<button class="btn btn-sm" data-action="material-add-chapter" data-material-id="${m.id}">＋章を追加</button>`
            : ""
        }
        <button class="btn btn-sm btn-ghost" data-action="material-next-round" data-material-id="${m.id}">次の周回へ</button>
        <button class="btn btn-sm btn-ghost" data-action="material-start" data-material-id="${m.id}">この教材を復習</button>
      </div>
      ${isChapter ? `<div class="hint" style="margin-top:6px">章を追加し、各章の問題数を設定するか、まとめて入力してください。</div>` : ""}
      ${
        total
          ? `<div class="file-grid">${fileNos.map((f) => fileCell(m, f, aggs[f], matchByFile ? matchByFile.get(f) : null)).join("")}</div>`
          : `<div class="hint" style="margin-top:8px">${isChapter ? "「＋章を追加」で章を追加してください" : "回数を設定してください"}</div>`
      }
      ${fileNos
        .filter((f) => openFiles.has(`${m.id}|${f}`))
        .map((f) => filePanel(m, f))
        .join("")}
    </div>`;
}

function renderEditor() {
  if (!editing) return "";
  const materials = game.problemMaterialsForSubject(selectedSubject);
  const item = editing.mode === "edit" ? materials.find((m) => m.id === editing.id) : null;
  if (editing.mode === "edit" && !item) {
    editing = null;
    return "";
  }
  const options = materials
    .filter((m) => !item || m.id !== item.id)
    .map((m) => `<option value="${m.id}" ${item && m.id === item.parentId ? "selected" : ""}>${esc(m.name)}</option>`)
    .join("");
  const unit = item ? game.materialUnit(item) : "回";
  const countLabel = item && item.group ? "巻数" : unit === "章" ? "章数" : unit === "巻" ? "巻数" : "回数";
  return `
    <section class="panel editor-panel">
      <div class="panel-title">${editing.mode === "add" ? "➕ 教材を追加" : "✎ 教材を編集"}</div>
      <form id="problem-material-form" data-mode="${editing.mode}" data-id="${item ? item.id : ""}">
        <div class="form-grid">
          <div class="field">
            <label>教材名</label>
            <input name="name" value="${esc(item ? item.name : "")}" placeholder="例: 過去問演習" required />
          </div>
          <div class="row3">
            <div class="field">
              <label>単位</label>
              <select name="unit">${game.PROBLEM_UNITS.map((u) => `<option value="${u}" ${u === unit ? "selected" : ""}>${u}</option>`).join("")}</select>
            </div>
            <div class="field"><label>${countLabel}</label><input type="number" name="count" min="0" max="999" value="${item ? item.count : 1}" /></div>
            ${
              unit === "回" && !(item && item.group)
                ? `<div class="field"><label>1回あたりの問題数</label><input type="number" name="problemsPerFile" min="0" max="99" value="${item ? item.problemsPerFile || 0 : 0}" /></div>`
                : ""
            }
          </div>
          ${item && item.group ? `<div class="hint">見出しグループです。問題は子教材で記録します。</div>` : ""}
          ${unit === "章" ? `<div class="hint">章ごとの問題数は各章の「問題数」またはまとめて入力で設定します。</div>` : ""}
          <div class="field">
            <label>親教材（任意）</label>
            <select name="parentId"><option value="">なし（トップ）</option>${options}</select>
          </div>
          <div class="row2">
            <button class="btn btn-primary" type="submit">保存</button>
            <button class="btn btn-ghost" type="button" data-action="material-cancel">キャンセル</button>
          </div>
        </div>
      </form>
    </section>`;
}

function renderBoard(root) {
  const curriculum = game.ensureCurriculum();
  game.ensureProblemMaterials();
  const subject = curriculum.find((s) => s.id === selectedSubject) || curriculum[0];
  if (subject.id !== selectedSubject) selectedSubject = subject.id;
  const stats = game.subjectProblemStats(selectedSubject);
  const roundCount = game.filterProblemKeys({ subjectId: selectedSubject, mode: "round" }).length;
  const counts = {
    all: stats.total,
    review: stats.unsure + stats.fail,
    round: roundCount,
    fail: stats.fail,
    unsure: stats.unsure,
    ok: stats.ok,
  };

  const materials = game.problemMaterialsForSubject(selectedSubject);
  const ids = new Set(materials.map((m) => m.id));
  const byParent = new Map();
  for (const m of materials) {
    const pid = m.parentId && ids.has(m.parentId) ? m.parentId : null;
    if (!byParent.has(pid)) byParent.set(pid, []);
    byParent.get(pid).push(m);
  }
  const seen = new Set();
  function renderNode(m) {
    if (seen.has(m.id)) return "";
    seen.add(m.id);
    const kids = (byParent.get(m.id) || []).filter((k) => !seen.has(k.id));
    const self = m.group ? "" : materialCard(m);
    const childHtml = kids.map(renderNode).join("");
    if (m.group) {
      if (!childHtml && filter !== "all") return "";
      return `<section class="prob-group">
        <div class="prob-group-head">
          <span>${esc(m.name)}</span>
          <span class="sub">${m.count || 0}${game.materialUnit(m)}</span>
          <span class="prob-mat-actions">
            <button class="icon-btn" data-action="material-move" data-material-id="${m.id}" data-dir="-1" title="上へ">▲</button>
            <button class="icon-btn" data-action="material-move" data-material-id="${m.id}" data-dir="1" title="下へ">▼</button>
            <button class="icon-btn" data-action="material-edit" data-material-id="${m.id}" title="編集">✎</button>
            <button class="icon-btn" data-action="material-delete" data-material-id="${m.id}" title="削除">🗑</button>
          </span>
        </div>
        ${childHtml}
      </section>`;
    }
    if (kids.length) {
      if (!self && !childHtml) return "";
      return `${self}<div class="prob-children">${childHtml}</div>`;
    }
    return self;
  }
  const materialsHtml = (byParent.get(null) || []).map(renderNode).join("");

  const startMode = filter === "all" ? "review" : filter;
  const startCount = counts[startMode] || 0;
  const filterLabel = (game.PROBLEM_FILTERS.find((f) => f.id === filter) || {}).label || "";
  const startLabel =
    filter === "all" ? `要復習を始める（${startCount}問）` : `「${filterLabel}」を始める（${startCount}問）`;

  root.innerHTML = `
    <div class="section-head"><h2>復習</h2><span class="hint">教材をマス目で周回</span></div>

    <div class="chips">
      ${curriculum
        .map(
          (s) =>
            `<button class="chip ${s.id === selectedSubject ? "active" : ""}" data-action="review-subject" data-subject-id="${s.id}">${s.icon} ${esc(s.name)}</button>`
        )
        .join("")}
    </div>

    <section class="panel">
      <div class="panel-title">${subject.icon} ${esc(subject.name)} <span class="sub">${stats.materials}教材 ・ ${stats.total}問</span></div>
      <div class="stat-cards" style="margin-bottom:10px">
        <div class="stat-card"><div class="num">${stats.total}</div><div class="cap">総問題数</div></div>
        <div class="stat-card"><div class="num" style="color:var(--ok)">${stats.ok}</div><div class="cap">○ 解けた</div></div>
        <div class="stat-card"><div class="num" style="color:#c08a2c">${stats.unsure}</div><div class="cap">△ 迷った</div></div>
        <div class="stat-card"><div class="num" style="color:var(--danger)">${stats.fail}</div><div class="cap">× 解けなかった</div></div>
      </div>
      ${legendMarkup()}
      <div class="hint" style="margin-top:6px">問題マスをタップすると ○ → △ → × → 未着手 の順に切り替わります。</div>
      <div class="prob-start-actions">
        <button class="btn btn-primary" data-action="problem-start" ${startCount ? "" : "disabled"}>${startLabel}</button>
        ${
          filter !== "round" && roundCount
            ? `<button class="btn" data-action="problem-start-round">今周まだを始める（${roundCount}問）</button>`
            : ""
        }
        <button class="btn btn-ghost" data-action="subject-next-round">この科目を次の周回へ</button>
      </div>
    </section>

    <section class="panel">
      <div class="panel-title">📚 教材 <span class="sub">${materials.length}件</span></div>
      <div class="chips">
        ${game.PROBLEM_FILTERS.map(
          (f) =>
            `<button class="chip ${filter === f.id ? "active" : ""}" data-action="review-filter" data-filter="${f.id}">${f.label} <b>${counts[f.id] ?? 0}</b></button>`
        ).join("")}
      </div>
      ${renderEditor()}
      <div class="prob-add-row">
        <button class="btn btn-sm" data-action="material-add">＋ 教材を追加</button>
      </div>
      <div class="prob-materials">
        ${materialsHtml || `<div class="empty">この条件の教材はありません。教材を追加するか、絞り込みを解除してください。</div>`}
      </div>
    </section>
  `;
}

function renderSession(root) {
  if (!session || session.done) return;
  const item = session.queue[session.idx];
  if (!item) return;
  const ctx = game.problemContext(item.key);
  const total = session.queue.length;
  const fileLabel =
    ctx.unit === "章"
      ? `第${ctx.fileNo}章${ctx.fileName ? ` ${ctx.fileName}` : ""}`
      : ctx.unit === "巻"
      ? `第${ctx.fileNo}巻`
      : `第${ctx.fileNo}回`;
  root.innerHTML = `
    <div class="section-head"><h2>復習セッション</h2><span class="hint">${session.idx + 1} / ${total}</span></div>
    <section class="panel">
      <div class="word-progress-bar">
        <span>${session.idx + 1} / ${total}</span>
        <div class="gauge slim" style="--gauge-color:#c9a96a"><i style="width:${(session.idx / total) * 100}%"></i></div>
      </div>
      <div class="review-card">
        <div class="rc-subject">${ctx.subject ? `${ctx.subject.icon} ${esc(ctx.subject.name)}` : ""}</div>
        <div class="rc-material">${esc(ctx.material ? ctx.material.name : "")}</div>
        <div class="rc-meta">${esc(fileLabel)} ・ No.${ctx.problemNo}</div>
      </div>
      <div class="prob-answer-actions">
        <button class="btn btn-ok" data-action="problem-answer" data-key="${item.key}" data-status="ok">○ 解けた</button>
        <button class="btn btn-unsure" data-action="problem-answer" data-key="${item.key}" data-status="unsure">△ 迷った</button>
        <button class="btn btn-fail" data-action="problem-answer" data-key="${item.key}" data-status="fail">× 解けなかった</button>
      </div>
      <div class="session-subactions">
        <button class="btn btn-ghost btn-sm" data-action="problem-skip">スキップ</button>
        <button class="btn btn-ghost btn-sm" data-action="problem-abort">中断する</button>
      </div>
    </section>
    ${legendMarkup()}
  `;
}

function renderSummary(root) {
  const n = session.results.length;
  const ok = session.results.filter((r) => r.status === "ok").length;
  const unsure = session.results.filter((r) => r.status === "unsure").length;
  const fail = session.results.filter((r) => r.status === "fail").length;
  root.innerHTML = `
    <div class="section-head"><h2>復習セッション</h2></div>
    <section class="panel">
      <div class="review-card done">
        <div class="rc-material">🎉 周回おつかれさまでした</div>
        <div class="rc-meta">${n}問 記録（○${ok} △${unsure} ×${fail}）</div>
        <div class="hint">学習時間 ${session.earned}分として記録しました</div>
      </div>
      <div class="prob-answer-actions">
        <button class="btn btn-primary" data-action="problem-done">OK</button>
      </div>
    </section>`;
}

export function render(root) {
  if (session && session.done) renderSummary(root);
  else if (session) renderSession(root);
  else renderBoard(root);
}

function startSession(app, { mode, materialId = null }) {
  const queue = game.buildProblemQueue({ subjectId: selectedSubject, materialId, mode });
  if (!queue.length) {
    app.toast("該当する問題がありません。章を追加するか、問題数を設定してください");
    return;
  }
  session = { queue, idx: 0, results: [], done: false, earned: 0, mode, subjectId: selectedSubject };
  app.refresh();
}

function finishSession(app) {
  const n = session.results.length;
  if (n > 0) {
    const minutes = Math.max(1, Math.ceil(n / 2));
    const { newAch } = game.addSession({ minutes, manual: true, source: "problems" });
    session.earned = minutes;
    app.toast(`🧮 ${n}問の復習を記録 +${minutes}XP✨`);
    for (const a of newAch) app.toastAchievement(a);
  } else {
    session.earned = 0;
  }
  session.done = true;
}

export function onAction(action, app, dataset) {
  if (action === "review-subject") {
    selectedSubject = dataset.subjectId;
    openFiles.clear();
    editing = null;
    app.refresh();
    return;
  }

  if (action === "review-filter") {
    filter = dataset.filter;
    app.refresh();
    return;
  }

  if (action === "material-add") {
    editing = { mode: "add" };
    app.refresh(true);
    return;
  }

  if (action === "material-add-chapter") {
    const count = game.addProblemChapter(dataset.materialId);
    if (!count) return;
    openFiles.add(`${dataset.materialId}|${count}`);
    app.toast(`第${count}章を追加しました`);
    app.refresh(true);
    return;
  }

  if (action === "material-edit") {
    editing = { mode: "edit", id: dataset.materialId };
    app.refresh(true);
    return;
  }

  if (action === "material-cancel") {
    editing = null;
    app.refresh(true);
    return;
  }

  if (action === "material-delete") {
    const m = game.findProblemMaterial(dataset.materialId);
    if (!m) return;
    const hasKids = game.problemMaterialsForSubject(selectedSubject).some((x) => x.parentId === m.id);
    const msg = hasKids ? `「${m.name}」と配下の教材を削除しますか？` : `「${m.name}」を削除しますか？`;
    if (!confirm(msg)) return;
    game.deleteProblemMaterial(m.id);
    app.toast("教材を削除しました");
    app.refresh(true);
    return;
  }

  if (action === "material-move") {
    game.moveProblemMaterial(dataset.materialId, Number(dataset.dir));
    app.refresh(true);
    return;
  }

  if (action === "material-next-round") {
    const round = game.advanceMaterialRound(dataset.materialId);
    app.toast(`第${round}周に進みました`);
    app.refresh(true);
    return;
  }

  if (action === "subject-next-round") {
    if (!confirm("この科目の全教材を次の周回へ進めますか？")) return;
    game.advanceSubjectRound(selectedSubject);
    app.toast("この科目を次の周回へ進めました");
    app.refresh();
    return;
  }

  if (action === "file-toggle") {
    const key = `${dataset.materialId}|${dataset.file}`;
    if (openFiles.has(key)) openFiles.delete(key);
    else openFiles.add(key);
    app.refresh(true);
    return;
  }

  if (action === "problem-cycle") {
    game.cycleProblemStatus(dataset.key);
    app.refresh(true);
    return;
  }

  if (action === "problem-start") {
    startSession(app, { mode: filter === "all" ? "review" : filter });
    return;
  }

  if (action === "problem-start-round") {
    startSession(app, { mode: "round" });
    return;
  }

  if (action === "material-start") {
    startSession(app, { mode: filter === "all" ? "review" : filter, materialId: dataset.materialId });
    return;
  }

  if (action === "problem-answer") {
    if (!session || session.done) return;
    game.setProblemStatus(dataset.key, dataset.status);
    session.results.push({ key: dataset.key, status: dataset.status });
    session.idx += 1;
    if (session.idx >= session.queue.length) finishSession(app);
    app.refresh();
    return;
  }

  if (action === "problem-skip") {
    if (!session || session.done) return;
    session.idx += 1;
    if (session.idx >= session.queue.length) finishSession(app);
    app.refresh();
    return;
  }

  if (action === "problem-abort") {
    session = null;
    app.refresh();
    return;
  }

  if (action === "problem-done") {
    session = null;
    app.refresh();
    return;
  }
}

export function onChange(e, app) {
  const d = e.target.dataset || {};
  if (d.fileName !== undefined) {
    game.setFileName(d.fileName, Number(d.file), e.target.value);
    return;
  }
  if (d.materialProblems !== undefined) {
    const n = Number(e.target.value);
    if (!Number.isFinite(n)) return;
    game.setProblemsPerFile(d.materialProblems, n);
    app.refresh(true);
    return;
  }
  if (d.fileProblems !== undefined) {
    const n = Number(e.target.value);
    if (!Number.isFinite(n)) return;
    game.setFileProblems(d.fileProblems, Number(d.file), n);
    app.refresh(true);
  }
}

export function onSubmit(form, app) {
  if (form.dataset.bulkMaterial !== undefined) {
    const materialId = form.dataset.bulkMaterial;
    const fileNo = Number(form.dataset.bulkFile);
    const text = String(new FormData(form).get("bulk") || "");
    const parsed = parseBulkStatuses(text);
    if (parsed.errors.length) {
      app.toast(parsed.errors[0]);
      return;
    }
    if (!parsed.entries.length) {
      app.toast("読み取れる問題がありません。例: 1○ 2△ 4-6×");
      return;
    }
    const m = game.findProblemMaterial(materialId);
    const res = game.bulkSetProblemStatuses(materialId, fileNo, parsed.entries);
    if (!res.saved) {
      app.toast("記録できませんでした");
      return;
    }
    const label = m ? fileFullLabel(m, fileNo) : `第${fileNo}章`;
    app.toast(`${res.saved}問を記録しました（${label}・全${res.count}問）`);
    app.refresh(true);
    return;
  }

  if (form.id !== "problem-material-form") return;
  const fd = new FormData(form);
  const name = String(fd.get("name") || "").trim();
  const count = Number(fd.get("count") || 0);
  const unit = String(fd.get("unit") || "回");
  const problemsPerFile = unit === "回" ? Number(fd.get("problemsPerFile") || 0) : 0;
  const parentId = fd.get("parentId") || null;
  if (!name) {
    app.toast("教材名を入力してください");
    return;
  }
  if (form.dataset.mode === "add") {
    game.addProblemMaterial({ subjectId: selectedSubject, name, count, problemsPerFile, parentId, unit });
    app.toast(`📚 「${name}」を追加しました`);
  } else {
    game.updateProblemMaterial(form.dataset.id, { name, count, problemsPerFile, parentId, unit });
    app.toast("教材を更新しました");
  }
  editing = null;
  app.refresh(true);
}
