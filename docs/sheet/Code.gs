/**
 * Poston スプレッドシート連携（Google Apps Script）
 *
 * このシートに「投稿文」と「素材（動画・写真）のリンク」を書くだけで、
 * 5分おきにPostonへ送られ、TikTokに自動投稿される。結果は同じ行に書き戻される。
 *
 * 使い方は docs/SHEET_SETUP.md を参照。
 * 合言葉（APIキー）はこのファイルにも、シートにも書かない。
 * メニュー「Poston > APIキーを設定」で入力すると、スクリプトの保管場所にだけ保存される。
 */

// ===== 設定値 =====
const SHEET_POSTS = "投稿";
const SHEET_SETTINGS = "設定";
const HEADER_ROW = 2; // 1行目は集計、2行目が見出し、3行目から入力
const FIRST_ROW = 3;
const FORMAT_LAST_ROW = 1000; // 入力欄・書式を整える最終行
const DEFAULT_BASE_URL = "https://poston-app-five.vercel.app";

// 列の位置（A=1）
const COL = {
  DATETIME: 1, ACCOUNT: 2, TEXT: 3, MEDIA: 4, PRIVACY: 5, COMMENT: 6, COMMERCIAL: 7,
  STATUS: 8, RESULT: 9, LINK: 10, REF: 11, HASH: 12,
};
const COL_COUNT = 12;
const HEADERS = [
  "投稿日時", "アカウント", "投稿文", "素材のリンク", "公開範囲", "コメント許可", "商用コンテンツ",
  "状態", "結果", "リンク", "管理ID", "内容の識別",
];

const PRIVACY_OPTIONS = ["全員", "フォロワー", "相互フォロー", "自分のみ"];
const COMMERCIAL_OPTIONS = ["自社の宣伝", "第三者の宣伝"];
const TZ_OPTIONS = {
  "日本時間": { key: "JST", id: "Asia/Tokyo" },
  "LA時間": { key: "LA", id: "America/Los_Angeles" },
};

// 状態の表記
const ST = {
  WAIT_INPUT: "入力待ち", // 必須の項目が未入力（入力が終わるまで送らない）
  SENDING: "送信中",
  RETRY: "再試行待ち", // 通信の不調など。次回の実行でやり直す
  INPUT_ERROR: "入力エラー", // 入力を直すと、次回の実行で送り直す
  SCHEDULED: "予約済み",
  PROCESSING: "処理中",
  DONE: "投稿済み",
  ERROR: "エラー",
  CANCELLED: "取消済み",
};
// Poston側の結果をまだ待っている状態
const POLLING = [ST.SCHEDULED, ST.PROCESSING];

const MAX_FILE_BYTES = 50 * 1024 * 1024; // 保管場所の上限（Supabase無料プラン）
const MAX_PHOTOS = 35;
const RUN_BUDGET_MS = 4.5 * 60 * 1000; // Apps Scriptは1回6分まで。余裕を持って打ち切る
const MAX_ROWS_PER_RUN = 20;

// ===== メニュー =====
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Poston")
    .addItem("1. 初期設定（シートを整える）", "setupSheet")
    .addItem("2. APIキーを設定", "setApiKey")
    .addItem("3. 5分おきの自動実行を開始", "startAutoRun")
    .addSeparator()
    .addItem("今すぐ実行", "syncPosts")
    .addItem("アカウント一覧を更新", "refreshAccountsMenu")
    .addItem("自動実行を停止", "stopAutoRun")
    .addToUi();
}

// ===== 初期設定 =====
function setupSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let posts = ss.getSheetByName(SHEET_POSTS);
  if (!posts) {
    const first = ss.getSheets()[0];
    if (first && first.getLastRow() === 0 && ss.getSheets().length === 1) {
      first.setName(SHEET_POSTS);
      posts = first;
    } else {
      posts = ss.insertSheet(SHEET_POSTS, 0);
    }
  }
  let settings = ss.getSheetByName(SHEET_SETTINGS);
  if (!settings) settings = ss.insertSheet(SHEET_SETTINGS);

  setupSettingsSheet_(settings);
  setupPostsSheet_(posts, settings);
  ss.setActiveSheet(posts);
  SpreadsheetApp.getUi().alert(
    "シートを整えました。\n次は、メニューの「Poston > 2. APIキーを設定」に進んでください。"
  );
}

