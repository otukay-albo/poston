import { NextRequest, NextResponse, after } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { convertPhoto } from "@/app/lib/photo";
import { planChunks, chunkRanges } from "@/app/lib/chunk";
import { fetchPublishState, fetchShareUrl, failInfo, type PublishState } from "@/app/lib/tiktokStatus";

// 予約時刻が来た投稿をTikTokへ送る。
// 外部スケジューラ（cron-job.org）から数分おきに呼ばれる想定。
//
// - 呼び出しにはすぐ応答し、投稿処理は応答後に続ける（after）。
//   cron-job.org は応答を30秒しか待たないため、待たせると「失敗」と記録され、
//   失敗が続くとジョブ自体が止められてしまう。
// - 時間に余裕がある限り、1回の実行で複数の予約を順に処理する
//   （別アカウントの同時刻の予約も、同じ回でまとめて投稿できる）。

export const maxDuration = 60;

const BUCKET = "scheduled-videos";
const MAX_ATTEMPTS = 3;
// この時間を過ぎたら、その回では新しい投稿を始めない（実行時間60秒に収めるため）。
// 途中で打ち切られた投稿は試行回数を消費するので、余裕を持たせる。
const START_BUDGET_MS = 20_000;
// 1回の実行で処理する件数の上限（暴走防止）
const MAX_PER_RUN = 10;
// TikTokへ送り終えたあと、結果（公開が完了したか）をその場で確かめる時間の限度。
// 実行時間60秒のうち、ここまでに終わっていなければ、結果の確認は次回の定期実行に回す。
const QUICK_CHECK_UNTIL_MS = 45_000;
// 「処理中」のまま結果が分からない投稿を、失敗として扱うまでの時間。
// TikTokがファイルを受け付ける期限（1時間）に合わせる。
const PROCESSING_TIMEOUT_MS = 60 * 60 * 1000;
// 1回の実行で結果を確認する件数の上限
const MAX_CHECK = 10;
// 公開後のリンクを探し続ける時間（審査に時間がかかることがあるため）
const LINK_WATCH_MS = 6 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 写真投稿：TikTokが画像を取りに来るURLの先頭（TikTok開発者ポータルで所有確認済みのもの）
const MEDIA_BASE = (process.env.MEDIA_BASE_URL || "https://poston-app-five.vercel.app").replace(/\/$/, "");
const MAX_PHOTO_BYTES = 20 * 1024 * 1024; // TikTokの上限（1枚20MB）
const PHOTO_CONCURRENCY = 6; // 画像の変換を同時に進める枚数

// これより大きい動画で失敗したら、原因としてサイズを案内する。
// 保管場所の上限が50MBなので通常はそれ以下だが、実行時間(60秒)に収まらない場合の手がかりにする。
const SIZE_WARN_BYTES = 40 * 1024 * 1024;

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  // cron-job.org からはヘッダーで、Vercel Cron からは Authorization で届く
  if (req.headers.get("x-cron-secret") === secret) return true;
  if (req.headers.get("authorization") === `Bearer ${secret}`) return true;
  return false;
}

// 失効間近ならリフレッシュして有効なアクセストークンを返す
async function ensureToken(open_id: string): Promise<string | null> {
  const { data: acc } = await supabaseAdmin
    .from("tiktok_accounts")
    .select("*")
    .eq("open_id", open_id)
    .single();
  if (!acc) return null;

  const BUFFER_MS = 5 * 60 * 1000;
  if (acc.expires_at && Date.now() < acc.expires_at - BUFFER_MS) return acc.access_token;
  if (!acc.refresh_token) return acc.access_token;

  const params = new URLSearchParams({
    client_key: process.env.NEXT_PUBLIC_TIKTOK_CLIENT_KEY!,
    client_secret: process.env.TIKTOK_CLIENT_SECRET!,
    grant_type: "refresh_token",
    refresh_token: acc.refresh_token,
  });
  const res = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const data = await res.json();
  if (data.error || !data.access_token) return null;

  await supabaseAdmin
    .from("tiktok_accounts")
    .update({
      access_token: data.access_token,
      refresh_token: data.refresh_token ?? acc.refresh_token,
      expires_at: typeof data.expires_in === "number" ? Date.now() + data.expires_in * 1000 : null,
      updated_at: new Date().toISOString(),
    })
    .eq("open_id", open_id);
  return data.access_token as string;
}

