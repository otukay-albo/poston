"use client";

import { useState, useRef, useEffect } from "react";
import AppShell from "../components/AppShell";
import AccountAvatar from "../components/AccountAvatar";
import TzClock from "../components/TzClock";
import ScheduleCalendar from "../components/ScheduleCalendar";
import PhotoPostForm from "../components/PhotoPostForm";
import { getValidAccessToken, clearToken, setAccountProfile, getTeamKey } from "../lib/tiktokToken";
import { fetchAutoPosts, type AutoPost } from "../lib/schedule";
import { TZ, useTz, getTz, tzDefaultDateTime, zonedToUTC, utcToZoned, convertZoned, type TzKey } from "../lib/tz";
import { chunkRanges } from "../lib/chunk";

const 公開設定ラベル: Record<string, string> = {
  PUBLIC_TO_EVERYONE: "全員に公開",
  MUTUAL_FOLLOW_FRIENDS: "相互フォロワーのみ",
  FOLLOWER_OF_CREATOR: "フォロワーのみ",
  SELF_ONLY: "自分のみ（非公開）",
};

// TikTok Content Posting API の監査は 2026-11-04 に承認済み（Approved）。
// 「非公開アカウント＋自分のみ」の制限は解除され、公開範囲は
// creator_info が返す選択肢（アカウント設定に依存）がそのまま使える。
const 審査済み = true;

type ステップ = "編集" | "確認" | "完了";

// 予約投稿で預かれる動画の上限。保管場所（Supabase無料プラン）の1ファイルあたりの上限に合わせる
const 予約の上限バイト = 50 * 1024 * 1024;