function setupSettingsSheet_(sh) {
  if (!sh.getRange("B1").getValue()) sh.getRange("B1").setValue("日本時間");
  if (!sh.getRange("B2").getValue()) sh.getRange("B2").setValue(DEFAULT_BASE_URL);
  sh.getRange("A1:A3").setValues([["時間帯（投稿日時の読み方）"], ["PostonのURL"], ["アカウント一覧の更新"]]).setFontWeight("bold");
  sh.getRange("B1").setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(Object.keys(TZ_OPTIONS), true).setAllowInvalid(false).build()
  );
  sh.getRange("E1").setValue("アカウント一覧（自動）").setFontWeight("bold");
  sh.getRange("A5").setValue("使い方").setFontWeight("bold");
  const guide = [
    ["投稿日時：書いた日時に投稿します。空欄ならすぐ投稿します（最長で約5〜6分）。例：2026/12/20 18:00（時刻まで書いてください）"],
    ["　上の「時間帯」で選んだ時刻として読みます。1日以内の過去の日時は、すぐ投稿します。それより前はエラーです"],
    ["アカウント：プルダウンから選びます"],
    ["投稿文：動画はキャプション。写真は先頭90文字がタイトル、全文が説明になります"],
    ["素材のリンク：Googleドライブのリンクを貼ります。動画は1つ（50MBまで）、写真は複数OK（最大35枚。改行で区切る。1つ目が表紙）"],
    ["　リンクの共有設定は「リンクを知っている全員」にしてください（動画か写真かは、自動で判別します）"],
    ["公開範囲：必ず選びます（空欄はエラーになります）"],
    ["コメント許可：「○」を選ぶとコメントを許可します。空欄は許可しません"],
    ["商用コンテンツ：宣伝の投稿のときだけ選びます。「第三者の宣伝」は「自分のみ」にできません"],
    ["状態・結果・リンク：自動で入ります。書き換えないでください"],
    ["送ったあとに内容を直しても、反映されません。直したいときは、新しい行で出し直してください"],
    ["取り消したいときは、Postonの予約カレンダーから取り消します"],
  ];
  sh.getRange(6, 1, guide.length, 1).setValues(guide).setWrap(true);
  sh.setColumnWidth(1, 520);
  sh.setColumnWidth(2, 260);
  sh.setColumnWidth(5, 220);
}

