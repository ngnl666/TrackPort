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

## 本機開發

需要 Node 24+、pnpm 12、Docker。

```bash
pnpm install
cp .env.example .env              # 填 SESSION_SECRET（openssl rand -base64 48）
cp apps/web/.env.example apps/web/.env.local
pnpm infra:up                     # Postgres 17、Redis 8
pnpm --filter @trackport/db build && DATABASE_URL=postgres://trackport:trackport@localhost:5432/trackport pnpm db:migrate
pnpm dev                          # web :3000、api :4000
```

沒填 `GOOGLE_CLIENT_ID` 時其他功能照常，只有 `/auth/google` 回 503。

| 指令                            | 說明                                            |
| ------------------------------- | ----------------------------------------------- |
| `pnpm build` / `pnpm typecheck` | 全部套件                                        |
| `pnpm test`                     | 單元測試                                        |
| `pnpm test:e2e`                 | API 整合測試（需要 `pnpm infra:up`）            |
| `pnpm lint`                     | oxlint                                          |
| `pnpm db:generate`              | 改 `packages/db/src/schema.ts` 後產生 migration |

## API（第 1 週）

| 方法與路徑                                      | 說明                                       |
| ----------------------------------------------- | ------------------------------------------ |
| `GET /health`                                   | Postgres、Redis 狀態；任一個掛掉回 503     |
| `GET /auth/google`、`GET /auth/google/callback` | Google 登入（只要 openid、email、profile） |
| `POST /auth/logout`                             | 清除 session cookie                        |
| `GET /me`                                       | 目前登入者                                 |
| `GET /me/usage`                                 | 本月已用、上限與重置日（台北時間換月）     |
| `GET /events/ping`                              | SSE 測試：每 2 秒一則、共 30 則            |

## 第 1 週上線清單

驗收：正式網域登入成功；`api.` 的 SSE ping 推得到瀏覽器；Spotify 驗證結果寫成 ADR。

1. **網域**：準備 `app.<domain>`（Vercel）與 `api.<domain>`（EC2）。
2. **Google OAuth**：Google Cloud Console 建立「網頁應用程式」用戶端，授權重新導向 URI 填 `https://api.<domain>/auth/google/callback`（本機另加 `http://localhost:4000/auth/google/callback`）。
3. **EC2**：t3.small、Amazon Linux 2023、EBS gp3 30 GB；安全群組只開 22、80、443。22 要允許 `0.0.0.0/0`，因為 GitHub Actions 的執行機器 IP 不固定；Amazon Linux 預設只接受金鑰登入、不能用密碼，風險可控。之後可以改用 SSM Run Command，就能完全關掉 22。先在 Billing 設預算告警。
   - 掛 IAM role，允許 `ssm:GetParametersByPath` 讀 `/trackport/prod/*`。
   - `sudo bash scripts/ec2-bootstrap.sh`（Docker、Compose、2 GB swap、`/opt/trackport`）。
   - `api.<domain>` 的 A 記錄指向 EC2 的 Elastic IP。
4. **SSM Parameter Store**（`/trackport/prod/` 底下，秘密用 SecureString）：
   `API_DOMAIN`、`API_PUBLIC_URL`、`WEB_PUBLIC_URL`、`COOKIE_DOMAIN`、`SESSION_SECRET`、`POSTGRES_PASSWORD`、`DATABASE_URL`（host 用 `postgres`）、`REDIS_URL`（`redis://redis:6379`）、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`ADMIN_GOOGLE_SUBS`。
5. **GitHub**：建立 `production` environment，設 secrets `EC2_HOST`、`EC2_SSH_KEY`；推到 `main` 後 CI 綠燈會自動部署。
6. **Vercel**：匯入 repo，Root Directory 設 `apps/web`，環境變數 `NEXT_PUBLIC_API_URL=https://api.<domain>`，網域綁 `app.<domain>`。
7. **驗收**：在 `https://app.<domain>` 登入 → 首頁顯示「本月剩 10 次」→ `/ping` 收到 30 則事件。
8. **Spotify**：`bash scripts/spotify-check.sh`，結果填進 `docs/adr/0002-spotify-development-mode.md`。
9. **Anthropic Console**：設好每月花費上限；開始標註 50 首評測集（放 `eval/`）。