interface Due {
  id: string;
  open_id: string;
  account_name: string | null;
  title: string;
  privacy_level: string;
  disable_comment: boolean;
  disable_duet: boolean;
  disable_stitch: boolean;
  brand_content_toggle: boolean;
  brand_organic_toggle: boolean;
  video_path: string | null;
  video_size: number | null;
  attempts: number;
  posted_at: string | null;
  publish_id: string | null;
  media_type?: string | null; // VIDEO / PHOTO（列が無い間は未定義＝動画として扱う）
  photo_paths?: string[] | null;
  description?: string | null;
}

// 預かっている素材（動画、または写真の元画像）の保存先
function mediaPaths(post: Pick<Due, "video_path" | "photo_paths">): string[] {
  return [...(post.video_path ? [post.video_path] : []), ...(post.photo_paths || [])];
}
// もう使わないと確定した素材を、保管場所から消す（不要なデータを持ち続けない）
async function removeMedia(post: Pick<Due, "video_path" | "photo_paths">) {
  const paths = mediaPaths(post);
  if (paths.length > 0) await supabaseAdmin.storage.from(BUCKET).remove(paths);
}

// 失敗を記録する。試行回数は着手時（claim）に加算済みなので、ここでは増やさない。
async function fail(post: Due, message: string) {
  const over = post.attempts >= MAX_ATTEMPTS;
  await supabaseAdmin
    .from("scheduled_posts")
    .update({
      error: message,
      // 上限まで試したら諦める。それまでは次回の実行で再試行する
      status: over ? "失敗" : "予約",
    })
    .eq("id", post.id);
  // もう投稿しないことが確定したら、預かっていた動画は消す（不要なデータを持ち続けない）
  if (over) await removeMedia(post);
  return { ok: false, error: message, gaveUp: over };
}

// 次に処理する予約を1件確保する。
// 着手した時点で試行回数を増やしておくことで、実行時間切れで強制終了された場合も
// 「1回試した」と数えられる（数えないと、大きすぎる動画が永遠に再試行され、
// 後ろの予約をすべて止めてしまう）。
async function claimNext(): Promise<Due | null> {
  for (let guard = 0; guard < 20; guard++) {
    // 初めての予約を優先し、再試行は後回しにする（問題のある1件が列を塞がないように）
    const { data: rows } = await supabaseAdmin
      .from("scheduled_posts")
      .select("*")
      .eq("status", "予約")
      .lte("run_at", new Date().toISOString())
      .order("attempts", { ascending: true })
      .order("run_at", { ascending: true })
      .limit(1);
    if (!rows || rows.length === 0) return null;
    const post = rows[0] as Due;

    // 上限まで試しても完了の記録が無い＝毎回、時間切れで打ち切られている
    if (post.attempts >= MAX_ATTEMPTS) {
      const mb = post.video_size ? `${(post.video_size / 1048576).toFixed(0)}MB` : "サイズ不明";
      await supabaseAdmin
        .from("scheduled_posts")
        .update({
          status: "失敗",
          error: `時間内に投稿を完了できませんでした（動画: ${mb}）。動画を小さくするか「今すぐ投稿」をご利用ください。`,
        })
        .eq("id", post.id);
      await removeMedia(post);
      continue;
    }

    // 試行回数を条件付きで更新して確保する（同時に動いた別の実行と重複しないように）
    const { data: claimed } = await supabaseAdmin
      .from("scheduled_posts")
      .update({
        attempts: post.attempts + 1,
        error: "投稿を開始しましたが、完了が記録されていません（時間切れの可能性があります）",
      })
      .eq("id", post.id)
      .eq("attempts", post.attempts)
      .eq("status", "予約")
      .select();
    if (claimed && claimed.length > 0) return { ...post, attempts: post.attempts + 1 };
    // 別の実行に先を越された場合は、次の候補を探す
  }
  return null;
}