function setupPostsSheet_(sh, settings) {
  // 見出し
  sh.getRange(HEADER_ROW, 1, 1, COL_COUNT).setValues([HEADERS])
    .setFontWeight("bold").setBackground("#e8eaed").setWrap(true);
  sh.getRange(HEADER_ROW, COL.STATUS, 1, 3).setBackground("#d9d9d9"); // 自動入力の見出し
  sh.setFrozenRows(HEADER_ROW);

  // 集計（1行目）
  const S = "$H$" + FIRST_ROW + ":$H";
  sh.getRange("A1").setFormula(
    '="投稿済み "&COUNTIF(' + S + ',"投稿済み")&"　　処理中・予約済み "&(COUNTIF(' + S + ',"処理中")+COUNTIF(' + S + ',"予約済み"))&"　　エラー "&COUNTIF(' + S + ',"*エラー*")'
  ).setFontWeight("bold");

  const n = FORMAT_LAST_ROW - FIRST_ROW + 1;

  // 入力欄の書式と選択肢
  sh.getRange(FIRST_ROW, COL.DATETIME, n, 1).setNumberFormat("yyyy/mm/dd hh:mm");
  sh.getRange(FIRST_ROW, COL.ACCOUNT, n, 1).setDataValidation(
    SpreadsheetApp.newDataValidation()
      .requireValueInRange(settings.getRange("E2:E200"), true).setAllowInvalid(false).build()
  );
  sh.getRange(FIRST_ROW, COL.PRIVACY, n, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(PRIVACY_OPTIONS, true).setAllowInvalid(false).build()
  );
  sh.getRange(FIRST_ROW, COL.COMMENT, n, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(["○"], true).setAllowInvalid(false).build()
  );
  sh.getRange(FIRST_ROW, COL.COMMERCIAL, n, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(COMMERCIAL_OPTIONS, true).setAllowInvalid(false).build()
  );
  sh.getRange(FIRST_ROW, COL.TEXT, n, 2).setWrap(true).setVerticalAlignment("top");
  sh.getRange(FIRST_ROW, COL.RESULT, n, 2).setWrap(true).setVerticalAlignment("top");

  // 列の幅と、管理用の列を隠す
  const widths = [130, 120, 320, 300, 100, 90, 120, 100, 280, 200];
  widths.forEach(function (w, i) { sh.setColumnWidth(i + 1, w); });
  sh.hideColumns(COL.REF, 2);

  // 色分け（エラーは行が赤くなる）
  const all = sh.getRange(FIRST_ROW, 1, n, COL.LINK);
  const rule = function (formula, color) {
    return SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(formula).setBackground(color).setRanges([all]).build();
  };
  const r = FIRST_ROW;
  sh.setConditionalFormatRules([
    rule('=REGEXMATCH($H' + r + '&"","エラー")', "#f4c7c3"),
    rule('=$H' + r + '="再試行待ち"', "#fce5cd"),
    rule('=$H' + r + '="入力待ち"', "#fff2cc"),
    rule('=$H' + r + '="投稿済み"', "#d9ead3"),
    rule('=$H' + r + '="取消済み"', "#eeeeee"),
    rule('=OR($H' + r + '="処理中",$H' + r + '="予約済み",$H' + r + '="送信中")', "#cfe2f3"),
  ]);

  // 自動入力の列は、書き換えようとすると警告を出す
  sh.getProtections(SpreadsheetApp.ProtectionType.RANGE).forEach(function (p) {
    if (p.getDescription() === "Poston自動入力") p.remove();
  });
  sh.getRange(FIRST_ROW, COL.STATUS, n, 3).protect().setDescription("Poston自動入力").setWarningOnly(true);
}

// ===== APIキー・自動実行 =====
function setApiKey() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt(
    "APIキーの設定",
    "Postonの管理者から受け取った合言葉（SHEET_API_KEYSに入れたもの）を貼ってください。\nシートには表示されず、このスクリプトの保管場所にだけ保存されます。",
    ui.ButtonSet.OK_CANCEL
  );
  if (res.getSelectedButton() !== ui.Button.OK) return;
  const key = res.getResponseText().trim();
  if (key.length < 24) {
    ui.alert("短すぎます（24文字以上）。コピーし直してください。");
    return;
  }
  PropertiesService.getScriptProperties().setProperty("POSTON_API_KEY", key);
  // 確認のため、アカウント一覧を取りに行く
  const r = refreshAccounts_();
  ui.alert(r.ok ? "設定できました。アカウントを" + r.count + "件、読み込みました。" : "保存しましたが、接続を確認できませんでした：" + r.error);
}

function startAutoRun() {
  const exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === "syncPosts"; });
  if (!exists) ScriptApp.newTrigger("syncPosts").timeBased().everyMinutes(5).create();
  SpreadsheetApp.getUi().alert(exists ? "すでに自動実行は動いています。" : "5分おきの自動実行を開始しました。");
}

function stopAutoRun() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "syncPosts") ScriptApp.deleteTrigger(t);
  });
  SpreadsheetApp.getUi().alert("自動実行を停止しました。");
}

function refreshAccountsMenu() {
  const r = refreshAccounts_();
  SpreadsheetApp.getUi().alert(r.ok ? "アカウントを" + r.count + "件、読み込みました。" : "失敗しました：" + r.error);
}

