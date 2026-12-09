import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

// 写真投稿の画像を配信する。TikTokがここへ画像を取りに来る。
// - 保管場所そのものは非公開のまま、推測できない名前のJPEGだけをこの窓口から返す
// - TikTokは転送（3xx）を無効として扱うため、必ず画像そのものを返す
// - 画像は投稿から一定時間たつと自動で削除される

const BUCKET = "scheduled-videos";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  if (!/^[A-Za-z0-9-]+\.jpg$/.test(name)) {
    return new Response("Not found", { status: 404 });
  }

  const { data, error } = await supabaseAdmin.storage.from(BUCKET).download(`photos/${name}`);
  if (error || !data) {
    return new Response("Not found", { status: 404 });
  }

  return new Response(data, {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(data.size),
      "Cache-Control": "public, max-age=3600",
    },
  });
}
