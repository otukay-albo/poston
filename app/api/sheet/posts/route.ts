import { NextRequest, NextResponse, after } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { sheetGuard } from "@/app/lib/sheetAuth";
import { validateSheetPost, sheetStatusLabel } from "@/app/lib/sheetPost";

// シートの1行を、予約として登録する。
// - 日時が空欄の行はすぐ投稿する（登録の直後に、投稿の処理を起動する）
// - 同じ行（ref）を二度送っても、二重には登録しない（既にあればその状態を返す）

const DB_NOT_READY = {
  error: "データベースの準備が未完了です（列の追加SQLを実行してください）",
};

export async function POST(req: NextRequest) {
  const ng = sheetGuard(req);
  if (ng) return ng;

  const body = await req.json().catch(() => null);
  const v = validateSheetPost(body);
  if (!v.ok) return NextResponse.json({ ok: false, error: v.error }, { status: 400 });
  const p = v.value;

  // 二重登録の防止：同じ行が既にあれば、その状態を返す
  const dup = await supabaseAdmin
    .from("scheduled_posts")
    .select("status, error, run_at")
    .eq("external_ref", p.ref)
    .maybeSingle();
  if (dup.error && /column|external_ref/i.test(dup.error.message)) {
    return NextResponse.json(DB_NOT_READY, { status: 503 });
  }
  if (dup.data) {
    return NextResponse.json({
      ok: true,
      duplicate: true,
      status: sheetStatusLabel(dup.data.status),
      run_at: dup.data.run_at,
    });
  }

  // アカウントを名前から探す（同名が複数あるときは、取り違えを避けるため登録しない）
  const accs = await supabaseAdmin.from("tiktok_accounts").select("open_id, display_name, analytics_name");
  if (accs.error) return NextResponse.json({ ok: false, error: accs.error.message }, { status: 500 });
  const hit = (accs.data || []).filter(
    (a) => (a.analytics_name || a.display_name || a.open_id.slice(0, 8)) === p.account
  );
  if (hit.length === 0) {
    return NextResponse.json({ ok: false, error: `アカウント「${p.account}」が見つかりません` }, { status: 400 });
  }
  if (hit.length > 1) {
    return NextResponse.json(
      { ok: false, error: `「${p.account}」という名前のアカウントが複数あります` },
      { status: 400 }
    );
  }

  const ins = await supabaseAdmin
    .from("scheduled_posts")
    .insert({
      open_id: hit[0].open_id,
      account_name: p.account,
      run_at: p.run_at,
      title: p.title,
      description: p.description,
      privacy_level: p.privacy_level,
      disable_comment: p.disable_comment,
      disable_duet: true, // デュエット・ステッチは常に不許可
      disable_stitch: true,
      brand_content_toggle: p.brand_content_toggle,
      brand_organic_toggle: p.brand_organic_toggle,
      media_type: p.media_type,
      video_path: p.video_path,
      video_size: p.video_size,
      photo_paths: p.photo_paths,
      source: "sheet",
      external_ref: p.ref,
      status: "予約",
    })
    .select("id")
    .single();

  if (ins.error) {
    if (/column|media_type|photo_paths|external_ref|source|description/i.test(ins.error.message)) {
      return NextResponse.json(DB_NOT_READY, { status: 503 });
    }
    // 同じ行が同時に2回届いた場合（一意制約違反）
    if (ins.error.code === "23505") {
      return NextResponse.json({ ok: true, duplicate: true, status: sheetStatusLabel("予約"), run_at: p.run_at });
    }
    return NextResponse.json({ ok: false, error: ins.error.message }, { status: 500 });
  }

  // すぐ投稿する行は、次の定期実行（最大5分後）を待たずに、投稿の処理を起動する
  if (p.immediate && process.env.CRON_SECRET) {
    const origin = req.nextUrl.origin;
    after(async () => {
      await fetch(`${origin}/api/run-schedule`, {
        headers: { "x-cron-secret": process.env.CRON_SECRET! },
      }).catch((e) => console.log("sheet immediate kick:", String(e)));
    });
  }

  return NextResponse.json({ ok: true, status: sheetStatusLabel("予約"), run_at: p.run_at, immediate: p.immediate });
}