// ===== 通信 =====
function getContext_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const settings = ss.getSheetByName(SHEET_SETTINGS);
  const tzLabel = settings ? String(settings.getRange("B1").getValue()) : "日本時間";
  const tz = TZ_OPTIONS[tzLabel] || TZ_OPTIONS["日本時間"];
  const base = (settings && String(settings.getRange("B2").getValue()).trim()) || DEFAULT_BASE_URL;
  return {
    ss: ss,
    tz: tz,
    tzLabel: tzLabel,
    base: base.replace(/\/$/, ""),
    key: PropertiesService.getScriptProperties().getProperty("POSTON_API_KEY") || "",
    ssTz: ss.getSpreadsheetTimeZone(),
  };
}

// Postonの窓口を呼ぶ。戻り値：{code, json}
function api_(ctx, path, method, body) {
  const opt = {
    method: method,
    headers: { "x-api-key": ctx.key },
    muteHttpExceptions: true,
  };
  if (body !== undefined) {
    opt.contentType = "application/json";
    opt.payload = JSON.stringify(body);
  }
  let res;
  try {
    res = UrlFetchApp.fetch(ctx.base + path, opt);
  } catch (e) {
    return { code: 0, json: { error: "通信できませんでした：" + String(e) } };
  }
  let json = {};
  try { json = JSON.parse(res.getContentText()); } catch (e) { json = { error: "応答を読めませんでした（" + res.getResponseCode() + "）" }; }
  return { code: res.getResponseCode(), json: json };
}

function refreshAccounts_() {
  const ctx = getContext_();
  if (!ctx.key) return { ok: false, error: "APIキーが未設定です" };
  const r = api_(ctx, "/api/sheet/accounts", "get");
  if (r.code !== 200) return { ok: false, error: r.json.error || ("エラー " + r.code) };
  const sh = ctx.ss.getSheetByName(SHEET_SETTINGS);
  if (!sh) return { ok: false, error: "「設定」シートがありません。先に初期設定をしてください" };
  const names = r.json.accounts || [];
  sh.getRange("E2:E200").clearContent();
  if (names.length > 0) sh.getRange(2, 5, names.length, 1).setValues(names.map(function (n) { return [n]; }));
  sh.getRange("B3").setValue(Utilities.formatDate(new Date(), ctx.ssTz, "yyyy/MM/dd HH:mm") + " に更新（" + names.length + "件）");
  return { ok: true, count: names.length };
}

// ===== 入力の読み取り・検査（通信しない部分） =====

// Googleドライブのリンクから、ファイルIDを取り出す
function extractDriveLinks_(text) {
  const parts = String(text || "").split(/[\s,、，]+/).filter(function (s) { return s; });
  const files = [], folders = [], unknown = [];
  parts.forEach(function (p) {
    let m;
    if ((m = /\/folders\/([\w-]{10,})/.exec(p))) folders.push(p);
    else if ((m = /\/file\/d\/([\w-]{10,})/.exec(p)) || (m = /[?&]id=([\w-]{10,})/.exec(p))) files.push(m[1]);
    else unknown.push(p);
  });
  return { files: files, folders: folders, unknown: unknown };
}

// セルの値を "yyyy-MM-dd HH:mm" にそろえる。空欄は ""、読めないときは null
function normalizeDateTime_(v, ssTz) {
  if (v === "" || v === null || v === undefined) return "";
  if (Object.prototype.toString.call(v) === "[object Date]") {
    if (isNaN(v.getTime())) return null;
    return Utilities.formatDate(v, ssTz, "yyyy-MM-dd HH:mm");
  }
  const s = String(v).trim().replace(/　/g, " ");
  if (!s) return "";
  const m = /^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})[ T]+(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (!m) return null;
  const p = function (n) { return ("0" + n).slice(-2); };
  return m[1] + "-" + p(m[2]) + "-" + p(m[3]) + " " + p(m[4]) + ":" + m[5];
}

// ファイルの種類から、動画か写真か・拡張子を決める
function mediaKind_(mime) {
  const v = { "video/mp4": "mp4", "video/quicktime": "mov", "video/x-m4v": "m4v" };
  const i = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic" };
  if (v[mime]) return { kind: "VIDEO", ext: v[mime] };
  if (i[mime]) return { kind: "PHOTO", ext: i[mime] };
  return null;
}

