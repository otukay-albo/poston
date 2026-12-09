import { NextResponse } from "next/server";
import { supabaseAdmin, hasServiceKey } from "@/lib/supabaseAdmin";

// 稼働確認用。秘密の値やデータは返さず、「設定されているか」「DBに届くか」だけを返す。
// テーブルをRLSで保護した後も、サーバーからは読めていることを外から確かめるために使う。
export async function GET() {
  const { error } = await supabaseAdmin
    .from("tiktok_accounts")
    .select("open_id", { count: "exact", head: true });

  // 成功の確認に使う列（publish_id など）が作成済みか
  const { error: colErr } = await supabaseAdmin
    .from("scheduled_posts")
    .select("publish_id, tiktok_post_id, tiktok_url", { head: true, count: "exact" });

  return NextResponse.json({
    ok: !error,
    resultColumns: colErr ? "missing" : "ok", // 投稿結果の記録用の列があるか
    serverKey: hasServiceKey, // サーバー専用キーが設定されているか
    db: error ? "error" : "ok", // サーバーからDBを読めるか
  });
}
