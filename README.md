# TrackPort

把任何形式的歌單（文字、截圖、YouTube 歌單網址）用 Claude 解析成結構化曲目，比對後建立 YouTube 或 Spotify 播放清單，並輸出跨平台連結。

## 架構

| 位置                 | 內容                                                                    |
| -------------------- | ----------------------------------------------------------------------- |
| `apps/web`           | Next.js 16（UI + BFF）→ Vercel                                          |
| `apps/api`           | NestJS 12 HTTP：auth、jobs、export、SSE；也是後端容器的進入點           |
| `apps/worker`        | NestJS 12 的 BullMQ processors；MVP 以 `APP_ROLE=all` 和 api 同一個容器 |
| `packages/contracts` | Zod schema 與 API 型別（前後端共用）                                    |
| `packages/db`        | Drizzle schema 與 migrations                                            |
| `infra/`             | `compose.yml`、`compose.prod.yml`、`Caddyfile`                          |
| `docs/adr/`          | 架構決策紀錄                                                            |

完整架構圖與資料流程：[`docs/architecture/index.html`](docs/architecture/index.html)（直接用瀏覽器打開，可縮放、拖曳、逐步播放流程）。新增元件或流程時改 `docs/architecture/data.js`，並跑 `pnpm docs:check`。

開發過程中遇到的困難與解決方式（STAR 格式）：[`docs/challenges.md`](docs/challenges.md)。

## 本機開發

需要 Node 24+、pnpm 12、Docker。

```bash
pnpm install
cp .env.example .env              # 填 SESSION_SECRET（openssl rand -base64 48）
cp apps/web/.env.example apps/web/.env.local
pnpm infra:up                     # Postgres 17、Redis 8
pnpm --filter @trackport/db build && pnpm db:migrate   # 讀根目錄 .env 的 DATABASE_URL
pnpm dev                          # web :3000、api :4000
```

沒填 `GOOGLE_CLIENT_ID` 時其他功能照常，只有 `/auth/google` 回 503。

要跑完整的轉換流程，`.env` 還需要兩把金鑰（沒填時任務會失敗並退還次數）：