// 必須項目の不足を調べる
function missingFields_(vals) {
  const miss = [];
  if (!vals[COL.ACCOUNT - 1]) miss.push("アカウント");
  if (!String(vals[COL.TEXT - 1] || "").trim()) miss.push("投稿文");
  if (!String(vals[COL.MEDIA - 1] || "").trim()) miss.push("素材のリンク");
  if (!vals[COL.PRIVACY - 1]) miss.push("公開範囲");
  return miss;
}

function hashRow_(vals, ctx) {
  const src = [0, 1, 2, 3, 4, 5, 6].map(function (i) { return String(vals[i]); }).join("\u0001") + "\u0001" + ctx.tzLabel;
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, src);
  return bytes.map(function (b) { return ("0" + (b < 0 ? b + 256 : b).toString(16)).slice(-2); }).join("");
}

// ===== 本体：5分おきに動く =====
function syncPosts() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return; // 前回の実行がまだ動いている
  try {
    run_();
  } finally {
    lock.releaseLock();
  }
}

function run_() {
  const started = Date.now();
  const ctx = getContext_();
  const sh = ctx.ss.getSheetByName(SHEET_POSTS);
  if (!sh || !ctx.key) return; // 初期設定・APIキーの設定がまだ

  refreshAccounts_();

  const last = sh.getLastRow();
  if (last < FIRST_ROW) return;
  const count = last - FIRST_ROW + 1;
  const rows = sh.getRange(FIRST_ROW, 1, count, COL_COUNT).getValues();

  // 1) 新しい行・やり直す行を送る
  let sent = 0;
  for (let i = 0; i < rows.length; i++) {
    if (Date.now() - started > RUN_BUDGET_MS || sent >= MAX_ROWS_PER_RUN) break;
    const vals = rows[i];
    const rowNum = FIRST_ROW + i;
    const status = String(vals[COL.STATUS - 1]);
    const ref = String(vals[COL.REF - 1]);
    const anyInput = [COL.ACCOUNT, COL.TEXT, COL.MEDIA, COL.PRIVACY].some(function (c) { return String(vals[c - 1]).trim() !== ""; });
    if (!anyInput) {
      if (status === ST.WAIT_INPUT) setStatus_(sh, rowNum, "", "", "");
      continue;
    }

    if (ref && (status === ST.SENDING || status === ST.RETRY)) {
      // 途中で止まった行を、同じ管理IDでやり直す（Poston側で二重登録は防がれる）
      const r = submitRow_(ctx, sh, rowNum, vals, ref);
      sent++;
      if (r === "auth") return;
      continue;
    }
    if (ref) continue; // 送信済み。あとで結果を確認する
    if (status === ST.DONE || status === ST.ERROR || status === ST.CANCELLED) continue;

    const miss = missingFields_(vals);
    if (miss.length > 0) {
      setStatus_(sh, rowNum, ST.WAIT_INPUT, "未入力：" + miss.join("・"), "");
      continue;
    }
    const hash = hashRow_(vals, ctx);
    if (status === ST.INPUT_ERROR && String(vals[COL.HASH - 1]) === hash) continue; // 直されていない

    const newRef = ctx.ss.getId().slice(0, 8) + ":" + Utilities.getUuid();
    sh.getRange(rowNum, COL.REF).setValue(newRef);
    sh.getRange(rowNum, COL.HASH).setValue(hash);
    vals[COL.HASH - 1] = hash;
    const r = submitRow_(ctx, sh, rowNum, vals, newRef);
    sent++;
    if (r === "auth") return;
  }

  // 2) 送ったものの結果を確認する
  pollStatuses_(ctx, sh);
}

function setStatus_(sh, rowNum, status, result, link) {
  sh.getRange(rowNum, COL.STATUS, 1, 3).setValues([[status, result, link]]);
}