export default function 投稿ページ() {
  const [ステップ, setステップ] = useState<ステップ>("編集");
  const [動画ファイル, set動画ファイル] = useState<File | null>(null);
  const [動画URL, set動画URL] = useState<string | null>(null);
  const [タイトル, setタイトル] = useState("");
  const [公開設定, set公開設定] = useState("");
  // TikTok UXガイドライン: 「許可する」形式で、初期状態は全て未チェック
  const [コメント許可, setコメント許可] = useState(false);
  const [デュエット許可, setデュエット許可] = useState(false);
  const [スティッチ許可, setスティッチ許可] = useState(false);
  // 商用コンテンツ開示（既定オフ）
  const [商用開示, set商用開示] = useState(false);
  const [自社ブランド, set自社ブランド] = useState(false);
  const [タイアップ, setタイアップ] = useState(false);
  const [投稿中, set投稿中] = useState(false);
  const [進捗, set進捗] = useState("");
  const [エラー, setエラー] = useState("");
  const [アカウント名, setアカウント名] = useState("");
  const [アバター, setアバター] = useState("");
  const [公開設定候補, set公開設定候補] = useState<string[]>([]);
  const [コメント不可, setコメント不可] = useState(false);
  const [デュエット不可, setデュエット不可] = useState(false);
  const [スティッチ不可, setスティッチ不可] = useState(false);
  const [再ログイン必要, set再ログイン必要] = useState(false);
  const [読込中, set読込中] = useState(true);
  const [アカウントID, setアカウントID] = useState("");
  const [投稿タイミング, set投稿タイミング] = useState<"now" | "schedule" | "draft">("now");
  const [予約日付, set予約日付] = useState("");
  const [予約時刻, set予約時刻] = useState("");
  const [予約一覧, set予約一覧] = useState<AutoPost[]>([]);
  const [タブ, setタブ] = useState<"post" | "calendar">("post");
  // 投稿する内容の種類（動画 / 写真）
  const [種類, set種類] = useState<"video" | "photo">("video");
  const fileRef = useRef<HTMLInputElement>(null);
  const [tz] = useTz();
  const 前のtz = useRef<TzKey | null>(null);

  // タイムゾーンを切り替えたら、入力中の予約日時を「同じ瞬間」のまま新しい表記へ移す
  // （例: LA 9:00 と入力済みで日本時間に切り替えると、翌日 2:00 と表示される）
  useEffect(() => {
    const prev = 前のtz.current;
    前のtz.current = tz;
    if (!prev || prev === tz || !予約日付 || !予約時刻) return;
    const c = convertZoned(予約日付, 予約時刻, prev, tz);
    set予約日付(c.date);
    set予約時刻(c.time);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tz]);

  // URLの ?tab=calendar で予約カレンダータブを直接開けるようにする
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    if (p.get("tab") === "calendar") setタブ("calendar");
  }, []);

  useEffect(() => {
    (async () => {
      const token = await getValidAccessToken();
      if (!token) {
        set再ログイン必要(true);
        set読込中(false);
        return;
      }
      setアカウントID(token.open_id);
      // サーバーに登録済みの予約（自動投稿されるもの）を読み込む
      fetchAutoPosts().then((r) => { if (r.ok) set予約一覧(r.posts); });
      // 初期値は、選択中のタイムゾーンでの現在日時
      前のtz.current = getTz();
      const def = tzDefaultDateTime(getTz());
      set予約日付(def.date);
      set予約時刻(def.time);
      try {
        const d = await fetch("/api/creator-info", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ access_token: token.access_token }),
        }).then((r) => r.json());
        if (d.error) {
          // 投稿権限（video.publish）が無い旧トークン → 再ログインが必要
          set再ログイン必要(true);
          return;
        }
        if (d.creator_nickname) setアカウント名(d.creator_nickname);
        if (d.creator_avatar_url) setアバター(d.creator_avatar_url);
        // アカウント切替UIの表示用に名前・アイコンを保存
        setAccountProfile(token.open_id, d.creator_nickname, d.creator_avatar_url);
        // TikTok UXガイドライン: creator_info の privacy_level_options をそのまま表示し、
        // デフォルト値は設定しない（ユーザーが必ず手動で選択する）
        set公開設定候補(d.privacy_level_options || []);
        setコメント不可(!!d.comment_disabled);
        setデュエット不可(!!d.duet_disabled);
        setスティッチ不可(!!d.stitch_disabled);
      } catch {
        set再ログイン必要(true);
      } finally {
        set読込中(false);
      }
    })();
  }, []);

  const 再ログイン = () => {
    clearToken();
    window.location.href = "/login";
  };

  const ファイル選択 = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (動画URL) URL.revokeObjectURL(動画URL);
    set動画ファイル(file);
    set動画URL(URL.createObjectURL(file));
    setエラー("");
  };

  const 動画削除 = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (動画URL) URL.revokeObjectURL(動画URL);
    set動画ファイル(null);
    set動画URL(null);
    setエラー("");
    if (fileRef.current) fileRef.current.value = "";
  };

  const 投稿実行 = async () => {
    if (!動画ファイル) return;

    // 「予約する」の場合は、動画をサーバーに預けて予約を登録する。
    // 予約時刻にはブラウザが閉じているため、サーバー側が投稿を実行する。
    if (投稿タイミング === "schedule") {
      const key = getTeamKey();
      if (!key) {
        setエラー("予約投稿にはチーム同期の設定が必要です。サイドバー左下の「チーム同期を設定」から設定してください。");
        return;
      }
      set投稿中(true);
      setエラー("");
      try {
        // 1) アップロード先を発行してもらう（Vercelを経由せず直接送るため）
        set進捗("動画を保存中...");
        const urlRes = await fetch("/api/schedule/upload-url", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-team-key": key },
          body: JSON.stringify({ filename: 動画ファイル.name }),
        });
        const urlData = await urlRes.json();
        if (!urlRes.ok) throw new Error(urlData.error || "保存先を用意できませんでした");

        // 2) 動画をSupabase Storageへ直接アップロード
        const up = await fetch(urlData.signedUrl, {
          method: "PUT",
          headers: { "Content-Type": 動画ファイル.type || "video/mp4" },
          body: 動画ファイル,
        });
        if (!up.ok) throw new Error(`動画の保存に失敗しました (${up.status})`);

        // 3) 予約を登録（選択中のタイムゾーンの日時をUTCに変換して保存）
        set進捗("予約を登録中...");
        const run_at = zonedToUTC(予約日付, 予約時刻, tz);
        const res = await fetch("/api/schedule", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-team-key": key },
          body: JSON.stringify({
            open_id: アカウントID,
            account_name: アカウント名,
            run_at,
            title: タイトル,
            privacy_level: 公開設定,
            disable_comment: !コメント許可 || コメント不可,
            disable_duet: !デュエット許可 || デュエット不可,
            disable_stitch: !スティッチ許可 || スティッチ不可,
            brand_content_toggle: 商用開示 && タイアップ,
            brand_organic_toggle: 商用開示 && 自社ブランド,
            video_path: urlData.path,
            video_size: 動画ファイル.size,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "予約の登録に失敗しました");

        fetchAutoPosts().then((r) => { if (r.ok) set予約一覧(r.posts); });
        setステップ("完了");
      } catch (e) {
        setエラー(e instanceof Error ? e.message : String(e));
      } finally {
        set進捗("");
        set投稿中(false);
      }
      return;
    }

    set投稿中(true);
    setエラー("");

    const token = await getValidAccessToken();
    if (!token) {
      setエラー("ログインが必要です");
      set投稿中(false);
      return;
    }

    const access_token = token.access_token;

    try {
      // ステップ1: TikTokにアップロード先URLを発行してもらう
      // 下書き送信(video.upload)と公開投稿(video.publish)でエンドポイントが異なる
      const 下書き = 投稿タイミング === "draft";
      const initRes = await fetch(下書き ? "/api/upload-draft" : "/api/post", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          下書き
            ? { access_token, video_size: 動画ファイル.size }
            : {
                access_token,
                title: タイトル,
                privacy_level: 公開設定,
                // 「許可する」がオフ、またはアカウント側で不可の場合は無効化して送る
                disable_comment: !コメント許可 || コメント不可,
                disable_duet: !デュエット許可 || デュエット不可,
                disable_stitch: !スティッチ許可 || スティッチ不可,
                video_size: 動画ファイル.size,
                brand_content_toggle: 商用開示 && タイアップ,
                brand_organic_toggle: 商用開示 && 自社ブランド,
              }
        ),
      });
      const initData = await initRes.json();
      if (!initRes.ok || initData.error) {
        const codeStr = initData.code ? `［${initData.code}］` : "";
        // 原因切り分けのため、送信した値も表示する
        const sent = initData.sent
          ? `\n送信値: 動画=${(initData.sent.video_size / 1024 / 1024).toFixed(2)}MB (${initData.sent.video_size}B) / chunk=${initData.sent.chunk_size}B / 個数=${initData.sent.total_chunk_count}`
          : "";
        setエラー((initData.error || `${下書き ? "下書き送信" : "投稿"}の初期化に失敗しました (${initRes.status})`) + codeStr + sent);
        set投稿中(false);
        return;
      }

      // ステップ2: 動画をTikTokへ直接アップロード（Vercelを経由しない）
      // TikTokの分割ルールに従い、必要なら複数チャンクを順番に送る
      const size = 動画ファイル.size;
      const plan = {
        chunk_size: initData.chunk_size || size,
        total_chunk_count: initData.total_chunk_count || 1,
      };
      const ranges = chunkRanges(size, plan);
      const contentType = 動画ファイル.type || "video/mp4";

      for (let i = 0; i < ranges.length; i++) {
        const { start, end } = ranges[i];
        if (ranges.length > 1) set進捗(`アップロード中 ${i + 1}/${ranges.length}`);
        const putRes = await fetch(initData.upload_url, {
          method: "PUT",
          headers: {
            "Content-Type": contentType,
            "Content-Range": `bytes ${start}-${end}/${size}`,
          },
          body: 動画ファイル.slice(start, end + 1),
        });
        if (!putRes.ok) {
          setエラー(`動画のアップロードに失敗しました (${putRes.status})`);
          set進捗("");
          set投稿中(false);
          return;
        }
      }
      set進捗("");

      setステップ("完了");
    } catch (e) {
      setエラー("投稿に失敗しました: " + (e instanceof Error ? e.message : String(e)));
    } finally {
      set投稿中(false);
    }
  };

  const リセット = () => {
    if (動画URL) URL.revokeObjectURL(動画URL);
    setステップ("編集");
    set動画ファイル(null);
    set動画URL(null);
    setタイトル("");
    set公開設定("");
    setエラー("");
    setコメント許可(false);
    setデュエット許可(false);
    setスティッチ許可(false);
    set商用開示(false);
    set自社ブランド(false);
    setタイアップ(false);
    set投稿タイミング("now");
    const def = tzDefaultDateTime(getTz());
    set予約日付(def.date);
    set予約時刻(def.time);
    if (fileRef.current) fileRef.current.value = "";
  };

  // 予約では動画をいったん保管場所に置く。無料プランの上限（1ファイル50MB）を超えると保存できない
  const 予約サイズ超過 =
    投稿タイミング === "schedule" && !!動画ファイル && 動画ファイル.size > 予約の上限バイト;

  // 下部ミニリスト用：これから自動投稿される予約を直近5件（表示は選択中のタイムゾーン）
  const 今後の予約 = 予約一覧
    .filter((s) => s.status === "予約")
    .sort((a, b) => a.run_at.localeCompare(b.run_at))
    .slice(0, 5)
    .map((s) => ({ ...s, ...utcToZoned(s.run_at, tz) }));
  const 予約日表示 = (d: string) => {
    const [y, m, day] = d.split("-").map(Number);
    const wd = ["日", "月", "火", "水", "木", "金", "土"][new Date(y, m - 1, day).getDay()];
    return `${m}/${day}(${wd})`;
  };

  return (
    <AppShell current="post" title="投稿">
      {/* タブ：投稿 / 予約カレンダー */}
      <div className="max-w-6xl mx-auto w-full px-6 md:px-10 pt-4">
        <div className="inline-flex bg-gray-100 dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-full p-0.5">
          {([["post", "投稿"], ["calendar", "予約カレンダー"]] as const).map(([v, l]) => (
            <button
              key={v}
              onClick={() => setタブ(v)}
              className={`px-4 py-1.5 rounded-full text-sm transition ${
                タブ === v
                  ? "bg-black dark:bg-white text-white dark:text-black font-bold"
                  : "text-gray-500 dark:text-gray-400 hover:text-black dark:hover:text-white"
              }`}
            >
              {l}
            </button>
          ))}
        </div>
      </div>

      {タブ === "calendar" && <ScheduleCalendar onNewPost={() => setタブ("post")} />}

      {タブ === "post" && (
      <div className="flex-1 max-w-xl mx-auto w-full px-6 py-6">
        <div className="flex items-center justify-between mb-8">
          <div>
            <div className="flex items-center gap-2">
              <svg viewBox="0 0 24 24" className="w-6 h-6 fill-current shrink-0">
                <path d="M19.59 6.69a4.83 4.83 0 01-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 01-2.88 2.5 2.89 2.89 0 01-2.89-2.89 2.89 2.89 0 012.89-2.89c.28 0 .54.04.79.1V9.01a6.33 6.33 0 00-.79-.05 6.34 6.34 0 00-6.34 6.34 6.34 6.34 0 006.34 6.34 6.34 6.34 0 006.33-6.34V8.69a8.26 8.26 0 004.84 1.56V6.79a4.85 4.85 0 01-1.07-.1z"/>
              </svg>
              <span className="font-bold text-lg">TikTokに投稿</span>
            </div>
            <TzClock size="lg" className="mt-2" />
          </div>
          {アカウント名 && (
            <div className="flex items-center gap-2 bg-gray-100 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-full px-3 py-1.5">
              <AccountAvatar src={アバター} name={アカウント名} size={24} />
              <span className="text-sm font-medium">{アカウント名}</span>
            </div>
          )}
        </div>

        {読込中 && (
          <div className="flex items-center justify-center py-20">
            <div className="w-8 h-8 border-4 border-black dark:border-white border-t-transparent rounded-full animate-spin"></div>
          </div>
        )}

        {!読込中 && 再ログイン必要 && (
          <div className="bg-yellow-50 dark:bg-yellow-950/40 border border-yellow-300 dark:border-yellow-800 rounded-xl p-8 text-center space-y-4">
            <p className="text-4xl">🔑</p>
            <p className="font-bold text-lg">投稿するには再ログインが必要です</p>
            <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed">
              現在のログインには投稿権限（video.publish）が含まれていません。<br />
              一度ログアウトし、投稿権限を許可した状態でログインし直してください。
            </p>
            <button
              onClick={再ログイン}
              className="bg-black dark:bg-white text-white dark:text-black rounded-full px-8 py-3 text-sm font-bold hover:opacity-80 transition"
            >
              再ログインする
            </button>
          </div>
        )}

        {/* 動画 / 写真 の切り替え（入力を始める前の画面でだけ選べる） */}
        {!読込中 && !再ログイン必要 && (種類 === "photo" || ステップ === "編集") && (
          <div className="inline-flex bg-gray-100 dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-full p-0.5 mb-6">
            {([
              { v: "video", l: "動画" },
              { v: "photo", l: "写真" },
            ] as const).map((o) => (
              <button
                key={o.v}
                type="button"
                onClick={() => set種類(o.v)}
                className={`px-5 py-1.5 rounded-full text-sm transition ${
                  種類 === o.v
                    ? "bg-black dark:bg-white text-white dark:text-black font-bold"
                    : "text-gray-500 dark:text-gray-400 hover:text-black dark:hover:text-white"
                }`}
              >
                {o.l}
              </button>
            ))}
          </div>
        )}

        {!読込中 && !再ログイン必要 && 種類 === "photo" && (
          <PhotoPostForm 公開設定候補={公開設定候補} コメント不可={コメント不可} />
        )}

        {種類 === "video" && !読込中 && !再ログイン必要 && ステップ === "編集" && (
          <div className="space-y-6">
            <div className="relative border-2 border-dashed border-gray-300 dark:border-gray-700 rounded-xl p-10 text-center transition hover:border-gray-500 dark:hover:border-gray-400">
              {動画URL ? (
                <>
                  <video src={動画URL} className="max-h-52 mx-auto rounded-lg" controls />
                  <button
                    onClick={動画削除}
                    aria-label="動画を削除"
                    className="absolute top-3 right-3 w-8 h-8 rounded-full bg-black/70 text-white flex items-center justify-center hover:bg-black transition"
                  >
                    ✕
                  </button>
                  <div className="mt-4 flex items-center justify-center gap-4">
                    <button
                      onClick={() => fileRef.current?.click()}
                      className="text-sm text-gray-500 dark:text-gray-400 underline hover:text-black dark:hover:text-white"
                    >
                      別の動画に変更
                    </button>
                    <button
                      onClick={動画削除}
                      className="text-sm text-red-500 underline hover:text-red-600"
                    >
                      削除
                    </button>
                  </div>
                </>
              ) : (
                <div onClick={() => fileRef.current?.click()} className="cursor-pointer">
                  <p className="text-3xl mb-3">🎬</p>
                  <p className="font-bold mb-1">動画を選択してください</p>
                  <p className="text-gray-500 dark:text-gray-400 text-sm">MP4形式・最大500MB</p>
                </div>
              )}
              <input ref={fileRef} type="file" accept="video/*" className="hidden" onChange={ファイル選択} />
            </div>

            <div>
              <label className="block text-sm text-gray-500 dark:text-gray-400 mb-2">タイトル・キャプション</label>
              <textarea
                value={タイトル}
                onChange={(e) => setタイトル(e.target.value)}
                placeholder="#ハッシュタグ を含めて入力"
                rows={3}
                maxLength={2200}
                className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg px-4 py-3 text-sm resize-none focus:outline-none focus:border-gray-500 dark:focus:border-gray-400"
              />
              <p className="text-xs text-gray-400 dark:text-gray-600 text-right mt-1">{タイトル.length} / 2200</p>
            </div>

            <div className={投稿タイミング === "draft" ? "hidden" : ""}>
              <label className="block text-sm text-gray-500 dark:text-gray-400 mb-2">公開設定</label>
              <select
                value={公開設定}
                onChange={(e) => set公開設定(e.target.value)}
                className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg px-4 py-3 text-sm"
              >
                <option value="" disabled>公開範囲を選択してください</option>
                {公開設定候補.map((v) => (
                  <option key={v} value={v}>{公開設定ラベル[v] || v}</option>
                ))}
              </select>
              {!審査済み && (
                <p className="text-xs text-gray-400 dark:text-gray-600 mt-2 leading-relaxed">
                  ※ TikTok審査前のため、①投稿アカウントを「非公開アカウント」に設定し、②公開範囲「自分のみ」を選択した場合のみ投稿できます。公開投稿には審査（App review）の通過が必要です。
                </p>
              )}
              {審査済み && 公開設定候補.length === 1 && 公開設定候補[0] === "SELF_ONLY" && (
                <p className="text-xs text-gray-400 dark:text-gray-600 mt-2 leading-relaxed">
                  ※ このアカウントは「非公開アカウント」に設定されているため、公開範囲は「自分のみ」のみ選べます。公開投稿したい場合は、TikTokアプリの設定とプライバシーから非公開アカウントをオフにしてください。
                </p>
              )}
            </div>

            <div>
              <label className="block text-sm text-gray-500 dark:text-gray-400 mb-3">インタラクション設定</label>
              <div className="space-y-3">
                {[
                  { label: "コメントを許可する", value: コメント許可, set: setコメント許可, locked: コメント不可 },
                  { label: "デュエットを許可する", value: デュエット許可, set: setデュエット許可, locked: デュエット不可 },
                  { label: "スティッチを許可する", value: スティッチ許可, set: setスティッチ許可, locked: スティッチ不可 },
                ].map((item) => (
                  <label key={item.label} className={`flex items-center gap-3 ${item.locked ? "opacity-50" : "cursor-pointer"}`}>
                    <input
                      type="checkbox"
                      checked={item.locked ? false : item.value}
                      disabled={item.locked}
                      onChange={(e) => item.set(e.target.checked)}
                      className="w-4 h-4"
                    />
                    <span className="text-sm text-gray-700 dark:text-gray-300">
                      {item.label}
                      {item.locked && <span className="text-xs text-gray-400 ml-1">（このアカウントでは利用できません）</span>}
                    </span>
                  </label>
                ))}
              </div>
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
                  className={`relative w-11 h-6 rounded-full shrink-0 transition ${
                    商用開示 ? "bg-black dark:bg-white" : "bg-gray-300 dark:bg-gray-700"
                  }`}
                >
                  <span
                    className={`absolute top-0.5 w-5 h-5 rounded-full bg-white dark:bg-black transition-all ${
                      商用開示 ? "left-[1.375rem]" : "left-0.5"
                    }`}
                  />
                </button>
              </div>

              {商用開示 && (
                <div className="mt-3 space-y-3 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-4">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={自社ブランド}
                      onChange={(e) => set自社ブランド(e.target.checked)}
                      className="w-4 h-4 mt-0.5"
                    />
                    <span className="text-sm">
                      あなたのブランド
                      <span className="block text-xs text-gray-500 dark:text-gray-400">
                        自分のビジネス・商品・サービスを宣伝する場合
                      </span>
                    </span>
                  </label>
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={タイアップ}
                      onChange={(e) => setタイアップ(e.target.checked)}
                      className="w-4 h-4 mt-0.5"
                    />
                    <span className="text-sm">
                      ブランドコンテンツ（タイアップ）
                      <span className="block text-xs text-gray-500 dark:text-gray-400">
                        第三者のブランドから対価を受けて宣伝する場合
                      </span>
                    </span>
                  </label>

                  {!自社ブランド && !タイアップ && (
                    <p className="text-xs text-red-500">
                      「あなたのブランド」または「ブランドコンテンツ」のいずれかを選択してください。
                    </p>
                  )}
                  {(自社ブランド || タイアップ) && (
                    <p className="text-xs text-gray-600 dark:text-gray-300">
                      この投稿は{タイアップ ? "「Paid partnership（タイアップ投稿）」" : "「Promotional content（プロモーションコンテンツ）」"}として表示されます。
                    </p>
                  )}
                  {タイアップ && 公開設定 === "SELF_ONLY" && (
                    <p className="text-xs text-red-500">
                      ブランドコンテンツは「自分のみ（非公開）」では投稿できません。公開範囲を変更してください。
                    </p>
                  )}
                  {タイアップ && (
                    <p className="text-[11px] text-gray-400 dark:text-gray-600">
                      ブランドコンテンツを投稿することで、TikTokの
                      <a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noreferrer" className="underline">ブランデッドコンテンツポリシー</a>
                      に同意したものとみなされます。
                    </p>
                  )}
                </div>
              )}
            </div>

            <div>
              <label className="block text-sm text-gray-500 dark:text-gray-400 mb-2">投稿タイミング</label>
              <div className="flex gap-2">
                {([
                  { v: "now", l: "今すぐ投稿" },
                  { v: "schedule", l: "予約する" },
                  { v: "draft", l: "下書きに送る" },
                ] as const).map((o) => (
                  <button
                    key={o.v}
                    type="button"
                    onClick={() => set投稿タイミング(o.v)}
                    className={`flex-1 rounded-lg border px-3 py-2.5 text-sm transition ${
                      投稿タイミング === o.v
                        ? "border-black dark:border-white bg-black dark:bg-white text-white dark:text-black font-bold"
                        : "border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:border-gray-500 dark:hover:border-gray-400"
                    }`}
                  >
                    {o.l}
                  </button>
                ))}
              </div>
              {投稿タイミング === "schedule" && (
                <div className="mt-3 space-y-2">
                  <div className="flex gap-3">
                    <div className="flex-1">
                      <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">日付（{TZ[tz].label}）</label>
                      <input
                        type="date"
                        value={予約日付}
                        onChange={(e) => set予約日付(e.target.value)}
                        className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 text-sm"
                      />
                    </div>
                    <div className="w-36">
                      <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">時刻（{TZ[tz].label}）</label>
                      <input
                        type="time"
                        value={予約時刻}
                        onChange={(e) => set予約時刻(e.target.value)}
                        className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg px-3 py-2 text-sm"
                      />
                    </div>
                  </div>
                  <p className="text-xs text-gray-400 dark:text-gray-600 leading-relaxed">
                    ※ 動画はPostonに一時保存され、指定時刻になると自動でTikTokに投稿されます（投稿後に削除）。ブラウザを閉じていても実行されます。
                  </p>
                  {/* 保管場所（無料プラン）は1ファイル50MBまで。超える動画は保存できないので、予約自体を止める */}
                  {予約サイズ超過 && (
                    <p className="text-xs text-red-600 dark:text-red-400 leading-relaxed bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg p-3">
                      この動画は {(動画ファイル!.size / 1048576).toFixed(0)}MB あり、予約できません（予約できるのは50MBまでです）。
                      書き出し設定でビットレートを下げて小さくするか、「今すぐ投稿」をご利用ください。
                    </p>
                  )}
                </div>
              )}
              {投稿タイミング === "draft" && (
                <p className="mt-3 text-xs text-gray-500 dark:text-gray-400 leading-relaxed bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-800 rounded-lg p-3">
                  動画をTikTokアプリの<strong>下書き</strong>に送ります。公開はされません。TikTokアプリの通知から下書きを開き、音楽やエフェクトを追加してご自身で投稿してください。
                </p>
              )}
            </div>

            <div className="flex gap-3 pt-2">
              <a href="/dashboard" className="flex-1 text-center border border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 rounded-full py-3 text-sm hover:border-black dark:hover:border-white hover:text-black dark:hover:text-white transition">
                キャンセル
              </a>
              <button
                onClick={() => setステップ("確認")}
                disabled={
                  !動画ファイル ||
                  // 下書き送信はTikTokアプリ側で設定するため公開範囲は不要
                  (投稿タイミング !== "draft" && !公開設定) ||
                  (投稿タイミング === "schedule" && (!予約日付 || !予約時刻)) ||
                  予約サイズ超過 ||
                  // 商用開示オンなら、いずれかの種別を選ぶまで進めない
                  (商用開示 && !自社ブランド && !タイアップ) ||
                  // ブランドコンテンツは非公開で投稿できない
                  (商用開示 && タイアップ && 公開設定 === "SELF_ONLY")
                }
                className="flex-1 bg-black dark:bg-white text-white dark:text-black rounded-full py-3 text-sm font-bold disabled:opacity-30 hover:opacity-80 transition"
              >
                内容を確認する
              </button>
            </div>

            <p className="text-xs text-gray-400 dark:text-gray-600 text-center">
              投稿することで、TikTokの
              <a href="https://www.tiktok.com/legal/terms-of-service" target="_blank" rel="noreferrer" className="underline hover:text-gray-600 dark:hover:text-gray-400">利用規約</a>
              および
              <a href="https://www.tiktok.com/legal/privacy-policy" target="_blank" rel="noreferrer" className="underline hover:text-gray-600 dark:hover:text-gray-400">プライバシーポリシー</a>
              に同意したものとみなされます。
            </p>

            <div className="pt-6 border-t border-gray-200 dark:border-gray-800">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-sm font-bold">📅 今後の予約</h2>
                <button onClick={() => setタブ("calendar")} className="text-xs text-gray-500 dark:text-gray-400 underline hover:text-black dark:hover:text-white">
                  カレンダーで見る →
                </button>
              </div>
              {今後の予約.length === 0 ? (
                <p className="text-xs text-gray-400 dark:text-gray-600">予約はありません</p>
              ) : (
                <div className="space-y-1.5">
                  {今後の予約.map((s) => (
                    <div key={s.id} className="flex items-center gap-3 text-sm bg-gray-50 dark:bg-gray-900 rounded-lg px-3 py-2">
                      <span className="tabular-nums text-gray-600 dark:text-gray-300 shrink-0">{予約日表示(s.date)} {s.time}</span>
                      <span className="text-gray-500 dark:text-gray-400 shrink-0 max-w-[7rem] truncate">{s.account_name || ""}</span>
                      <span className="truncate text-gray-600 dark:text-gray-300">{s.title || "（無題）"}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {種類 === "video" && !再ログイン必要 && ステップ === "確認" && (
          <div className="space-y-6">
            <h2 className="font-bold text-lg">投稿内容の確認</h2>

            {動画URL && (
              <video src={動画URL} className="w-full rounded-xl max-h-64 object-contain bg-gray-100 dark:bg-gray-900" controls />
            )}

            <div className="bg-gray-50 dark:bg-gray-900 rounded-xl divide-y divide-gray-200 dark:divide-gray-800 text-sm">
              {[
                {
                  label: "投稿タイミング",
                  value:
                    投稿タイミング === "now" ? "今すぐ投稿"
                    : 投稿タイミング === "draft" ? "TikTokの下書きに送る"
                    : `予約 ${予約日付} ${予約時刻}（${TZ[tz].label}）`,
                },
                { label: "タイトル", value: タイトル || "（未入力）" },
                ...(投稿タイミング === "draft"
                  ? []
                  : [
                      { label: "公開設定", value: 公開設定ラベル[公開設定] || 公開設定 },
                      { label: "コメント", value: コメント不可 ? "利用不可" : コメント許可 ? "許可" : "不許可" },
                      { label: "デュエット", value: デュエット不可 ? "利用不可" : デュエット許可 ? "許可" : "不許可" },
                      { label: "スティッチ", value: スティッチ不可 ? "利用不可" : スティッチ許可 ? "許可" : "不許可" },
                      {
                        label: "商用コンテンツ開示",
                        value: !商用開示 ? "なし"
                          : [自社ブランド && "あなたのブランド", タイアップ && "ブランドコンテンツ"].filter(Boolean).join("・"),
                      },
                    ]),
              ].map((row) => (
                <div key={row.label} className="flex justify-between px-5 py-3">
                  <span className="text-gray-500 dark:text-gray-400">{row.label}</span>
                  <span className="max-w-xs text-right">{row.value}</span>
                </div>
              ))}
            </div>

            {エラー && (
              <div className="bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-xl p-4 text-red-600 dark:text-red-400 text-sm whitespace-pre-wrap break-all">
                {エラー}
              </div>
            )}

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
              <p className="text-xs text-gray-400 dark:text-gray-600">
                ※ TikTok側での処理に数分かかる場合があります。
              </p>
            </div>

            <div className="flex gap-3">
              <button
                onClick={() => setステップ("編集")}
                className="flex-1 border border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 rounded-full py-3 text-sm hover:border-black dark:hover:border-white transition"
              >
                編集に戻る
              </button>
              <button
                onClick={投稿実行}
                disabled={投稿中}
                className="flex-1 bg-black dark:bg-white text-white dark:text-black rounded-full py-3 text-sm font-bold disabled:opacity-30 hover:opacity-80 transition"
              >
                {投稿中 ? (進捗 || "送信中...")
                  : 投稿タイミング === "schedule" ? "予約を保存する"
                  : 投稿タイミング === "draft" ? "TikTokの下書きに送る"
                  : "TikTokに投稿する"}
              </button>
            </div>
          </div>
        )}

        {種類 === "video" && ステップ === "完了" && (
          <div className="text-center py-20">
            <p className="text-5xl mb-4">
              {投稿タイミング === "schedule" ? "📅" : 投稿タイミング === "draft" ? "📥" : "✅"}
            </p>
            <h2 className="text-2xl font-bold mb-2">
              {投稿タイミング === "schedule" ? "予約を保存しました"
                : 投稿タイミング === "draft" ? "下書きに送信しました"
                : "投稿が完了しました"}
            </h2>
            <p className="text-gray-500 dark:text-gray-400 mb-8 max-w-sm mx-auto leading-relaxed">
              {投稿タイミング === "schedule"
                ? `${予約日付} ${予約時刻}（${TZ[tz].label}）で予約カレンダーに登録しました`
                : 投稿タイミング === "draft"
                ? "TikTokアプリの通知から下書きを開き、音楽やエフェクトを追加してご自身で投稿してください。処理に数分かかる場合があります。"
                : "TikTokに動画を投稿しました。処理に数分かかる場合があります。"}
            </p>
            <div className="flex gap-3 justify-center">
              {投稿タイミング === "schedule" ? (
                <button
                  onClick={() => setタブ("calendar")}
                  className="border border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 rounded-full px-6 py-3 text-sm hover:border-black dark:hover:border-white transition"
                >
                  カレンダーを見る
                </button>
              ) : (
                <a
                  href="/dashboard"
                  className="border border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 rounded-full px-6 py-3 text-sm hover:border-black dark:hover:border-white transition"
                >
                  ダッシュボードへ
                </a>
              )}
              <button
                onClick={リセット}
                className="bg-black dark:bg-white text-white dark:text-black rounded-full px-6 py-3 text-sm font-bold hover:opacity-80 transition"
              >
                続けて投稿する
              </button>
            </div>
          </div>
        )}
      </div>
      )}

      <footer className="border-t border-gray-200 dark:border-gray-800 text-gray-400 dark:text-gray-600 text-sm text-center py-6">
        © 2026 Poston
      </footer>
    </AppShell>
  );
}
