import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { sheetGuard } from "@/app/lib/sheetAuth";

// シートのプルダウン用に、投稿先として使えるアカウントの名前を返す。
// 名前以外（トークンなど）は返さない。
export async function GET(req: NextRequest) {
  const ng = sheetGuard(req);
  if (ng) return ng;

  const { data, error } = await supabaseAdmin
    .from("tiktok_accounts")
    .select("display_name, analytics_name, open_id");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const names = (data || []).map((a) => a.analytics_name || a.display_name || a.open_id.slice(0, 8));
  return NextResponse.json({ accounts: [...new Set(names)].sort() });
}