// 1行を送る。戻り値："ok" / "input"（入力を直す必要あり） / "retry" / "auth"（合言葉が違う）
function submitRow_(ctx, sh, rowNum, vals, ref) {
  setStatus_(sh, rowNum, ST.SENDING, "", "");
  SpreadsheetApp.flush();

  const inputError = function (msg) {
    setStatus_(sh, rowNum, ST.INPUT_ERROR, msg, "");
    sh.getRange(rowNum, COL.REF).clearContent(); // 直したら、新しい管理IDで送り直す
    return "input";
  };

  // --- リンクを読む ---
  const links = extractDriveLinks_(vals[COL.MEDIA - 1]);
  if (links.folders.length > 0) return inputError("フォルダのリンクは使えません。ファイル1つずつのリンクを貼ってください");
  if (links.unknown.length > 0) return inputError("Googleドライブのファイルのリンクではありません：" + links.unknown[0]);
  if (links.files.length === 0) return inputError("素材のリンクが読み取れません");

  // --- ファイルを確認する ---
  const files = [];
  let kind = null;
  for (let i = 0; i < links.files.length; i++) {
    let f;
    try {
      f = DriveApp.getFileById(links.files[i]);
    } catch (e) {
      return inputError("ファイルを開けません（" + (i + 1) + "つ目）。共有設定を「リンクを知っている全員」にしてください");
    }
    const mime = f.getMimeType();
    const mk = mediaKind_(mime);
    if (!mk) return inputError("対応していない形式です（" + (i + 1) + "つ目：" + mime + "）。動画はMP4・MOV、写真はJPEG・PNG・WebP・HEICです");
    if (kind && kind !== mk.kind) return inputError("動画と写真が混ざっています。どちらか一方にしてください");
    kind = mk.kind;
    const size = f.getSize();
    if (size > MAX_FILE_BYTES) {
      return inputError("ファイルが50MBを超えています（" + (i + 1) + "つ目：" + Math.round(size / 1048576) + "MB）。小さくしてください");
    }
    files.push({ file: f, mime: mime, ext: mk.ext, size: size });
  }
  if (kind === "VIDEO" && files.length !== 1) return inputError("動画は1つだけにしてください");
  if (kind === "PHOTO" && files.length > MAX_PHOTOS) return inputError("写真は" + MAX_PHOTOS + "枚までです");

  // --- 日時 ---
  const when = normalizeDateTime_(vals[COL.DATETIME - 1], ctx.ssTz);
  if (when === null) return inputError("投稿日時の形式が正しくありません（例：2026/12/20 18:00）");

  // --- アップロード ---
  const paths = [];
  for (let i = 0; i < files.length; i++) {
    const u = api_(ctx, "/api/sheet/upload-url", "post", {
      kind: kind === "VIDEO" ? "video" : "photo",
      filename: "upload." + files[i].ext,
    });
    if (u.code === 401 || u.code === 503) return fatal_(sh, rowNum, u);
    if (u.code !== 200) return retry_(sh, rowNum, "保存先を用意できませんでした：" + (u.json.error || u.code));
    let put;
    try {
      put = UrlFetchApp.fetch(u.json.signedUrl, {
        method: "put",
        contentType: files[i].mime,
        payload: files[i].file.getBlob(),
        muteHttpExceptions: true,
      });
    } catch (e) {
      return retry_(sh, rowNum, "素材を送れませんでした：" + String(e));
    }
    if (put.getResponseCode() >= 300) return retry_(sh, rowNum, "素材を送れませんでした（" + put.getResponseCode() + "）");
    paths.push(u.json.path);
  }

  // --- 登録 ---
  const res = api_(ctx, "/api/sheet/posts", "post", {
    ref: ref,
    account: String(vals[COL.ACCOUNT - 1]).trim(),
    run_at_local: when,
    tz: ctx.tz.key,
    text: String(vals[COL.TEXT - 1]),
    privacy: String(vals[COL.PRIVACY - 1]).trim(),
    allow_comment: String(vals[COL.COMMENT - 1]).trim() === "○",
    commercial: String(vals[COL.COMMERCIAL - 1]).trim(),
    media: { type: kind, paths: paths, size: files[0].size },
  });
  if (res.code === 200 && res.json.ok) {
    const j = res.json;
    const text = j.duplicate ? "登録済みです" : (j.immediate ? "すぐ投稿します" : "投稿予定：" + fmtTime_(j.run_at, ctx) + "（" + ctx.tzLabel + "）");
    setStatus_(sh, rowNum, j.status || ST.SCHEDULED, text, "");
    return "ok";
  }
  if (res.code === 400) return inputError(res.json.error || "入力を確認してください");
  if (res.code === 401 || res.code === 503) return fatal_(sh, rowNum, res);
  return retry_(sh, rowNum, res.json.error || ("エラー " + res.code));
}

