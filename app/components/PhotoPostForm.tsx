"use client";

import { useEffect, useRef, useState } from "react";
import { getValidAccessToken, getTeamKey } from "../lib/tiktokToken";

// 写真（画像）の投稿フォーム。まず「今すぐ投稿」だけに対応する。
// TikTokは写真を公開URLからしか受け取らないため、画像はいったんPostonに保存し、
// TikTokが取りに来る。保存した画像は約2時間後に自動で削除される。

const 公開設定ラベル: Record<string, string> = {
  PUBLIC_TO_EVERYONE: "全員に公開",
  MUTUAL_FOLLOW_FRIENDS: "相互フォロワーのみ",
  FOLLOWER_OF_CREATOR: "フォロワーのみ",
  SELF_ONLY: "自分のみ（非公開）",
};

const MAX_IMAGES = 35;
const MAX_TITLE = 90;
const MAX_DESCRIPTION = 4000;
// 配信時の上限（約4.5MB）に余裕をもって収める
const MAX_BYTES = 4 * 1024 * 1024;

interface Item {
  id: string;
  blob: Blob;
  url: string;
  w: number;
  h: number;
}

type Step = "編集" | "確認" | "結果";
type Result = { kind: "done" | "accepted" | "failed"; message: string };

// 選んだ画像を、TikTokが受け付ける形（JPEG・最大1080p）に揃える。
// PNGやWebP、大きすぎる写真もここで変換・縮小されるので、利用者は形式を気にしなくてよい。
async function toJpeg(file: File): Promise<{ blob: Blob; w: number; h: number }> {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1080 / Math.min(bmp.width, bmp.height), 1920 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("画像を処理できませんでした");
  ctx.fillStyle = "#ffffff"; // 透過PNGの背景は白にする
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  for (const q of [0.9, 0.8, 0.7, 0.6]) {
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", q));
    if (blob && blob.size <= MAX_BYTES) return { blob, w, h };
  }
  throw new Error("画像を十分に小さくできませんでした");
}

const 失敗理由: Record<string, string> = {
  picture_size_check_failed: "画像のサイズがTikTokの条件に合いませんでした。",
  file_format_check_failed: "画像の形式がTikTokの条件に合いませんでした。",
  url_ownership_unverified: "画像を置くURLの所有確認が済んでいません（TikTok開発者ポータルのURL properties）。",
  photo_pull_failed: "TikTokが画像を取り込めませんでした。時間をおいて試してください。",
  spam_risk: "TikTokが投稿を受け付けませんでした（投稿が多すぎる可能性があります）。",
};

