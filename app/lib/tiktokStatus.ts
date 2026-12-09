// TikTokの「投稿の処理状況」を扱う共通部品。
// 予約投稿（run-schedule）と、今後のスプレッドシート連携から使う。

export type PublishState =
  | { kind: "complete"; postIds: string[] }
  | { kind: "failed"; reason: string | null }
  | { kind: "processing"; status: string }
  | { kind: "error"; code: string; message: string };

// TikTokの投稿IDは19桁の整数で、JavaScriptの数値では下の桁が狂う。
// 受け取った文章のうち ID の並びだけを、数値になる前に文字列へ直してから読み込む。
function parseSafe(text: string): any {
  const fixed = text.replace(
    /("publicaly_available_post_id"\s*:\s*)\[([^\]]*)\]/,
    (_m, head: string, inner: string) => {
      const ids = inner
        .split(",")
        .map((s) => s.trim().replace(/"/g, ""))
        .filter(Boolean)
        .map((s) => `"${s}"`);
      return `${head}[${ids.join(",")}]`;
    }
  );
  return JSON.parse(fixed);
}

// 投稿IDで、TikTokに「処理は終わったか」を問い合わせる。
export async function fetchPublishState(token: string, publishId: string): Promise<PublishState> {
  let res: Response;
  try {
    res = await fetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({ publish_id: publishId }),
    });
  } catch (e) {
    return { kind: "error", code: "network", message: e instanceof Error ? e.message : String(e) };
  }

  let body: any;
  try {
    body = parseSafe(await res.text());
  } catch {
    return { kind: "error", code: "bad_response", message: `TikTokの応答を読めませんでした (${res.status})` };
  }

  if (body.error && body.error.code !== "ok") {
    return { kind: "error", code: String(body.error.code), message: String(body.error.message || "") };
  }

  const status = String(body.data?.status ?? "UNKNOWN");
  if (status === "PUBLISH_COMPLETE") {
    const ids = (body.data?.publicaly_available_post_id ?? []).map((x: unknown) => String(x));
    return { kind: "complete", postIds: ids };
  }
  if (status === "FAILED") {
    return { kind: "failed", reason: body.data?.fail_reason ? String(body.data.fail_reason) : null };
  }
  return { kind: "processing", status };
}

// 公開された投稿のリンク（share_url）を調べる。TikTokのIDから、@名前つきの正しいURLが得られる。
// 取れない場合（審査中・非公開など）は null。
export async function fetchShareUrl(token: string, videoId: string): Promise<string | null> {
  try {
    const res = await fetch("https://open.tiktokapis.com/v2/video/query/?fields=id,share_url", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filters: { video_ids: [videoId] } }),
    });
    const body = await res.json().catch(() => null);
    const v = body?.data?.videos?.[0];
    return v?.share_url ? String(v.share_url) : null;
  } catch {
    return null;
  }
}

// 失敗の理由を、利用者に伝わる日本語にする。
// retry=true は、TikTok側の一時的な問題で、時間をおけば成功する可能性があるもの。
export function failInfo(reason: string | null): { message: string; retry: boolean } {
  switch (reason) {
    case "file_format_check_failed":
      return { message: "動画の形式がTikTokに対応していません。MP4・MOV・WebMで書き出してください。", retry: false };
    case "duration_check_failed":
      return { message: "動画の長さが、このアカウントで投稿できる範囲を超えています。", retry: false };
    case "frame_rate_check_failed":
      return { message: "動画のフレームレートがTikTokに対応していません（23〜60fpsにしてください）。", retry: false };
    case "picture_size_check_failed":
      return { message: "画像のサイズがTikTokに対応していません。", retry: false };
    case "internal":
      return { message: "TikTok側で一時的な問題が起きました。", retry: true };
    case "video_pull_failed":
    case "photo_pull_failed":
      return { message: "TikTokが素材を取り込めませんでした。", retry: true };
    case "publish_cancelled":
      return { message: "投稿の処理が取り消されました。", retry: false };
    case "auth_removed":
      return { message: "アカウントの連携が外されました。Postonで再ログインしてください。", retry: false };
    case "spam_risk_too_many_posts":
      return {
        message: "24時間以内の投稿数が多すぎるため、TikTokが投稿を止めました。時間をおいて、TikTokアプリから投稿してください。",
        retry: false,
      };
    case "spam_risk_user_banned_from_posting":
      return { message: "このアカウントは、TikTokにより投稿が制限されています。", retry: false };
    case "spam_risk_text":
      return { message: "投稿文がTikTokのスパム判定を受けました。文面を変えて出し直してください。", retry: false };
    case "spam_risk":
      return { message: "TikTokが、この投稿をリスクありと判定しました。", retry: false };
    default:
      return { message: `TikTokが投稿を完了できませんでした（理由: ${reason ?? "不明"}）。`, retry: false };
  }
}