function retry_(sh, rowNum, msg) {
  setStatus_(sh, rowNum, ST.RETRY, msg + "（次回、自動でやり直します）", "");
  return "retry";
}

// 合言葉の誤りやサーバーの未設定：全行に共通なので、この回は打ち切る
function fatal_(sh, rowNum, res) {
  const msg = res.code === 401 ? "合言葉（APIキー）が正しくありません。メニューから設定し直してください" : (res.json.error || "サーバーの設定が未完了です");
  setStatus_(sh, rowNum, ST.RETRY, msg, "");
  return "auth";
}

function fmtTime_(iso, ctx) {
  return Utilities.formatDate(new Date(iso), ctx.tz.id, "yyyy/MM/dd HH:mm");
}

// 送った行の結果をPostonに問い合わせて、状態・結果・リンクを書き戻す
function pollStatuses_(ctx, sh) {
  const last = sh.getLastRow();
  if (last < FIRST_ROW) return;
  const rows = sh.getRange(FIRST_ROW, 1, last - FIRST_ROW + 1, COL_COUNT).getValues();
  const targets = [];
  for (let i = 0; i < rows.length; i++) {
    const status = String(rows[i][COL.STATUS - 1]);
    const ref = String(rows[i][COL.REF - 1]);
    if (ref && POLLING.indexOf(status) >= 0) targets.push({ rowNum: FIRST_ROW + i, ref: ref, status: status });
  }
  // 公開の投稿は、TikTokの審査が済むまでリンクが分からない。投稿済みでリンクが空の、新しい30行だけ探し直す
  let linkChecks = 0;
  for (let i = rows.length - 1; i >= 0 && linkChecks < 30; i--) {
    const row = rows[i];
    if (String(row[COL.STATUS - 1]) === ST.DONE && !row[COL.LINK - 1] && String(row[COL.REF - 1]) &&
        String(row[COL.PRIVACY - 1]).trim() !== "自分のみ") {
      targets.push({ rowNum: FIRST_ROW + i, ref: String(row[COL.REF - 1]), status: ST.DONE, linkOnly: true });
      linkChecks++;
    }
  }
  for (let s = 0; s < targets.length; s += 100) {
    const batch = targets.slice(s, s + 100);
    const r = api_(ctx, "/api/sheet/status", "post", { refs: batch.map(function (t) { return t.ref; }) });
    if (r.code !== 200) return; // 通信の不調。次回に回す（状態は書き換えない）
    const byRef = {};
    (r.json.items || []).forEach(function (it) { byRef[it.ref] = it; });
    batch.forEach(function (t) {
      const it = byRef[t.ref];
      if (!it) {
        // Poston側に記録が無い＝カレンダーから取り消された（投稿済みの行は、そのままにする）
        if (!t.linkOnly) setStatus_(sh, t.rowNum, ST.CANCELLED, "Postonで取り消されました", "");
        return;
      }
      let result = it.detail || "";
      if (it.status === ST.SCHEDULED) result = "投稿予定：" + fmtTime_(it.run_at, ctx) + "（" + ctx.tzLabel + "）";
      else if (it.status === ST.PROCESSING) result = "TikTokに渡しました。結果を確認しています";
      else if (it.status === ST.DONE) result = "投稿しました：" + fmtTime_(it.posted_at || it.run_at, ctx) + "（" + ctx.tzLabel + "）";
      if (t.linkOnly) {
        if (it.url) sh.getRange(t.rowNum, COL.LINK).setValue(it.url);
        return;
      }
      if (it.status !== t.status || it.status === ST.ERROR) setStatus_(sh, t.rowNum, it.status, result, it.url || "");
    });
  }
}