- `ANTHROPIC_API_KEY`：[Anthropic Console](https://console.anthropic.com) → API Keys；記得在 Console 設每月花費上限。
- `YOUTUBE_API_KEY`：Google Cloud Console → 啟用「YouTube Data API v3」→ 憑證 → 建立 API 金鑰（可以和 OAuth 用同一個專案）。每天約可搜尋 100 首歌。

全站每日 Claude 預算由 `CLAUDE_DAILY_BUDGET_USD` 控制（預設 1 美元）。

比對（第 3 週）的選用設定：

- `MUSICBRAINZ_CONTACT`：填你的 email 或 repo 網址，MusicBrainz 要求每個客戶端在 User-Agent 帶聯絡方式。沒填就跳過 MusicBrainz，只用 YouTube 比對。
- `EXTERNAL_API_MODE`：`record` 會把 Claude、YouTube、MusicBrainz 的真實回應存到 `apps/worker/fixtures/http`；之後改成 `replay` 就完全離線重播，開發與評測都不花配額。
- `YOUTUBE_SEARCHES_PER_DAY`（預設 95）：配額預算器的每日搜尋上限，用完的任務會排到太平洋時間午夜（台北下午 4 點）後自動繼續。

匯出到 YouTube（第 4 週）需要：

- `TOKEN_ENCRYPTION_KEY`：`openssl rand -base64 32`。用來以 AES-GCM 加密使用者的 YouTube token；沒填時無法連結 YouTube，其他功能照常。換掉這把金鑰會讓已存的 token 解不開，使用者要重新連結。
- Google Cloud Console → OAuth 同意畫面 → 資料存取：加入 `https://www.googleapis.com/auth/youtube` scope；應用程式還在 Testing 時，要把匯出用的帳號加進測試使用者。重新導向 URI 不用改，授權和登入共用 `/auth/google/callback`。

截圖與 semantic cache（第 5 週）：

- 截圖解析用 Sonnet 5.5，同一把 `ANTHROPIC_API_KEY`；一次最多 3 張，瀏覽器會先縮圖。
- `SEMANTIC_CACHE`（預設 `on`）：比對仲裁前的 semantic cache。第一次啟動會從 Hugging Face 下載 embedding 模型（約 120 MB，存在 `node_modules` 裡的快取）；`off` 則完全不載入模型。Docker image 已經內建模型（`MODEL_CACHE_DIR=/app/models`）。

匯出到 Spotify（第 6 週，需要 Spotify Premium）：

1. [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) → Create app。Redirect URI 填 `http://127.0.0.1:4000/auth/spotify/callback`（Spotify 不接受 `localhost`；正式環境另外加 `https://api.<domain>/auth/spotify/callback`），API 勾 Web API。
2. 在 app 的 Settings 複製 Client ID 填進 `SPOTIFY_CLIENT_ID`。用 PKCE，不需要 client secret。
3. 要用的 Spotify 帳號加進 app 的 User Management（擁有者以外最多 5 個）。
4. `.env`：`SPOTIFY_REDIRECT_URI` 和 Dashboard 一字不差；`SPOTIFY_ALLOWED_SUBS` 是可以連結 Spotify 的 Google 帳號 sub（逗號分隔，管理者不用列）。也需要 `TOKEN_ENCRYPTION_KEY`。
5. 重新啟動 `pnpm dev`，在任務頁按「連結 Spotify 帳號」→「建立 Spotify 播放清單」。

資料庫備份（第 6 週）：正式環境的 `backup` 容器每天台北時間凌晨 3 點 `pg_dump` 到 `/opt/trackport/backups`，保留 7 天。30 分鐘後，主機上的 systemd timer 用 `infra/backup-s3.sh` 把這些檔案同步到 S3（`BACKUP_S3_URI`），S3 上的舊檔由 bucket 的生命週期規則刪除，所以 EC2 不見了備份也還在。本機：

```bash
docker compose -f infra/compose.yml --profile backup run --rm backup run     # 備份一次到 infra/backups
docker compose -f infra/compose.yml --profile backup run --rm backup check   # 還原演練：還原到暫存資料庫並比對筆數
```

| 指令                                   | 說明                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| `pnpm build` / `pnpm typecheck`        | 全部套件                                                                     |
| `pnpm test`                            | 單元測試                                                                     |
| `pnpm test:e2e`                        | API 整合測試與 Playwright 瀏覽器測試（需要 `pnpm infra:up` 與 `pnpm build`） |
| `pnpm lint`                            | oxlint                                                                       |
| `pnpm db:generate`                     | 改 `packages/db/src/schema.ts` 後產生 migration                              |
| `pnpm db:studio`                       | 用 Drizzle Studio 瀏覽本機資料庫（`https://local.drizzle.studio`）           |
| `pnpm --filter @trackport/worker eval` | 跑評測集，見 [`eval/README.md`](eval/README.md)                              |

可觀測性（第 7 週）：後端在 `GET /metrics` 輸出 Prometheus 指標（快取命中、外部 API、配額、Claude 花費、佇列、延遲）。本機看儀表板：

```bash
docker compose -f infra/compose.yml --profile observability up -d prometheus grafana
# http://localhost:3300 免登入，首頁就是 TrackPort 儀表板；它抓 pnpm dev 的 :4000
docker compose -f infra/compose.yml --profile observability down
```

設計見 [ADR-0010](docs/adr/0010-observability.md)。

介面（第 8 週）：深色介面、橘色強調色，每首歌一張卡片（背景是專輯封面），勾選要不要加入清單、拖曳調整順序、30 秒試聽、公開分享頁；未登入的首頁有兩排自動輪播的專輯卡片。設計與取捨見 [ADR-0011](docs/adr/0011-cards-covers-and-motion.md)。再匯出會同步整份清單：加入新勾選的歌、移除取消勾選的歌、照順序重排，使用者自己加進清單的歌不動（[ADR-0012](docs/adr/0012-playlist-sync.md)）。

- 封面來自 Cover Art Archive（不需要金鑰）。第 8 週以前存的歌沒有封面資訊，補一次（每秒 1 次 MusicBrainz，需要 `MUSICBRAINZ_CONTACT`）：
  ```bash
  pnpm --filter @trackport/worker build && pnpm --filter @trackport/worker covers:backfill
  ```
- 試聽由瀏覽器直接查 iTunes Search API，不需要任何設定。
- 系統開啟「減少動態效果」時，卡片與面板不再位移或翻轉，只保留淡入。

## API

| 方法與路徑                                       | 說明                                                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `GET /health`                                    | Postgres、Redis 狀態；任一個掛掉回 503                                                                   |
| `GET /auth/google`、`GET /auth/google/callback`  | Google 登入（只要 openid、email、profile）；`?returnTo=` 登入後回到原頁（只接受站內路徑）                |
| `POST /auth/logout`                              | 清除 session cookie                                                                                      |
| `GET /me`                                        | 目前登入者                                                                                               |
| `GET /me/usage`                                  | 本月已用、上限與重置日（台北時間換月）                                                                   |
| `POST /jobs`                                     | 建立轉換任務（貼上文字、YouTube 歌單網址或最多 3 張截圖，最多 50 首），需要 `Idempotency-Key`；回 202    |
| `GET /jobs/:id`                                  | 任務狀態與曲目                                                                                           |
| `GET /jobs/:id/events`                           | SSE 即時進度；`?after=` 從快照的游標開始，斷線用 `Last-Event-ID` 接續                                    |
| `GET /jobs/:id/tracks`                           | 每首歌與它的候選影片（人工確認頁）                                                                       |
| `PATCH /jobs/:id/tracks/:trackId`                | 人工確認任何一首：選候選、貼 YouTube 網址、略過，或勾選／取消勾選（`include`）；結果寫回對應表           |
| `PUT /jobs/:id/order`                            | 拖曳後的播放清單順序（任務的每首歌各一次）；匯出照這個順序加歌                                           |
| `POST /jobs/:id/share`、`DELETE /jobs/:id/share` | 開啟或關閉公開分享頁 `/s/{slug}`（只有擁有者）                                                           |
| `GET /share/:slug`                               | 公開、不需要登入：勾選且找到的歌，依播放清單順序；沒有擁有者的資料                                       |
| `POST /share/:slug/copy`                         | 「建立我的播放清單」：把分享的歌（同樣的影片）複製成自己的任務，直接可匯出；不佔每月次數，重複按回同一份 |
| `POST /jobs/:id/export`                          | 匯出到 YouTube 或 Spotify（`target`；同一個任務再匯出會同步：加入、移除、照順序排列）；回 202 與事件游標 |
| `GET /jobs/:id/export/csv`                       | 匯出 CSV（含 YouTube 與 song.link 連結）                                                                 |
| `GET /auth/google/youtube`                       | Incremental authorization：只在匯出前要 YouTube 權限                                                     |
| `POST /auth/google/youtube/disconnect`           | 撤銷 YouTube 授權並刪除 token                                                                            |
| `GET /auth/spotify`                              | 連結 Spotify（PKCE，只開放白名單）；callback 與 `GET /auth/spotify/finish` 完成綁定                      |
| `POST /auth/spotify/disconnect`                  | 刪除 Spotify token                                                                                       |
| `GET /events/ping`                               | SSE 連線測試：每 2 秒一則、共 30 則                                                                      |

`POST /jobs` 的錯誤：本月次數用完回 429（附重置日），全站每日 Claude 預算用完回 503；系統原因失敗的任務會自動退還次數。

人工確認與匯出的設計（投票寫回、token 加密、重試不重複加歌）見 [ADR-0006](docs/adr/0006-review-write-back-and-youtube-export.md)；YouTube 歌單輸入（先用原影片、省下搜尋配額）見 [ADR-0007](docs/adr/0007-youtube-playlist-input.md)。

## 實測數字

### 規格要求的 4 個數字

50 首華語、英文、日文、韓文混合的人工標註歌單（[`eval/`](eval/README.md)），本機實測：

| 項目                            | 數字                                              | 怎麼量                                                                                                                          |
| ------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 自動比對正確率                  | **94%**（47/50）；直接取 YouTube 第一筆是 78%     | `eval`，比對引擎最後確定的影片和人工標註一致才算對，留給人工確認的不算                                                          |
| Semantic cache 命中率與誤命中率 | 門檻 0.08：命中率 34–60%，誤命中 0                | 124 個不同寫法的請求、100 個難分辨的負例（同歌手的其他歌、同名不同歌手）；只看向量時同一門檻有 24% 的命中是錯的。`scache:curve` |
| 每張歌單的 Claude 成本          | **$0.0049**（解析 1 次、仲裁 21 次）              | `eval` 結果檔的 `claude.costUsd`；Haiku 5.5                                                                                     |
| 每張歌單的 YouTube 配額         | 第一次 **5,554 單位**（搜尋 55 次）；第二次 **0** | `eval --twice`：同一批歌用同一份對應表再轉一次                                                                                  |

### 成功標準

| 成功標準                                         | 實測                                                                                                                                                                                                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 50 首混合歌單，自動比對正確率 ≥ 90%              | **94%**，0 首留給人工確認（[ADR-0005](docs/adr/0005-matching-cascade-and-quota.md)、[challenges 第 18 項](docs/challenges.md)）                                                                                                                                  |
| 同一首歌第二次轉換不再呼叫 YouTube 搜尋與 Claude | 50 首第二次轉換：搜尋 **0** 次、Claude **0** 次（`eval --twice`）；人工確認過的歌再轉也是 0。e2e 測試另外驗證同一份歌單再轉一次時 `search.list` 為 0                                                                                                             |
| 任何外部 API 失敗都能重試，任務不會卡死          | e2e 測試：Claude 連續失敗 → 重試 3 次後標成失敗並退還次數；YouTube 配額用完 → 任務排到太平洋時間午夜後自動繼續、不算失敗；匯出中斷後重試不重複建清單或加歌；Spotify 429 → 所有 Spotify 工作依 `Retry-After` 暫停。儀表板的「失敗的轉換」「佇列裡的工作」持續觀察 |

### 其他數字

第 5 週，本機實測（正式環境要等 AWS 恢復後在 t3.small 上重量）：

| 項目                         | 數字                                   | 怎麼量                                                                                          |
| ---------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Semantic cache 門檻          | 0.08：命中率 34–60%，誤命中 0          | 124 個不同寫法的請求、100 個難分辨的負例；只看向量時同一門檻有 24% 的命中是錯的。`scache:curve` |
| 每張 50 首歌單的 Claude 成本 | 解析 $0.0027 + 仲裁 20 次 $0.0020      | `scache:cost`                                                                                   |
| Semantic cache 省下的仲裁    | 22%（6,140 → 4,804 token），0 次誤命中 | 第二位使用者用別的寫法貼同一批歌；`scache:cost`                                                 |
| 後端容器記憶體峰值           | 503 MiB / 900 MiB                      | `docker stats`，含 embedding 模型、兩個截圖任務同時跑                                           |
| 兩張截圖的解析               | 7 首全對，$0.015、6.5 秒               | Sonnet 5.5，重疊的歌只算一次                                                                    |

![Semantic cache 門檻曲線](docs/scache-curve.svg)

第 8 週的介面，本機實測（50 首、34 首有專輯封面的歌單；`next start` 的正式建置）：

| 項目                                   | 數字                                                                              | 怎麼量                                                           |
| -------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Lighthouse 無障礙、最佳做法            | 首頁、任務頁、分享頁全部 100                                                      | Lighthouse 13.6，手機模擬                                        |
| Lighthouse 效能（手機模擬）            | 首頁 90–100（未登入，含封面輪播）、分享頁 83–89、50 首任務頁 81–92                | 同上，各跑 3 次；桌機模擬任務頁 99、分享頁 100                   |
| 50 張卡片的流暢度（4 倍 CPU 降速手機） | 捲動 p95 16.8 ms（60 fps），勾選 p95 16.8 ms，打開卡片 p95 33 ms（5% 掉幀）       | Playwright + Pixel 7 模擬 + CDP CPU throttling，記錄每一幀的間隔 |
| 減少動態效果                           | 打開卡片時面板位移的幀數：一般 37/45，減少動態 1/48（直接出現）；首頁輪播完全不動 | 同上，`reducedMotion: 'reduce'`                                  |

手機模擬下，分享頁與任務頁的效能沒有達到 90 的目標：內容在 API 回應後才串流進頁面，Lighthouse 把 256 KB 的 JS 算進最大內容繪製的關鍵路徑（分享頁的 LCP 是封面拼貼）。過程與修正（模糊背景、封面轉址、版面動畫、量錯的一輪）見 [`docs/challenges.md`](docs/challenges.md) 第 19 項。

Semantic cache 只放在比對仲裁前，並在向量命中後再做精確檢查（候選影片、版本、歌名），原因與數據見 [ADR-0008](docs/adr/0008-semantic-cache-and-screenshots.md)。Spotify 匯出的設計（匯出時才對歌、授權狀態放 Redis、匯出狀態依平台分表）見 [ADR-0009](docs/adr/0009-spotify-export.md)。

## Demo 前檢查

1. **重新授權測試帳號**：OAuth 同意畫面還在 Testing 時，Google 的 refresh token 7 天後失效。demo 前一天用每個測試帳號登入，在任務頁按「連結 YouTube 帳號」重新授權；Spotify 確認任務頁仍顯示已連結。
2. **配額**：YouTube 搜尋每天約 100 次，太平洋時間午夜（台北下午 4 點）重置。demo 用的歌單先轉一次，讓對應表命中，現場就不花配額；儀表板的「YouTube 搜尋（今天）」確認還有餘裕。
3. **Claude 預算**：儀表板的「Claude 預算（今天）」確認沒有接近上限；必要時暫時調高 `CLAUDE_DAILY_BUDGET_USD`。
4. **示範帳號的次數**：每人每月 10 次，需要時用管理者帳號或調高 `users.job_quota`。
5. **健康檢查**：`https://api.<domain>/health` 回 200；儀表板沒有失敗的轉換、佇列沒有卡住的工作。

## 第 1 週上線清單

驗收：正式網域登入成功；`api.` 的 SSE ping 推得到瀏覽器；Spotify 驗證結果寫成 ADR。

1. **網域**：準備 `app.<domain>`（Vercel）與 `api.<domain>`（EC2）。
2. **Google OAuth**：Google Cloud Console 建立「網頁應用程式」用戶端，授權重新導向 URI 填 `https://api.<domain>/auth/google/callback`（本機另加 `http://localhost:4000/auth/google/callback`）。連結 YouTube 也走同一個 callback。
   - 同意畫面停在「測試中」時，含 YouTube 這類敏感 scope 的 refresh token 7 天後就會失效：使用者一週後匯出會被要求重新連結 YouTube。作品集展示可以接受；要長期使用得把同意畫面發布並通過 Google 審查。
3. **EC2**：t3.small、Amazon Linux 2023、EBS gp3 30 GB；安全群組開 TCP 22、80、443，以及 UDP 443（Caddy 的 HTTP/3，不開也能用，只是退回 HTTP/2）。22 要允許 `0.0.0.0/0`，因為 GitHub Actions 的執行機器 IP 不固定；Amazon Linux 預設只接受金鑰登入、不能用密碼，風險可控。之後可以改用 SSM Run Command，就能完全關掉 22。先在 Billing 設預算告警。
   - 掛 IAM role，允許 `ssm:GetParametersByPath` 讀 `/trackport/prod/*`，以及第 4 步 S3 備份需要的權限。EC2、SSM 參數、S3 bucket 放在同一個 region。
   - `sudo bash scripts/ec2-bootstrap.sh`（Docker、Compose、2 GB swap、`/opt/trackport`、每天把備份同步到 S3 的 systemd timer）。
   - `api.<domain>` 的 A 記錄指向 EC2 的 Elastic IP。
4. **S3 備份**：建一個 bucket（同 region、封鎖所有公開存取、不開版本控制），加生命週期規則「30 天後刪除」。IAM role 允許 `s3:ListBucket`（這個 bucket）與 `s3:PutObject`（`<bucket>/postgres/*`），SSM 加 `BACKUP_S3_URI=s3://<bucket>/postgres`。沒設這個參數時 timer 什麼都不做。確認方式：`sudo systemctl start trackport-backup-s3`，再看 `journalctl -u trackport-backup-s3`。
5. **SSM Parameter Store**（`/trackport/prod/` 底下，秘密用 SecureString）：
   `API_DOMAIN`、`API_PUBLIC_URL`、`WEB_PUBLIC_URL`、`COOKIE_DOMAIN`、`SESSION_SECRET`、`ANTHROPIC_API_KEY`、`YOUTUBE_API_KEY`、`POSTGRES_PASSWORD`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`ADMIN_GOOGLE_SUBS`、`TOKEN_ENCRYPTION_KEY`、`MUSICBRAINZ_CONTACT`、`BACKUP_S3_URI`。
   - 不用放 `DATABASE_URL`、`REDIS_URL`：`infra/compose.yml` 的 backend 用 `environment` 指定了這兩個值（密碼取自 `POSTGRES_PASSWORD`），優先於 `.env`。
   - `POSTGRES_PASSWORD` 要在第一次部署前設好：Postgres 只在第一次建立資料 volume 時讀它，之後改參數不會改到資料庫的密碼。
   - 第 6 週起：`SPOTIFY_CLIENT_ID`、`SPOTIFY_REDIRECT_URI`、`SPOTIFY_ALLOWED_SUBS`。
   - 第 7 週起（Grafana Cloud 免費方案 → Connections → Prometheus → 取得 remote write 網址與帳號，建立有 `metrics:write` 權限的 token）：`GRAFANA_CLOUD_PROMETHEUS_URL`、`GRAFANA_CLOUD_PROMETHEUS_USER`、`GRAFANA_CLOUD_API_KEY`。在 Grafana Cloud 匯入 `infra/grafana/dashboards/trackport.json`，資料來源選該 Prometheus。這三個參數是選用的：沒設時部署會跳過 Alloy（指標不推送），補上後下一次部署就會啟動它。
6. **GitHub**：建立 `production` environment，設 secrets `EC2_HOST`、`EC2_SSH_KEY`；推到 `main` 後 CI 綠燈會自動部署。
7. **Vercel**：匯入 repo，Root Directory 設 `apps/web`，環境變數 `NEXT_PUBLIC_API_URL=https://api.<domain>`，網域綁 `app.<domain>`。
8. **驗收**：在 `https://app.<domain>` 登入 → 首頁顯示「本月剩 10 次」→ 建立一個任務，任務頁的進度即時更新（瀏覽器直連 `api.` 的 SSE）。
9. **Spotify**：`bash scripts/spotify-check.sh`，結果填進 `docs/adr/0002-spotify-development-mode.md`。
10. **Anthropic Console**：設好每月花費上限；開始標註 50 首評測集（放 `eval/`）。