// 写真投稿のために預かった画像を片付ける。
// TikTokは画像の取り込みに最大1時間かけることがあるため、余裕をみて2時間たったものを削除する。
const PHOTO_KEEP_MS = 2 * 60 * 60 * 1000;
async function sweepOldPhotos() {
  const { data } = await supabaseAdmin.storage
    .from(BUCKET)
    .list("photos", { limit: 200, sortBy: { column: "created_at", order: "asc" } });
  const cutoff = Date.now() - PHOTO_KEEP_MS;
  const old = (data || [])
    .filter((f) => f.created_at && new Date(f.created_at).getTime() < cutoff)
    .map((f) => `photos/${f.name}`);
  if (old.length > 0) await supabaseAdmin.storage.from(BUCKET).remove(old);
}

// TikTokから届いた結果を、予約の記録に反映する。
//   完了   → 「投稿済み」。保管していた動画を消す
//   失敗   → 一時的な問題なら「予約」に戻してやり直す。それ以外は理由つきで「失敗」
//   処理中 → そのまま（次回の定期実行でもう一度確かめる）
async function settle(post: Due, token: string, state: PublishState): Promise<"done" | "failed" | "retry" | "pending"> {
  if (state.kind === "complete") {
    const postId = state.postIds[0] ?? null;
    const url = postId ? await fetchShareUrl(token, postId) : null;
    await supabaseAdmin
      .from("scheduled_posts")
      .update({ status: "投稿済み", error: null, tiktok_post_id: postId, tiktok_url: url })
      .eq("id", post.id);
    await removeMedia(post);
    return "done";
  }

  if (state.kind === "failed") {
    const info = failInfo(state.reason);
    if (info.retry && post.attempts < MAX_ATTEMPTS) {
      await supabaseAdmin
        .from("scheduled_posts")
        .update({ status: "予約", publish_id: null, error: `${info.message}自動でやり直します。` })
        .eq("id", post.id);
      return "retry";
    }
    await supabaseAdmin
      .from("scheduled_posts")
      .update({ status: "失敗", publish_id: null, error: info.message })
      .eq("id", post.id);
    await removeMedia(post);
    return "failed";
  }

  if (state.kind === "error" && state.code === "invalid_publish_id") {
    await supabaseAdmin
      .from("scheduled_posts")
      .update({
        status: "失敗",
        error: "TikTokに投稿の記録が見つかりませんでした。TikTokアプリで投稿されていないか確認してください。",
      })
      .eq("id", post.id);
    await removeMedia(post);
    return "failed";
  }

  // 通信の不調や処理中は、次回に回す
  return "pending";
}

// 「処理中」の投稿について、TikTokに結果を問い合わせる
async function checkProcessing(startedAt: number) {
  const { data: rows, error } = await supabaseAdmin
    .from("scheduled_posts")
    .select("*")
    .eq("status", "処理中")
    .order("posted_at", { ascending: true })
    .limit(MAX_CHECK);
  if (error || !rows) return;

  for (const row of rows as Due[]) {
    if (Date.now() - startedAt > START_BUDGET_MS) break;

    const sentAt = row.posted_at ? new Date(row.posted_at).getTime() : 0;
    if (sentAt && Date.now() - sentAt > PROCESSING_TIMEOUT_MS) {
      await supabaseAdmin
        .from("scheduled_posts")
        .update({
          status: "失敗",
          error: "TikTokから完了の連絡がありませんでした（1時間以上）。TikTokアプリで投稿されていないか確認してください。",
        })
        .eq("id", row.id);
      await removeMedia(row);
      continue;
    }
    if (!row.publish_id) continue;

    const token = await ensureToken(row.open_id);
    if (!token) continue;
    const r = await settle(row, token, await fetchPublishState(token, row.publish_id));
    console.log("check-processing:", row.account_name || row.open_id.slice(0, 8), r);
  }
}

