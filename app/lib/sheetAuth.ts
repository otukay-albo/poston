import { NextRequest, NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "crypto";

// Googleスプレッドシート（のスクリプト）から呼ぶ窓口の認証。
// 合言葉（APIキー）は、環境変数 SHEET_API_KEYS にカンマ区切りで置く。
//   - 複数置ける（用途ごとに分けておけば、1つだけ止められる）
//   - 有効期限は設けない（人が見ていないところで動き続けるため、期限切れで突然止まらないように）
//   - 止めたいときは、その1つを環境変数から消して再デプロイする
// 短すぎる値は無効として扱う（うっかり "test" などを置いても通らないように）。

const MIN_LENGTH = 24;

function configuredKeys(): string[] {
  return (process.env.SHEET_API_KEYS || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length >= MIN_LENGTH);
}

const digest = (s: string) => createHash("sha256").update(s).digest();

// 問題がなければ null、あればそのまま返せるエラー応答を返す
export function sheetGuard(req: NextRequest): NextResponse | null {
  const keys = configuredKeys();
  if (keys.length === 0) {
    return NextResponse.json(
      { error: "サーバー側でシート用のキーが未設定です（SHEET_API_KEYS）" },
      { status: 503 }
    );
  }
  const given = digest(req.headers.get("x-api-key") || "");
  // 全部を比べ終えてから判定する（一致した位置を、応答時間から推測されないように）
  let ok = false;
  for (const k of keys) {
    if (timingSafeEqual(given, digest(k))) ok = true;
  }
  if (!ok) {
    return NextResponse.json({ error: "キーが正しくありません" }, { status: 401 });
  }
  return null;
}
