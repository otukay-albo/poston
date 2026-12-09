import { NextRequest, NextResponse } from "next/server";

// 投稿の処理状況をTikTokに問い合わせる。
// 写真投稿はTikTokが画像を取りに来る方式のため、受付の時点では成否が分からない。
// 受付後にこの窓口で「完了したか／失敗したか」を確かめる。
export async function POST(req: NextRequest) {
  const { access_token, publish_id } = await req.json().catch(() => ({}));
  if (!access_token || !publish_id) {
    return NextResponse.json({ error: "access_token と publish_id は必須です" }, { status: 400 });
  }

  const res = await fetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access_token}`,
      "Content-Type": "application/json; charset=UTF-8",
    },
    body: JSON.stringify({ publish_id }),
  });
  const data = await res.json().catch(() => ({}));

  if (data.error && data.error.code !== "ok") {
    return NextResponse.json({ error: data.error.message || "状況を確認できませんでした", code: data.error.code }, { status: 400 });
  }

  // status: PROCESSING_DOWNLOAD（取り込み中）/ PUBLISH_COMPLETE（完了）/ FAILED（失敗）など
  return NextResponse.json({
    status: data.data?.status ?? "UNKNOWN",
    fail_reason: data.data?.fail_reason ?? null,
  });
}
