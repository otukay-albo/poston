import sharp from "sharp";

// 写真1枚を、TikTokの条件（JPEG・最大1080p・20MB以内）に合わせて変換する。
// 元の形式は JPEG / PNG / WebP など（HEICは環境によっては読めない）。
export async function convertPhoto(input: Buffer): Promise<Buffer> {
  let quality = 85;
  for (;;) {
    const out = await sharp(input, { failOn: "none" })
      .rotate() // スマホの写真の向き情報を反映する
      .resize({ width: 1080, height: 1920, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer();
    // 極端に重いときだけ画質を下げる（通常は1回で収まる）
    if (out.length <= 8 * 1024 * 1024 || quality <= 50) return out;
    quality -= 15;
  }
}