// 公開の投稿は、TikTokの審査を通ってからでないと投稿IDとリンクが分からない。
// 「投稿済み」のうちリンクが未取得のものを、しばらくのあいだ探し直す。
async function backfillLinks() {
  const since = new Date(Date.now() - LINK_WATCH_MS).toISOString();
  const { data: rows, error } = await supabaseAdmin
    .from("scheduled_posts")
    .select("*")
    .eq("status", "投稿済み")
    .is("tiktok_post_id", null)
    .eq("privacy_level", "PUBLIC_TO_EVERYONE")
    .not("publish_id", "is", null)
    .gte("posted_at", since)
    .limit(5);
  if (error || !rows) return;

  for (const row of rows as Due[]) {
    const token = await ensureToken(row.open_id);
    if (!token || !row.publish_id) continue;
    const state = await fetchPublishState(token, row.publish_id);
    if (state.kind !== "complete" || !state.postIds[0]) continue;
    const url = await fetchShareUrl(token, state.postIds[0]);
    await supabaseAdmin
      .from("scheduled_posts")
      .update({ tiktok_post_id: state.postIds[0], tiktok_url: url })
      .eq("id", row.id);
  }
}

// TikTokに渡し終えたあとの共通処理（動画・写真）。
// ここではまだ「投稿済み」にしない。TikTokはこのあと内容を確認し、問題があれば失敗にするため、
// 「処理中」にして、TikTokが完了を返したときに初めて「投稿済み」にする。
// 素材は、TikTok側の一時的な失敗でやり直せるよう、結果が出るまで残しておく。
async function afterSend(
  post: Due,
  token: string,
  publishIdRaw: unknown,
  startedAt: number,
  label: string,
  info: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const publishId = publishIdRaw ? String(publishIdRaw) : null;
  const sentAt = new Date().toISOString();
  const marked = publishId
    ? await supabaseAdmin
        .from("scheduled_posts")
        .update({ status: "処理中", publish_id: publishId, posted_at: sentAt, error: null })
        .eq("id", post.id)
    : { error: new Error("publish_id がありません") };

  if (!publishId || marked.error) {
    // 結果を追跡できない場合（番号が返らない、または記録用の列がまだ無い場合）は、
    // 従来どおり「投稿済み」にする。やり直して二重に投稿するよりは安全。
    await supabaseAdmin
      .from("scheduled_posts")
      .update({ status: "投稿済み", posted_at: sentAt, error: null })
      .eq("id", post.id);
    await removeMedia(post);
    return { ok: true, posted: { account: label }, note: "結果を追跡できませんでした" };
  }

  // 多くはすぐ終わるので、時間に余裕があれば数回だけ結果を確かめる。
  // 終わっていなければ、次回の定期実行で確かめる。
  let outcome: string = "処理中";
  for (let i = 0; i < 3 && Date.now() - startedAt < QUICK_CHECK_UNTIL_MS; i++) {
    await sleep(2500);
    const r = await settle(post, token, await fetchPublishState(token, publishId));
    if (r !== "pending") {
      outcome = r === "done" ? "投稿済み" : r === "retry" ? "やり直し" : "失敗";
      break;
    }
  }
  return { ok: true, sent: { account: label, ...info }, outcome };
}

