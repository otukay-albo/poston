import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin, hasServiceKey } from "@/lib/supabaseAdmin";
import { sheetGuard } from "@/app/lib/sheetAuth";

// シートのスクリプトが、動画・写真をアップロードするための署名付きURLを発行する。
// ファイルはスクリプトから保管場所へ直接送る（Vercelのリクエスト上限4.5MBを通らない）。
// 保管場所は非公開のまま。写真は変換前の元画像を raw/ に置き、投稿の直前にサーバーが変換する。

const BUCKET = "scheduled-videos";

export async function POST(req: NextRequest) {
  const ng = sheetGuard(req);
  if (ng) return ng;
  if (!hasServiceKey) {
    return NextResponse.json({ error: "サーバー側で SUPABASE_SERVICE_ROLE_KEY が未設定です" }, { status: 503 });
  }

  const { kind, filename } = await req.json().catch(() => ({ kind: "", filename: "" }));
  const rand = `${Date.now()}-${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;

  let path: string;
  if (kind === "photo") {
    const ext = (String(filename || "").match(/\.(jpg|jpeg|png|webp|heic)$/i)?.[1] || "").toLowerCase();
    if (!ext) {
      return NextResponse.json(
        { error: "写真の形式に対応していません（JPEG・PNG・WebP・HEICのみ）" },
        { status: 400 }
      );
    }
    path = `raw/${rand}.${ext}`;
  } else if (kind === "video") {
    const ext = (String(filename || "").match(/\.(mp4|mov|m4v)$/i)?.[1] || "").toLowerCase();
    if (!ext) {
      return NextResponse.json({ error: "動画の形式に対応していません（MP4・MOVのみ）" }, { status: 400 });
    }
    path = `${rand}.${ext}`;
  } else {
    return NextResponse.json({ error: "kind は video か photo を指定してください" }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin.storage.from(BUCKET).createSignedUploadUrl(path);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ path, signedUrl: data.signedUrl });
}
