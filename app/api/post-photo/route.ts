import { NextRequest, NextResponse } from "next/server";

// 写真（画像）をTikTokに投稿する。
// TikTokは写真について「公開URLからの取り込み（PULL_FROM_URL）」しか受け付けないため、
// 画像は事前に保管場所へ置き、/media/<名前> のURLをTikTokに渡して取りに来てもらう。
// そのURLの接頭辞は、TikTok開発者ポータルの「URL properties」で所有確認が済んでいる必要がある。

// 画像を配信するURLの先頭。所有確認したURLと一致させること
const MEDIA_BASE = (process.env.MEDIA_BASE_URL || "https://poston-app-five.vercel.app").replace(/\/$/, "");

const MAX_IMAGES = 35;
const MAX_TITLE = 90;
const MAX_DESCRIPTION = 4000;

// TikTokのエラーコードを、利用者が次に何をすればよいか分かる言葉にする
const 説明: Record<string, string> = {
  url_ownership_unverified:
    "画像を置くURLの所有確認が済んでいません。TikTok開発者ポータルの「URL properties」で確認を完了してください。",
  scope_not_authorized: "投稿の権限がありません。ログアウトして、もう一度ログインしてください。",
  access_token_invalid: "ログインの有効期限が切れています。もう一度ログインしてください。",
  spam_risk_too_many_posts: "短時間に投稿が多すぎるため、TikTokが受け付けませんでした。時間をおいて試してください。",
  privacy_level_option_mismatch: "選んだ公開範囲がこのアカウントでは使えません。選び直してください。",
  unaudited_client_can_only_post_to_private_accounts: "このアカウントでは公開投稿が許可されていません。",
};

export async function POST(req: NextRequest) {
  const b = await req.json().catch(() => null);
  if (!b) return NextResponse.json({ error: "リクエストの形式が正しくありません" }, { status: 400 });

  const {
    access_token, title, description, privacy_level,
    disable_comment, auto_add_music, brand_content_toggle, brand_organic_toggle, paths,
  } = b;

  if (!access_token) return NextResponse.json({ error: "ログインが必要です" }, { status: 400 });
  if (!privacy_level) return NextResponse.json({ error: "公開範囲を選択してください" }, { status: 400 });
  if (!Array.isArray(paths) || paths.length === 0) {
    return NextResponse.json({ error: "画像が選択されていません" }, { status: 400 });
  }
  if (paths.length > MAX_IMAGES) {
    return NextResponse.json({ error: `画像は${MAX_IMAGES}枚までです` }, { status: 400 });
  }
  // 自分たちが発行した保存先（photos/<名前>.jpg）だけを受け付ける
  const names: string[] = [];
  for (const p of paths) {
    const m = /^photos\/([A-Za-z0-9-]+\.jpg)$/.exec(String(p));
    if (!m) return NextResponse.json({ error: "画像の保存先が正しくありません" }, { status: 400 });
    names.push(m[1]);
  }

  const res = await fetch("https://open.tiktokapis.com/v2/post/publish/content/init/", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access_token}`,
      "Content-Type": "application/json; charset=UTF-8",
    },
    body: JSON.stringify({
      media_type: "PHOTO",
      post_mode: "DIRECT_POST",
      post_info: {
        title: String(title || "").slice(0, MAX_TITLE),
        description: String(description || "").slice(0, MAX_DESCRIPTION),
        privacy_level,
        disable_comment: !!disable_comment,
        auto_add_music: !!auto_add_music,
        brand_content_toggle: !!brand_content_toggle,
        brand_organic_toggle: !!brand_organic_toggle,
      },
      source_info: {
        source: "PULL_FROM_URL",
        photo_cover_index: 0, // 1枚目を表紙にする
        photo_images: names.map((n) => `${MEDIA_BASE}/media/${n}`),
      },
    }),
  });

  const data = await res.json().catch(() => ({}));
  console.log("TikTok photo init response:", JSON.stringify(data));

  if (data.error && data.error.code !== "ok") {
    return NextResponse.json(
      {
        error: 説明[data.error.code] || data.error.message || "TikTokが投稿を受け付けませんでした",
        code: data.error.code,
      },
      { status: 400 }
    );
  }
  if (!data.data?.publish_id) {
    return NextResponse.json({ error: `TikTokから想定外の応答がありました (${res.status})` }, { status: 502 });
  }

  return NextResponse.json({ publish_id: data.data.publish_id });
}
