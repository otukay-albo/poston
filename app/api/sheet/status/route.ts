import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { sheetGuard } from "@/app/lib/sheetAuth";
import { sheetStatusLabel } from "@/app/lib/sheetPost";

// シートの行ごとの結果（予約済み／処理中／投稿済み／エラーと、その理由・リンク）を返す。
// シートのスクリプトが定期的に呼んで、状態・結果の列に書き戻す。
export async function POST(req: NextRequest) {
  const ng = sheetGuard(req);
  if (ng) return ng;

  const { refs } = await req.json().catch(() => ({ refs: [] }));
  if (!Array.isArray(refs) || refs.length === 0 || refs.length > 200) {
    return NextResponse.json({ error: "refs は1〜200件の配列で指定してください" }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin
    .from("scheduled_posts")
    .select("external_ref, status, error, run_at, posted_at, tiktok_url")
    .in("external_ref", refs.map(String));
  if (error) {
    const notReady = /column|external_ref|tiktok_url/i.test(error.message);
    return NextResponse.json(
      { error: notReady ? "データベースの準備が未完了です（列の追加SQLを実行してください）" : error.message },
      { status: notReady ? 503 : 500 }
    );
  }

  return NextResponse.json({
    items: (data || []).map((r) => ({
      ref: r.external_ref,
      status: sheetStatusLabel(r.status),
      detail: r.error || "",
      run_at: r.run_at,
      posted_at: r.posted_at,
      url: r.tiktok_url || "",
    })),
  });
}
