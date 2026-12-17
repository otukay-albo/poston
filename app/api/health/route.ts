import { NextResponse } from "next/server";
import { supabaseAdmin, hasServiceKey } from "@/lib/supabaseAdmin";

// 稼働確認用。秘密の値やデータは返さず、「設定されているか」「DBに届くか」だけを返す。
// テーブルをRLSで保護した後も、サーバーからは読めていることを外から確かめるために使う。
export async function GET() {
  const { error } = await supabaseAdmin
    .from("tiktok_accounts")
    .select("open_id", { count: "exact", head: true });

  // 成功の確認・写真の予約・シート連携に使う列が作成済みか
  const { error: colErr } = await supabaseAdmin
    .from("scheduled_posts")
    .select("publish_id, tiktok_post_id, tiktok_url, media_type, photo_paths, description, source, external_ref", {
      head: true,
      count: "exact",
    });

  return NextResponse.json({
    ok: !error,
    resultColumns: colErr ? "missing" : "ok", // 追加の列（結果の記録・写真予約・シート連携）があるか
    sheetKeys: (process.env.SHEET_API_KEYS || "").split(",").filter((k) => k.trim().length >= 24).length, // 有効なシート用キーの数（値は返さない）
    serverKey: hasServiceKey, // サーバー専用キーが設定されているか
    db: error ? "error" : "ok", // サーバーからDBを読めるか
  });
}