// 写真の予約を、TikTokへ投稿する。
// TikTokは写真を「URLから取り込む」方式でしか受け付けないため、
// 元画像を変換して配信用の場所（photos/）に置き、そのURLをTikTokに渡す。
async function processPhoto(post: Due, startedAt: number): Promise<Record<string, unknown>> {
  const label = post.account_name || post.open_id.slice(0, 8);
  const raws = post.photo_paths || [];
  if (raws.length === 0) return await fail(post, "写真が保存されていません");

  const token = await ensureToken(post.open_id);
  if (!token) return await fail(post, "アカウントのログイン情報が無効です。再ログインしてください");

  // 1) 元画像を取り出して変換し、配信用に置く（数枚ずつ並行して進める）
  const names: string[] = [];
  try {
    for (let i = 0; i < raws.length; i += PHOTO_CONCURRENCY) {
      const batch = raws.slice(i, i + PHOTO_CONCURRENCY);
      const done = await Promise.all(
        batch.map(async (path) => {
          const dl = await supabaseAdmin.storage.from(BUCKET).download(path);
          if (dl.error || !dl.data) {
            throw new Error(`写真を読み込めませんでした: ${dl.error?.message ?? "不明"}`);
          }
          let jpeg: Buffer;
          try {
            jpeg = await convertPhoto(Buffer.from(await dl.data.arrayBuffer()));
          } catch {
            throw new Error("写真を変換できませんでした。JPEG・PNG・WebPで保存し直してください（HEIC形式は対応できない場合があります）");
          }
          if (jpeg.length > MAX_PHOTO_BYTES) throw new Error("写真のサイズが大きすぎます（変換後も20MBを超えました）");
          const name = `${Date.now()}-${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}.jpg`;
          const up = await supabaseAdmin.storage
            .from(BUCKET)
            .upload(`photos/${name}`, jpeg, { contentType: "image/jpeg" });
          if (up.error) throw new Error(`写真を保存できませんでした: ${up.error.message}`);
          return name;
        })
      );
      names.push(...done);
    }
  } catch (e) {
    return await fail(post, e instanceof Error ? e.message : String(e));
  }

  // 2) TikTokに投稿を依頼する（TikTokが画像を取りに来る）
  const initRes = await fetch("https://open.tiktokapis.com/v2/post/publish/content/init/", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({
      media_type: "PHOTO",
      post_mode: "DIRECT_POST",
      post_info: {
        title: (post.title || "").slice(0, 90),
        description: (post.description || "").slice(0, 4000),
        privacy_level: post.privacy_level || "SELF_ONLY",
        disable_comment: !!post.disable_comment,
        auto_add_music: false,
        brand_content_toggle: !!post.brand_content_toggle,
        brand_organic_toggle: !!post.brand_organic_toggle,
      },
      source_info: {
        source: "PULL_FROM_URL",
        photo_cover_index: 0, // 1枚目を表紙にする
        photo_images: names.map((n) => `${MEDIA_BASE}/media/${n}`),
      },
    }),
  });
  const initData = await initRes.json().catch(() => ({}));
  if (initData.error && initData.error.code !== "ok") {
    const hint =
      initData.error.code === "url_ownership_unverified"
        ? "（画像を置くURLの所有確認が済んでいません。TikTok開発者ポータルで確認してください）"
        : "";
    return await fail(post, `TikTokが投稿を受け付けませんでした: ${initData.error.message}${hint}`);
  }

  return await afterSend(post, token, initData.data?.publish_id, startedAt, label, { photos: raws.length });
}

async function handle(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // 定期実行のたびに、古くなった写真投稿用の画像も片付ける（応答は待たせない）
  after(() => sweepOldPhotos().catch((e) => console.log("sweepOldPhotos:", String(e))));

  // 何件待っているかだけ数えて、すぐ応答する
  const { count } = await supabaseAdmin
    .from("scheduled_posts")
    .select("id", { count: "exact", head: true })
    .eq("status", "予約")
    .lte("run_at", new Date().toISOString());
  const { count: processing } = await supabaseAdmin
    .from("scheduled_posts")
    .select("id", { count: "exact", head: true })
    .eq("status", "処理中");

  const startedAt = Date.now();
  after(async () => {
    // 先に、TikTokに渡し終えた投稿の結果を確かめる（数秒で済む）
    if (processing) await checkProcessing(startedAt).catch((e) => console.log("checkProcessing:", String(e)));

    for (let n = 0; n < MAX_PER_RUN && count; n++) {
      // 残り時間が少なければ、新しい投稿は次の回に回す（1件目は必ず処理する）
      if (n > 0 && Date.now() - startedAt > START_BUDGET_MS) break;
      const post = await claimNext();
      if (!post) break;
      const r = await processOne(post, startedAt);
      console.log("run-schedule:", post.account_name || post.open_id.slice(0, 8), JSON.stringify(r));
    }

    // 公開された投稿のリンクが、あとから分かったものを記録する
    await backfillLinks().catch((e) => console.log("backfillLinks:", String(e)));
  });

  return NextResponse.json({
    ok: true,
    message: count || processing
      ? `予約${count ?? 0}件・結果待ち${processing ?? 0}件の処理を開始しました`
      : "実行する予約はありません",
  });
}

