import { zonedToUTC, type TzKey } from "./tzCore";

// スプレッドシートの1行ぶんの入力を検査して、予約に登録できる形に直す。
// 画面や通信から切り離した純粋な処理にしてあり、単体で試験できる。

const DAY = 24 * 60 * 60 * 1000;

// シートの公開範囲の表記 → TikTokの値
export const PRIVACY_MAP: Record<string, string> = {
  全員: "PUBLIC_TO_EVERYONE",
  フォロワー: "FOLLOWER_OF_CREATOR",
  相互フォロー: "MUTUAL_FOLLOW_FRIENDS",
  自分のみ: "SELF_ONLY",
};

// 保管場所に置いた素材の場所。/api/sheet/upload-url が発行したものだけを受け付ける
const VIDEO_PATH = /^[0-9]+-[0-9a-f]+\.(mp4|mov|m4v)$/;
const PHOTO_PATH = /^raw\/[0-9]+-[0-9a-f]+\.(jpg|jpeg|png|webp|heic)$/;
const REF = /^[A-Za-z0-9:_.\-]{1,200}$/;

export const MAX_PHOTOS = 35;
const MAX_VIDEO_TEXT = 2200; // 動画のキャプション
const MAX_PHOTO_TITLE = 90;
const MAX_PHOTO_TEXT = 4000;

export interface SheetPostValue {
  ref: string;
  account: string;
  run_at: string; // UTC（ISO）
  immediate: boolean; // すぐ投稿するか
  title: string;
  description: string;
  privacy_level: string;
  disable_comment: boolean;
  brand_content_toggle: boolean;
  brand_organic_toggle: boolean;
  media_type: "VIDEO" | "PHOTO";
  video_path: string | null;
  video_size: number | null;
  photo_paths: string[] | null;
}

export type SheetPostResult = { ok: true; value: SheetPostValue } | { ok: false; error: string };

const bad = (error: string): SheetPostResult => ({ ok: false, error });

// "2026-12-15 18:00" 形式（シートに書かれた時刻そのまま）を、指定の時間帯でのUTCに直す
function parseLocal(text: string, tz: TzKey): { ms: number } | { error: string } {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{2})$/.exec(text.trim());
  const fmt = "投稿日時の形式が正しくありません（例: 2026/12/15 18:00）";
  if (!m) return { error: fmt };
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) {
    return { error: fmt };
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  const iso = zonedToUTC(`${y}-${pad(mo)}-${pad(d)}`, `${pad(h)}:${pad(mi)}`, tz);
  return { ms: new Date(iso).getTime() };
}

export function validateSheetPost(b: any, now: number = Date.now()): SheetPostResult {
  if (!b || typeof b !== "object") return bad("リクエストの形式が正しくありません");

  const ref = String(b.ref ?? "");
  if (!REF.test(ref)) return bad("行の識別番号（ref）が正しくありません");

  const account = String(b.account ?? "").trim();
  if (!account) return bad("アカウントを選んでください");

  const tz: TzKey | null = b.tz === "JST" ? "JST" : b.tz === "LA" ? "LA" : null;
  if (!tz) return bad("時間帯の設定が正しくありません（日本時間／LA時間）");

  // --- 素材 ---
  const mediaType = String(b.media?.type ?? "").toUpperCase();
  const paths: string[] = Array.isArray(b.media?.paths) ? b.media.paths.map(String) : [];
  let media_type: "VIDEO" | "PHOTO";
  let video_path: string | null = null;
  let photo_paths: string[] | null = null;
  if (mediaType === "VIDEO") {
    if (paths.length !== 1 || !VIDEO_PATH.test(paths[0])) return bad("動画は1つだけ指定してください");
    media_type = "VIDEO";
    video_path = paths[0];
  } else if (mediaType === "PHOTO") {
    if (paths.length < 1) return bad("写真が指定されていません");
    if (paths.length > MAX_PHOTOS) return bad(`写真は${MAX_PHOTOS}枚までです`);
    if (!paths.every((p) => PHOTO_PATH.test(p))) return bad("写真の保存先が正しくありません");
    media_type = "PHOTO";
    photo_paths = paths;
  } else {
    return bad("素材の種類が判別できません（動画か写真のリンクを入れてください）");
  }
  const size = Number(b.media?.size);
  const video_size = media_type === "VIDEO" && Number.isFinite(size) && size > 0 ? Math.round(size) : null;

  // --- 投稿文 ---
  const text = String(b.text ?? "").trim();
  if (!text) return bad("投稿文を入力してください");
  const limit = media_type === "VIDEO" ? MAX_VIDEO_TEXT : MAX_PHOTO_TEXT;
  if (text.length > limit) return bad(`投稿文が長すぎます（${limit}文字まで。現在${text.length}文字）`);

  // --- 公開範囲 ---
  const privacy_level = PRIVACY_MAP[String(b.privacy ?? "").trim()];
  if (!privacy_level) return bad("公開範囲を選んでください（全員／フォロワー／相互フォロー／自分のみ）");

  // --- 商用コンテンツ ---
  const commercial = String(b.commercial ?? "").trim();
  if (commercial && commercial !== "自社の宣伝" && commercial !== "第三者の宣伝") {
    return bad("商用コンテンツは「自社の宣伝」「第三者の宣伝」のどちらか、または空欄にしてください");
  }
  const brand_content_toggle = commercial === "第三者の宣伝";
  const brand_organic_toggle = commercial === "自社の宣伝";
  if (brand_content_toggle && privacy_level === "SELF_ONLY") {
    return bad("「第三者の宣伝」は、公開範囲を「自分のみ」にできません（TikTokの決まりです）");
  }

  // --- 投稿日時 ---
  let run_ms = now;
  let immediate = true;
  const local = String(b.run_at_local ?? "").trim();
  if (local) {
    const parsed = parseLocal(local, tz);
    if ("error" in parsed) return bad(parsed.error);
    if (parsed.ms < now - DAY) return bad("投稿日時が1日以上前です。日時を直すか、空欄にしてください");
    if (parsed.ms > now + 366 * DAY) return bad("投稿日時が先すぎます（1年以内にしてください）");
    // 1日以内の過去は、すぐ投稿する。未来はその時刻に投稿する
    if (parsed.ms > now) {
      run_ms = parsed.ms;
      immediate = false;
    }
  }

  return {
    ok: true,
    value: {
      ref,
      account,
      run_at: new Date(run_ms).toISOString(),
      immediate,
      // 動画はキャプション。写真は先頭90文字をタイトル、全文を説明にする
      title: media_type === "VIDEO" ? text : text.replace(/\s+/g, " ").slice(0, MAX_PHOTO_TITLE),
      description: media_type === "PHOTO" ? text : "",
      privacy_level,
      disable_comment: b.allow_comment !== true, // 許可と書かれたときだけコメントを許可（初期値は不許可）
      brand_content_toggle,
      brand_organic_toggle,
      media_type,
      video_path,
      video_size,
      photo_paths,
    },
  };
}

// 表の「状態」列に書く表記
export function sheetStatusLabel(status: string): string {
  switch (status) {
    case "予約":
      return "予約済み";
    case "処理中":
      return "処理中";
    case "投稿済み":
      return "投稿済み";
    case "失敗":
      return "エラー";
    default:
      return status;
  }
}