export default function PhotoPostForm({
  公開設定候補,
  コメント不可,
}: {
  公開設定候補: string[];
  コメント不可: boolean;
}) {
  const [step, setStep] = useState<Step>("編集");
  const [items, setItems] = useState<Item[]>([]);
  const [タイトル, setタイトル] = useState("");
  const [説明, set説明] = useState("");
  const [公開設定, set公開設定] = useState("");
  const [コメント許可, setコメント許可] = useState(false);
  const [音楽追加, set音楽追加] = useState(true);
  const [商用開示, set商用開示] = useState(false);
  const [自社ブランド, set自社ブランド] = useState(false);
  const [タイアップ, setタイアップ] = useState(false);
  const [読込中, set読込中] = useState(false);
  const [送信中, set送信中] = useState(false);
  const [進捗, set進捗] = useState("");
  const [エラー, setエラー] = useState("");
  const [結果, set結果] = useState<Result | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const itemsRef = useRef<Item[]>([]);
  itemsRef.current = items;

  // 画面を離れるときに、プレビュー用に確保したメモリを解放する
  useEffect(() => () => itemsRef.current.forEach((i) => URL.revokeObjectURL(i.url)), []);

  const 追加 = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (fileRef.current) fileRef.current.value = "";
    if (files.length === 0) return;
    setエラー("");
    set読込中(true);
    const added: Item[] = [];
    const 失敗: string[] = [];
    for (const f of files) {
      if (items.length + added.length >= MAX_IMAGES) {
        失敗.push(`${f.name}（${MAX_IMAGES}枚を超えるため）`);
        continue;
      }
      try {
        const { blob, w, h } = await toJpeg(f);
        added.push({ id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, blob, url: URL.createObjectURL(blob), w, h });
      } catch {
        失敗.push(f.name);
      }
    }
    setItems((prev) => [...prev, ...added]);
    if (失敗.length > 0) {
      setエラー(`読み込めなかった画像があります: ${失敗.join("、")}。JPEG・PNG・WebPの画像を選んでください（HEICは非対応です）。`);
    }
    set読込中(false);
  };

  const 削除 = (id: string) =>
    setItems((prev) => {
      const t = prev.find((i) => i.id === id);
      if (t) URL.revokeObjectURL(t.url);
      return prev.filter((i) => i.id !== id);
    });

  // 並び順を入れ替える（1枚目が表紙になる）
  const 移動 = (index: number, dir: -1 | 1) =>
    setItems((prev) => {
      const j = index + dir;
      if (j < 0 || j >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[j]] = [next[j], next[index]];
      return next;
    });

  const 商用エラー = 商用開示 && !自社ブランド && !タイアップ;
  const タイアップ非公開 = 商用開示 && タイアップ && 公開設定 === "SELF_ONLY";
  const 進める = items.length > 0 && !!公開設定 && !商用エラー && !タイアップ非公開 && !読込中;

  const 投稿 = async () => {
    setエラー("");
    const key = getTeamKey();
    if (!key) {
      setエラー("写真の投稿にはチーム同期の設定が必要です。サイドバー左下の「チーム同期を設定」から設定してください。");
      return;
    }
    const token = await getValidAccessToken();
    if (!token) {
      setエラー("ログインが必要です。もう一度ログインしてください。");
      return;
    }
    set送信中(true);
    try {
      // 1) 画像を1枚ずつPostonに保存する（TikTokが取りに来られるように）
      const paths: string[] = [];
      for (let i = 0; i < items.length; i++) {
        set進捗(`画像を保存中 ${i + 1}/${items.length}`);
        const u = await fetch("/api/schedule/upload-url", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-team-key": key },
          body: JSON.stringify({ kind: "photo" }),
        });
        const ud = await u.json();
        if (!u.ok) throw new Error(ud.error || "保存先を用意できませんでした");
        const put = await fetch(ud.signedUrl, {
          method: "PUT",
          headers: { "Content-Type": "image/jpeg" },
          body: items[i].blob,
        });
        if (!put.ok) throw new Error(`画像の保存に失敗しました (${put.status})`);
        paths.push(ud.path);
      }

      // 2) TikTokに投稿を依頼する
      set進捗("TikTokに送信中...");
      const res = await fetch("/api/post-photo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          access_token: token.access_token,
          title: タイトル,
          description: 説明,
          privacy_level: 公開設定,
          disable_comment: !コメント許可 || コメント不可,
          auto_add_music: 音楽追加,
          brand_content_toggle: 商用開示 && タイアップ,
          brand_organic_toggle: 商用開示 && 自社ブランド,
          paths,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error((data.error || "投稿に失敗しました") + (data.code ? `［${data.code}］` : ""));

      // 3) TikTokが画像を取り込んで投稿し終えるまで、少しのあいだ状況を確認する
      set進捗("TikTokの処理を確認中...");
      let final: Result = {
        kind: "accepted",
        message: "TikTokが受け付けました。反映まで数分かかる場合があります。TikTokアプリでご確認ください。",
      };
      for (let n = 0; n < 20; n++) {
        await new Promise((r) => setTimeout(r, 3000));
        const s = await fetch("/api/post-status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ access_token: token.access_token, publish_id: data.publish_id }),
        }).then((r) => r.json()).catch(() => null);
        if (!s || s.error) continue;
        if (s.status === "PUBLISH_COMPLETE") {
          final = { kind: "done", message: "TikTokに写真を投稿しました。" };
          break;
        }
        if (s.status === "FAILED") {
          const why = (s.fail_reason && 失敗理由[s.fail_reason]) || "";
          final = { kind: "failed", message: `TikTok側で投稿に失敗しました。${why}${s.fail_reason ? `［${s.fail_reason}］` : ""}` };
          break;
        }
      }
      set結果(final);
      setStep("結果");
    } catch (e) {
      setエラー(e instanceof Error ? e.message : String(e));
    } finally {
      set進捗("");
      set送信中(false);
    }
  };

  const リセット = () => {
    items.forEach((i) => URL.revokeObjectURL(i.url));
    setItems([]);
    setタイトル("");
    set説明("");
    set公開設定("");
    setコメント許可(false);
    set音楽追加(true);
    set商用開示(false);
    set自社ブランド(false);
    setタイアップ(false);
    setエラー("");
    set結果(null);
    setStep("編集");
  };

  const 入力枠 =
    "w-full bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg px-4 py-3 text-sm focus:outline-none focus:border-gray-500 dark:focus:border-gray-400";
  const エラー枠 =
    "bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-xl p-4 text-red-600 dark:text-red-400 text-sm whitespace-pre-wrap break-all";

  const サムネイル = (操作: boolean) => (
    <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
      {items.map((it, i) => (
        <div key={it.id} className="relative aspect-[3/4] rounded-lg overflow-hidden bg-gray-100 dark:bg-gray-900 border border-gray-200 dark:border-gray-800">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={it.url} alt={`${i + 1}枚目`} className="w-full h-full object-cover" />
          <span className="absolute top-1 left-1 text-[10px] font-bold bg-black/70 text-white rounded px-1.5 py-0.5">
            {i === 0 ? "表紙" : i + 1}
          </span>
          {操作 && (
            <>
              <button
                onClick={() => 削除(it.id)}
                aria-label={`${i + 1}枚目を削除`}
                className="absolute top-1 right-1 w-6 h-6 rounded-full bg-black/70 text-white text-xs flex items-center justify-center hover:bg-black"
              >
                ✕
              </button>
              <div className="absolute bottom-1 inset-x-1 flex justify-between">
                <button
                  onClick={() => 移動(i, -1)}
                  disabled={i === 0}
                  aria-label={`${i + 1}枚目を前へ`}
                  className="w-6 h-6 rounded-full bg-black/70 text-white text-xs disabled:opacity-30 hover:bg-black"
                >
                  ‹
                </button>
                <button
                  onClick={() => 移動(i, 1)}
                  disabled={i === items.length - 1}
                  aria-label={`${i + 1}枚目を後ろへ`}
                  className="w-6 h-6 rounded-full bg-black/70 text-white text-xs disabled:opacity-30 hover:bg-black"
                >
                  ›
                </button>
              </div>
            </>
          )}
        </div>
      ))}
    </div>
  );

  if (step === "結果" && 結果) {
    return (
      <div className="text-center py-12">
        <p className="text-5xl mb-4">{結果.kind === "done" ? "✅" : 結果.kind === "accepted" ? "📨" : "⚠️"}</p>
        <h2 className="text-2xl font-bold mb-2">
          {結果.kind === "done" ? "投稿が完了しました" : 結果.kind === "accepted" ? "投稿を受け付けました" : "投稿できませんでした"}
        </h2>
        <p className="text-gray-500 dark:text-gray-400 mb-8 max-w-sm mx-auto leading-relaxed break-all">{結果.message}</p>
        <button
          onClick={リセット}
          className="bg-black dark:bg-white text-white dark:text-black rounded-full px-8 py-3 text-sm font-bold hover:opacity-80 transition"
        >
          続けて投稿する
        </button>
      </div>
    );
  }

  if (step === "確認") {
    return (
      <div className="space-y-6">
        <h2 className="font-bold text-lg">投稿内容の確認</h2>
        {サムネイル(false)}
        <div className="bg-gray-50 dark:bg-gray-900 rounded-xl divide-y divide-gray-200 dark:divide-gray-800 text-sm">
          {[
            { label: "投稿タイミング", value: "今すぐ投稿" },
            { label: "画像", value: `${items.length}枚（1枚目が表紙）` },
            { label: "タイトル", value: タイトル || "（未入力）" },
            { label: "説明", value: 説明 || "（未入力）" },
            { label: "公開設定", value: 公開設定ラベル[公開設定] || 公開設定 },
            { label: "コメント", value: コメント不可 ? "利用不可" : コメント許可 ? "許可" : "不許可" },
            { label: "おすすめの音楽", value: 音楽追加 ? "自動で追加する" : "追加しない" },
            {
              label: "商用コンテンツ開示",
              value: !商用開示 ? "なし" : [自社ブランド && "あなたのブランド", タイアップ && "ブランドコンテンツ"].filter(Boolean).join("・"),
            },
          ].map((row) => (
            <div key={row.label} className="flex justify-between gap-4 px-4 py-3">
              <span className="text-gray-500 dark:text-gray-400 shrink-0">{row.label}</span>
              <span className="text-right break-all">{row.value}</span>
            </div>
          ))}
        </div>

        {エラー && <div className={エラー枠}>{エラー}</div>}

        <div className="space-y-1.5">
          <p className="text-xs text-gray-500 dark:text-gray-500 leading-relaxed">
            投稿することで、あなたはTikTokの
            <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer" className="underline hover:text-black dark:hover:text-white">音楽利用の確認事項（Music Usage Confirmation）</a>
            {商用開示 && タイアップ && (
              <>
                および
                <a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noreferrer" className="underline hover:text-black dark:hover:text-white">ブランデッドコンテンツポリシー</a>
              </>
            )}
            に同意したものとみなされます。
          </p>
          <p className="text-xs text-gray-400 dark:text-gray-600">※ TikTok側での処理に数分かかる場合があります。</p>
        </div>

        <div className="flex gap-3">
          <button
            onClick={() => { setエラー(""); setStep("編集"); }}
            disabled={送信中}
            className="flex-1 border border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 rounded-full py-3 text-sm hover:border-black dark:hover:border-white transition disabled:opacity-40"
          >
            編集に戻る
          </button>
          <button
            onClick={投稿}
            disabled={送信中}
            className="flex-1 bg-black dark:bg-white text-white dark:text-black rounded-full py-3 text-sm font-bold hover:opacity-80 transition disabled:opacity-50"
          >
            {送信中 ? 進捗 || "送信中..." : "TikTokに投稿する"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* 画像の選択 */}
      <div className="border-2 border-dashed border-gray-300 dark:border-gray-700 rounded-xl p-5">
        {items.length > 0 && <div className="mb-4">{サムネイル(true)}</div>}
        <div className="text-center">
          <button
            onClick={() => fileRef.current?.click()}
            disabled={読込中 || items.length >= MAX_IMAGES}
            className="text-sm border border-gray-300 dark:border-gray-700 rounded-full px-5 py-2 hover:border-black dark:hover:border-white transition disabled:opacity-40"
          >
            {読込中 ? "読み込み中..." : items.length === 0 ? "画像を選択" : "画像を追加"}
          </button>
          <p className="text-xs text-gray-400 dark:text-gray-600 mt-2.5 leading-relaxed">
            JPEG・PNG・WebP／最大{MAX_IMAGES}枚（現在 {items.length}枚）。1枚目が表紙になります。
            <br />
            大きな画像は自動で縮小し、JPEGに変換して送ります。
          </p>
        </div>
        <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" multiple className="hidden" onChange={追加} />
      </div>

      <div>
        <label className="block text-sm text-gray-500 dark:text-gray-400 mb-2">タイトル</label>
        <input
          value={タイトル}
          onChange={(e) => setタイトル(e.target.value)}
          maxLength={MAX_TITLE}
          placeholder="写真のタイトル"
          className={入力枠}
        />
        <p className="text-xs text-gray-400 dark:text-gray-600 text-right mt-1">{タイトル.length} / {MAX_TITLE}</p>
      </div>

      <div>
        <label className="block text-sm text-gray-500 dark:text-gray-400 mb-2">説明（#ハッシュタグ含む）</label>
        <textarea
          value={説明}
          onChange={(e) => set説明(e.target.value)}
          rows={3}
          maxLength={MAX_DESCRIPTION}
          className={`${入力枠} resize-none`}
        />
        <p className="text-xs text-gray-400 dark:text-gray-600 text-right mt-1">{説明.length} / {MAX_DESCRIPTION}</p>
      </div>

      <div>
        <label className="block text-sm text-gray-500 dark:text-gray-400 mb-2">公開設定</label>
        <select value={公開設定} onChange={(e) => set公開設定(e.target.value)} className={入力枠}>
          <option value="" disabled>公開範囲を選択してください</option>
          {公開設定候補.map((v) => (
            <option key={v} value={v}>{公開設定ラベル[v] || v}</option>
          ))}
        </select>
        {公開設定候補.length === 1 && 公開設定候補[0] === "SELF_ONLY" && (
          <p className="text-xs text-gray-400 dark:text-gray-600 mt-2 leading-relaxed">
            ※ このアカウントは「非公開アカウント」に設定されているため、公開範囲は「自分のみ」のみ選べます。
          </p>
        )}
      </div>

      <div>
        <label className="block text-sm text-gray-500 dark:text-gray-400 mb-3">インタラクション設定</label>
        <div className="space-y-3">
          <label className={`flex items-center gap-3 ${コメント不可 ? "opacity-50" : "cursor-pointer"}`}>
            <input
              type="checkbox"
              checked={コメント不可 ? false : コメント許可}
              disabled={コメント不可}
              onChange={(e) => setコメント許可(e.target.checked)}
              className="w-4 h-4"
            />
            <span className="text-sm text-gray-700 dark:text-gray-300">
              コメントを許可する
              {コメント不可 && <span className="text-xs text-gray-400 ml-1">（このアカウントでは利用できません）</span>}
            </span>
          </label>
          <label className="flex items-center gap-3 cursor-pointer">
            <input type="checkbox" checked={音楽追加} onChange={(e) => set音楽追加(e.target.checked)} className="w-4 h-4" />
            <span className="text-sm text-gray-700 dark:text-gray-300">おすすめの音楽を自動で追加する</span>
          </label>
        </div>
        <p className="text-xs text-gray-400 dark:text-gray-600 mt-2">写真の投稿では、デュエットとスティッチは利用できません。</p>
      </div>

      {/* 商用コンテンツ開示（TikTok UXガイドライン必須） */}
      <div>
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium">このコンテンツを商用目的として開示する</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
              自分自身・ブランド・商品・サービスの宣伝を含む場合はオンにしてください。
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={商用開示}
            onClick={() => {
              const next = !商用開示;
              set商用開示(next);
              if (!next) { set自社ブランド(false); setタイアップ(false); }
            }}
            className={`relative w-11 h-6 rounded-full shrink-0 transition ${商用開示 ? "bg-black dark:bg-white" : "bg-gray-300 dark:bg-gray-700"}`}
          >
            <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white dark:bg-black transition-all ${商用開示 ? "left-[1.375rem]" : "left-0.5"}`} />
          </button>
        </div>

        {商用開示 && (
          <div className="mt-3 space-y-3 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-4">
            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={自社ブランド} onChange={(e) => set自社ブランド(e.target.checked)} className="w-4 h-4 mt-0.5" />
              <span className="text-sm">
                あなたのブランド
                <span className="block text-xs text-gray-500 dark:text-gray-400">自分のビジネス・商品・サービスを宣伝する場合</span>
              </span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={タイアップ} onChange={(e) => setタイアップ(e.target.checked)} className="w-4 h-4 mt-0.5" />
              <span className="text-sm">
                ブランドコンテンツ（タイアップ）
                <span className="block text-xs text-gray-500 dark:text-gray-400">第三者のブランドから対価を受けて宣伝する場合</span>
              </span>
            </label>
            {商用エラー && (
              <p className="text-xs text-red-500">「あなたのブランド」または「ブランドコンテンツ」のいずれかを選択してください。</p>
            )}
            {(自社ブランド || タイアップ) && (
              <p className="text-xs text-gray-600 dark:text-gray-300">
                この投稿は{タイアップ ? "「Paid partnership（タイアップ投稿）」" : "「Promotional content（プロモーションコンテンツ）」"}として表示されます。
              </p>
            )}
            {タイアップ非公開 && (
              <p className="text-xs text-red-500">ブランドコンテンツは「自分のみ（非公開）」では投稿できません。公開範囲を変更してください。</p>
            )}
          </div>
        )}
      </div>

      <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-3">
        写真は「今すぐ投稿」のみ対応しています（予約と下書きは未対応）。画像はTikTokに渡すためPostonに一時保存され、約2時間後に自動で削除されます。
      </p>

      {エラー && <div className={エラー枠}>{エラー}</div>}

      <button
        onClick={() => { setエラー(""); setStep("確認"); }}
        disabled={!進める}
        className="w-full bg-black dark:bg-white text-white dark:text-black rounded-full py-3 text-sm font-bold hover:opacity-80 transition disabled:opacity-30"
      >
        内容を確認する
      </button>
    </div>
  );
}