// 予約1件をTikTokへ投稿する
async function processOne(post: Due, startedAt: number): Promise<Record<string, unknown>> {
  const label = post.account_name || post.open_id.slice(0, 8);

  try {
    if (post.media_type === "PHOTO") return await processPhoto(post, startedAt);

    if (!post.video_path) {
      return (await fail(post, "動画が保存されていません"));
    }

    const token = await ensureToken(post.open_id);
    if (!token) {
      return await fail(post, "アカウントのログイン情報が無効です。再ログインしてください");
    }

    // 1) 保管してある動画を取り出す
    const dl = await supabaseAdmin.storage.from(BUCKET).download(post.video_path);
    if (dl.error || !dl.data) {
      return await fail(post, `動画を読み込めませんでした: ${dl.error?.message ?? "不明"}`);
    }
    const blob = dl.data;
    const size = blob.size;

    // 2) TikTokに投稿の枠を作る
    const plan = planChunks(size);
    const initRes = await fetch("https://open.tiktokapis.com/v2/post/publish/video/init/", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({
        post_info: {
          title: post.title || "",
          privacy_level: post.privacy_level || "SELF_ONLY",
          disable_comment: !!post.disable_comment,
          disable_duet: !!post.disable_duet,
          disable_stitch: !!post.disable_stitch,
          brand_content_toggle: !!post.brand_content_toggle,
          brand_organic_toggle: !!post.brand_organic_toggle,
        },
        source_info: {
          source: "FILE_UPLOAD",
          video_size: size,
          chunk_size: plan.chunk_size,
          total_chunk_count: plan.total_chunk_count,
        },
      }),
    });
    const initData = await initRes.json();
    if (initData.error && initData.error.code !== "ok") {
      return await fail(post, `TikTokが投稿を受け付けませんでした: ${initData.error.message}`);
    }

    // 3) 動画をTikTokへ送る（分割ルールに従って順番に）
    // 保存したファイルの形式に合わせる（MOVをmp4として送ると処理に失敗することがある）
    const ext = post.video_path.split(".").pop()?.toLowerCase();
    const contentType =
      ext === "mov" ? "video/quicktime" : ext === "webm" ? "video/webm" : "video/mp4";
    const buf = new Uint8Array(await blob.arrayBuffer());
    for (const { start, end } of chunkRanges(size, plan)) {
      const put = await fetch(initData.data.upload_url, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          "Content-Range": `bytes ${start}-${end}/${size}`,
        },
        body: buf.slice(start, end + 1),
      });
      if (!put.ok) {
        return await fail(post, `動画の送信に失敗しました (${put.status})`);
      }
    }

    // 4) TikTokに渡し終えた。結果の確認へ進む（動画・写真で共通）
    return await afterSend(post, token, initData.data?.publish_id, startedAt, label, {
      size_mb: Number((size / 1048576).toFixed(1)),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 時間切れはサイズが原因のことが多いので、理由を具体的に残す
    const hint =
      post.video_size && post.video_size > SIZE_WARN_BYTES
        ? `${msg}（動画が大きい可能性があります: ${(post.video_size / 1048576).toFixed(0)}MB）`
        : msg;
    return (await fail(post, hint));
  }
}

export async function GET(req: NextRequest) {
  return handle(req);
}

export async function POST(req: NextRequest) {
  return handle(req);
}
