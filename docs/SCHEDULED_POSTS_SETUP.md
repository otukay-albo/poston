# 自動投稿のセットアップ手順

予約投稿をサーバー側で自動実行するための初期設定。**一度だけ**行う。

---

## 1. Supabase にテーブルを作る

Supabase → 左メニュー **SQL Editor** → **New query** → 以下を貼り付けて **Run**。

```sql
create table scheduled_posts (
  id uuid primary key default gen_random_uuid(),
  open_id text not null,              -- 投稿先のTikTokアカウント
  account_name text,                  -- 表示用の名前
  run_at timestamptz not null,        -- 投稿する時刻（UTCで保存）
  title text default '',              -- キャプション
  privacy_level text default 'SELF_ONLY',
  disable_comment boolean default true,
  disable_duet boolean default true,
  disable_stitch boolean default true,
  brand_content_toggle boolean default false,
  brand_organic_toggle boolean default false,
  video_path text,                    -- Storage上の動画の場所
  video_size bigint,
  status text default '予約',          -- 予約 / 処理中 / 投稿済み / 失敗
  error text,                         -- 失敗した理由
  attempts int default 0,             -- 試行回数
  posted_at timestamptz,
  created_at timestamptz default now()
);

create index scheduled_posts_due on scheduled_posts (status, run_at);
```

続けて、**必ず保護（RLS）を有効にする**。同じ SQL Editor で実行：

```sql
alter table scheduled_posts enable row level security;
```

これを忘れると、ブラウザに配信される公開キーだけで誰でもこのテーブルを読み書きできてしまう。
Postonのサーバーは専用キー（`SUPABASE_SERVICE_ROLE_KEY`）でアクセスするため、有効にしても動作は変わらない。

---

### 1-2. 列を足す（2026-12-09 追加・2026-12-17 拡張）

次の機能のために、列が必要。**1回のSQLでまとめて足す**（何度実行しても安全）。
- 「投稿済み」を、TikTokが完了を確認してからにする（`publish_id` など）
- 写真の予約投稿（`media_type` `photo_paths` `description`）
- スプレッドシートからの登録（`source` `external_ref`）

Supabase → **SQL Editor** → 新しいクエリに貼って **Run**。

```sql
alter table scheduled_posts
  add column if not exists publish_id text,        -- TikTokの投稿番号（結果の問い合わせに使う）
  add column if not exists tiktok_post_id text,    -- 公開された投稿のID（公開・審査通過後にのみ分かる）
  add column if not exists tiktok_url text,        -- 公開された投稿のリンク
  add column if not exists media_type text default 'VIDEO',  -- VIDEO / PHOTO
  add column if not exists photo_paths text[],     -- 写真の元画像の保存先（投稿の直前に変換する）
  add column if not exists description text default '',      -- 写真の説明文
  add column if not exists source text default 'app',        -- app（画面から）/ sheet（シートから）
  add column if not exists external_ref text;      -- シートの行の識別番号（二重登録の防止）

create unique index if not exists scheduled_posts_external_ref_key
  on scheduled_posts (external_ref) where external_ref is not null;
```

列が足されたかは、`https://poston-app-five.vercel.app/api/health` の
`resultColumns` が `"ok"` になれば確認できる（`"missing"` なら未作成）。
未作成のままでも、画面からの動画の予約投稿は動く（結果の確認はされず、従来どおり送信完了で「投稿済み」になる）。
シートからの登録と写真の予約は、列が無いと「データベースの準備が未完了です」と断る。

### 1-3. シート用の合言葉（APIキー）を設定する

シートのスクリプトからPostonを呼ぶための合言葉。Vercelの環境変数 **`SHEET_API_KEYS`** に置く。

- 24文字以上の英数字。Terminalで `openssl rand -hex 32` を実行すると作れる
- **カンマ区切りで複数置ける**（用途ごとに分けておけば、1つだけ止められる）
- **有効期限は設けない**。止めたいときは、その1つを消して再デプロイする
- 合言葉はチャットやGitHubに書かない。Vercelと、シートのスクリプトの「スクリプト プロパティ」にだけ置く
- 設定できたかは `/api/health` の `sheetKeys`（有効なキーの数）で確認できる

**状態の流れ**：予約 → 処理中（TikTokに渡した）→ 投稿済み（TikTokが完了を返した）／失敗（理由つき）。
TikTok側の一時的な失敗（`internal` など）は、予約に戻して自動でやり直す。
処理中のまま1時間たつと、失敗として扱う（TikTokアプリでの確認を案内する）。

---

## 2. 動画の保管場所（Storage）を作る

Supabase → 左メニュー **Storage** → **New bucket**

- **Name**: `scheduled-videos`
- **Public bucket**: **オフのまま**（非公開）
- 作成する

---

## 3. 定期実行を設定する（cron-job.org・無料）

Vercelの無料プランは1日1回しか自動実行できないため、外部の無料サービスを使う。

1. https://cron-job.org/ で登録（無料）
2. **Create cronjob** をクリック
3. 設定：

| 項目 | 値 |
|---|---|
| Title | `Poston 予約投稿` |
| URL | `https://poston-app-five.vercel.app/api/run-schedule` |
| Schedule | **Every 5 minutes**（毎時 0,5,10,...分） |

4. **Advanced** → **Headers** を開き、1行追加：

| Key | Value |
|---|---|
| `x-cron-secret` | Vercelの環境変数 `CRON_SECRET` と同じ値 |

5. **Create** で保存

### CRON_SECRET がまだ無い場合

Vercel → poston-app-five → Settings → Environment Variables → **Add**

- Key: `CRON_SECRET`
- Value: 長めのランダムな文字列（例: `openssl rand -hex 24` の出力）
- Type: **Secret**
- Environment: Production

追加後、**Redeploy** する。

---

## 4. 動作確認

1. Postonの投稿画面で「予約する」を選び、**5分後くらい**の時刻で予約する
2. 5分待つ
3. 予約カレンダーで「投稿済み」に変わっていれば成功
4. TikTokアプリで実際に投稿されているか確認

うまくいかないときは、予約カレンダーの該当予約に**失敗理由**が表示される。

### 同じ時刻に複数の予約がある場合

1回の実行（5分おき）で、時間に余裕がある限り複数の予約を順に投稿する。
小さい動画なら、別アカウントの同時刻の予約も同じ回でまとめて投稿される。
着手から20秒を過ぎた時点で残っている予約は、次の回（5分後）に回る。

cron-job.org のテスト実行で `○件の予約の処理を開始しました` と返るのは正常
（すぐ応答して、投稿は裏で続ける作りのため。結果は予約カレンダーで確認する）。

---

## 注意：動画のサイズ

無料プランは**サーバーの実行時間が60秒まで**のため、大きい動画は時間切れになる。

- 実測：撮影アプリの動画は **約110MB/分**（1080p）
- 予約できるのは **50MBまで**（＝27秒程度）。保管場所（Supabase無料プラン）の1ファイルあたりの上限

Postonは予約時にサイズを確認し、大きすぎる場合は警告を出す。
1分以上の動画を予約したい場合は、書き出しのビットレートを下げるか、
Vercel Pro（$20/月・実行時間300秒）への変更を検討する。
