// Single source of truth for the architecture map (docs/architecture/index.html).
// Coordinates are in world units: node x/y is the centre, zone x/y is the top-left corner.
// To extend: add a node, connect it with edges, then reference those edges from a flow.
// Edge `via` lists bend points so lines can travel along the gutters between zones.
// Text inside backticks is rendered as code. Validate with `pnpm docs:check`.
window.ARCH = {
  title: 'TrackPort 架構圖',
  summary:
    '把任何形式的歌單（文字、截圖、YouTube 歌單網址）用 Claude 解析成結構化曲目，比對後建立 YouTube 或 Spotify 播放清單，並輸出跨平台連結。前端在 Vercel，後端以 Docker Compose 跑在一台 2 GiB 的 EC2。',
  principles: [
    'API 永遠快速回應：慢的、會失敗的、要花錢的工作都丟進佇列交給 Worker。',
    '比對從最便宜的方法開始，解決不了才往下一層；確定的結果寫回對應表，用得越多越便宜。',
    '頁面請求走 Next.js 的 BFF；登入、上傳、SSE 由瀏覽器直連 `api.`，不經過 Vercel。',
    '秘密只存在 SSM Parameter Store，git 與 GitHub 都碰不到。',
    '每個外部呼叫、快取命中、配額與花費都有指標，儀表板直接回答成功標準有沒有達到。',
  ],

  zones: [
    { id: 'client', label: '使用者端', x: 20, y: 40, w: 240, h: 400 },
    { id: 'vercel', label: 'Vercel（app.）', x: 280, y: 40, w: 280, h: 400 },
    { id: 'ec2', label: 'EC2 t3.small · Docker Compose（api.）', x: 590, y: 40, w: 660, h: 660 },
    { id: 'pg', label: 'PostgreSQL 17', x: 610, y: 270, w: 190, h: 330, inner: true },
    { id: 'redis', label: 'Redis 8', x: 820, y: 480, w: 410, h: 200, inner: true },
    { id: 'aws', label: 'AWS 管理服務', x: 590, y: 730, w: 660, h: 130 },
    { id: 'ext', label: '外部服務', x: 1280, y: 40, w: 520, h: 820 },
    { id: 'cicd', label: 'CI/CD', x: 20, y: 470, w: 540, h: 390 },
  ],

  nodes: [
    {
      id: 'browser',
      zone: 'client',
      label: '瀏覽器',
      sub: 'app. 頁面 + EventSource',
      x: 140,
      y: 140,
      w: 170,
      files: ['apps/web/src/app/jobs/[id]/job-progress.tsx'],
      notes: [
        '畫面由 Vercel 上的 Next.js 產生；但登入、建立任務（含上傳截圖）、SSE 進度串流都由瀏覽器直接連 `api.`。',
        '`tp_session` cookie 設在上層網域，所以 `app.` 和 `api.` 都收得到；直連 `api.` 的請求一律帶 `credentials: include`。',
        'SSE 用原生 EventSource（`withCredentials`），斷線會自動重連並帶上 `Last-Event-ID`。',
      ],
    },
    {
      id: 'web',
      zone: 'vercel',
      label: 'Next.js 16',
      sub: 'RSC + BFF',
      x: 420,
      y: 240,
      files: [
        'apps/web/src/lib/api.ts',
        'apps/web/src/app/page.tsx',
        'apps/web/next.config.ts',
        'apps/web/src/lib/shrink-image.ts',
        'packages/contracts/src/user.ts',
        'apps/web/src/app/jobs/[id]/track-grid.tsx',
        'apps/web/src/components/cover.tsx',
        'apps/web/src/app/s/[slug]/page.tsx',
        'apps/web/src/app/s/[slug]/opengraph-image.tsx',
      ],
      notes: [
        '頁面在 server 端渲染（RSC）。需要登入資料時，由 Next.js server 呼叫 `api.` 並轉送使用者的 cookie，這一層就是 BFF。',
        '回應一律用 `@trackport/contracts` 的 Zod schema 驗證，前後端型別來自同一份定義，任一邊改了 contract 另一邊會在 typecheck 失敗。',
        '不做長連線：Vercel 的 function 有執行時間上限，SSE 交給瀏覽器直連 `api.`。',
        '截圖在瀏覽器先縮成長邊 2576 px 的 JPEG（每張 ≤ 1.3 MB），最多 3 張，加起來在 Vercel function 4.5 MB 的請求上限內，所以仍然走 BFF；server action 的 body 上限設為 4 MB。',
        '介面（第 8 週）：深色主題、橘色強調色（不用 Spotify 綠，避免看起來像 Spotify），每首歌一張卡片，背景是專輯封面，右上角勾選是否加入清單；轉場動畫用 Motion，系統開啟「減少動態效果」時只淡入、不位移。',
        '封面經過 Next.js 的圖片最佳化（`/_next/image`）：同一個網域、轉成 WebP、縮成卡片實際的大小並快取 30 天。Cover Art Archive 的圖要轉址兩次（coverartarchive.org → archive.org → ia*.us.archive.org），直接載入時手機版 Lighthouse 的 LCP 要 5–7 秒。',
        '未登入的首頁有兩排自動輪播的專輯卡片（純 CSS transform，滑鼠移上去暫停，減少動態時改成手動捲動）。',
        '公開分享頁 `/s/{slug}` 不需要登入；`opengraph-image` 把前 4 首的封面拼成 1200×630 的預覽圖，中文字型只下載用到的字。',
      ],
    },
    {
      id: 'vercelBuild',
      zone: 'vercel',
      label: 'Vercel 建置',
      sub: 'Git integration',
      x: 420,
      y: 370,
      files: ['apps/web/package.json', 'turbo.json'],
      notes: [
        'push 到 GitHub 後 Vercel 自動建置；PR 會有 preview 網址。',
        'monorepo 裡只建 `@trackport/web` 和它依賴的 contracts（turbo `--filter`）。',
        '`NEXT_PUBLIC_API_URL` 在 build 時寫進程式碼，改了要重新部署才會生效。',
      ],
    },
    {
      id: 'caddy',
      zone: 'ec2',
      label: 'Caddy',
      sub: 'HTTPS 反向代理',
      x: 690,
      y: 140,
      files: ['infra/Caddyfile', 'infra/compose.prod.yml'],
      notes: [
        '`api.` 的唯一入口：自動申請、續期 Let’s Encrypt 憑證，轉給 `backend:4000`。',
        '串流回應不緩衝，SSE 不用額外設定。安全群組只開 22、80、443。',
        '`/metrics` 一律回 404：指標只給 Docker 內網的 Alloy 抓，不對外公開。',
        '記憶體上限 64 MB。',
      ],
    },
    {
      id: 'api',
      zone: 'ec2',
      label: 'NestJS API',
      sub: 'auth · jobs · export · SSE',
      x: 930,
      y: 140,
      w: 200,
      files: [
        'apps/api/src/app.module.ts',
        'apps/api/src/bootstrap.ts',
        'apps/api/src/auth/auth.controller.ts',
        'apps/api/src/auth/session.service.ts',
        'apps/api/src/me/me.controller.ts',
        'apps/api/src/jobs/jobs.controller.ts',
        'apps/api/src/jobs/quota.service.ts',
        'apps/api/src/jobs/job-access.guard.ts',
        'apps/api/src/jobs/jobs.service.ts',
        'apps/api/src/auth/google-oauth.service.ts',
        'apps/api/src/auth/spotify-oauth.service.ts',
        'apps/worker/src/review/track-review.service.ts',
        'apps/api/src/metrics/metrics.controller.ts',
        'apps/api/src/jobs/share.service.ts',
      ],
      notes: [
        '「收件」的那一半：驗證身分、檢查額度、寫入任務、丟進佇列，然後立刻回應。不呼叫任何慢的外部 API（登入時的 Google token 交換除外）。',
        '額度守衛：一般帳號每月 10 次轉換（台北時間換月），管理者不受限，用完回 429；全站每日 Claude 預算用完時，非管理者的新任務回 503。',
        '`APP_ROLE` 決定這個進程載入哪些模組：`api`、`worker` 或 `all`。MVP 用 `all`，和 Worker 在同一個容器。',
        '人工確認：`PATCH /jobs/:id/tracks/:trackId` 可以改任何一首（選候選、貼網址或略過），不只待確認的歌；結果寫回對應表。',
        '匯出：`POST /jobs/:id/export`（`target` 是 `youtube` 或 `spotify`）用條件式更新把 `done` 改成 `exporting`，兩個同時送出的請求只有一個會成功，然後把工作丟進 export 佇列。',
        '連結 Spotify：PKCE、不需要 client secret。Spotify 不接受 `localhost` 的 redirect URI，本機的 callback 在 `127.0.0.1`，瀏覽器在那裡沒有 TrackPort 的 cookie；所以流程狀態放在 Redis，callback 換完 token 後轉回 API 自己的網域，只有開始這個流程的 session 能領走 token。',
        '截圖：檢查解碼後的大小與檔案簽名（PNG／JPEG／WebP），不符就 400，且在扣次數之前；算好 SHA-256 一起存進任務。只有 `/jobs` 的 JSON 上限放寬到 8 MB，其他路由維持 100 KB。',
        '開機時自動跑 Drizzle migration（`MIGRATE_ON_BOOT`）。',
        '卡片的勾選（`PATCH` 的 `include`）只改 `included`，比對結果留著；沒勾選的待確認歌不擋匯出。`PUT /jobs/:id/order` 存拖曳後的順序，匯出照這個順序加歌。`POST/DELETE /jobs/:id/share` 開關公開頁，`GET /share/:slug` 不需要登入、只回勾選且找到的歌。',
        '`GET /metrics`：Prometheus 格式的指標，API 和 Worker 在同一個進程，共用同一份。每個路由的延遲以路由樣板（`/jobs/:id`）記錄；SSE、`/health`、`/metrics` 不計。',
      ],
    },
    {
      id: 'worker',
      zone: 'ec2',
      label: 'NestJS Worker',
      sub: 'BullMQ processors',
      x: 930,
      y: 340,
      w: 180,
      files: [
        'apps/worker/src/worker.module.ts',
        'apps/worker/src/conversion.processor.ts',
        'apps/worker/src/conversion-queue.ts',
        'apps/worker/src/matching/matching-engine.ts',
        'apps/worker/src/export/export.processor.ts',
        'apps/worker/src/adapters/youtube-playlists.ts',
        'apps/worker/src/oauth/google-tokens.ts',
        'apps/worker/src/budget.service.ts',
        'apps/worker/src/metrics.ts',
      ],
      notes: [
        '「做事」的那一半：所有慢的、會失敗的、要花錢的工作。任務依序經過 `queued → parsing → matching → reviewing → exporting → done`。',
        '每個階段失敗都由 BullMQ 重試（指數退避），超過次數才標成 `failed`；每一步先存進 Postgres，重試時跳過已完成的部分，不會重複呼叫 Claude 或 YouTube。',
        '因為我們這邊的原因失敗（預算用完、外部服務故障）時退還額度，`quota_refunded` 確保只退一次。',
        '兩個佇列：`conversion`（解析與比對）和 `export`（寫入播放清單），共用同一套重試與「配額用完就排到隔天」的處理。',
        '外部服務各寫一個 adapter，核心流程不動；新增平台只要再寫一個 adapter。',
        '所有外部呼叫都走注入的 fetch，在這一層計數與計時（服務 × 2xx／4xx／429／5xx／error）；比對引擎回報每層快取的命中，任務與匯出結束時各記一筆。新的 adapter 不必另外加指標。',
        '和 API 共用 900 MB 的容器記憶體（含 embedding 模型）。本機 Docker 實測峰值 503 MiB（開機載入模型時），閒置 389 MiB；模型約 250 MB 在 V8 heap 之外，所以 `--max-old-space-size` 設 512。',
      ],
    },
    {
      id: 'embed',
      zone: 'ec2',
      label: '本機 embedding',
      sub: '多語模型 · q8',
      x: 1150,
      y: 250,
      files: ['apps/worker/src/matching/embedding.service.ts'],
      notes: [
        'Anthropic 沒有 embedding 模型，所以在 Worker 進程裡本機跑一個支援中文的量化模型：免費、沒有網路延遲。',
        '把「歌手 + 歌名」轉成向量，給 semantic cache 找「寫法不同但其實是同一首」的請求（周杰伦 → 周杰倫、Accusefive → 告五人）。',
        '實測：只看向量分不出「同歌手的另一首歌」（七里香和稻香的距離 0.048，比很多正確的寫法還近），所以命中後一定再做精確檢查；見 docs/scache-curve.svg。',
        'Docker image 在建置時就下載好模型（/app/models，130 MB），正式環境不會在執行時下載；Worker 啟動時在背景載入並先跑一次向量。',
        '之後要換成 Voyage AI 只需改這一個 service。',
      ],
    },
    {
      id: 'alloy',
      zone: 'ec2',
      label: 'Grafana Alloy',
      sub: '抓指標 · 推到雲端',
      x: 1160,
      y: 410,
      files: ['infra/config.alloy', 'infra/compose.prod.yml', 'docs/adr/0010-observability.md'],
      notes: [
        '每 30 秒從 Docker 內網抓 `backend:4000/metrics`，用 remote_write 推到 Grafana Cloud。EC2 不存任何時序資料，也不開 Grafana 的連接埠。',
        '記憶體上限 100 MB。Grafana Cloud 的網址、帳號與 token（`GRAFANA_CLOUD_*`）和其他秘密一樣，部署時從 SSM 寫進 `.env`。',
        '配額、Claude 花費和佇列長度是被抓取時才去 Redis 讀的，所以重啟不會歸零；讀取失敗只記一筆錯誤，其他指標照常送出。',
      ],
    },
    {
      id: 'pgUsers',
      zone: 'pg',
      label: '使用者與任務',
      sub: 'users · jobs · tokens',
      x: 705,
      y: 340,
      files: ['packages/db/src/schema.ts', 'docs/adr/0001-drizzle-orm.md'],
      notes: [
        '`users`、`usage_counters`、`oauth_accounts`、`conversion_jobs`、`playlist_exports`、`job_tracks`、`track_candidates`、`llm_calls`。',
        '每日凌晨 3 點（台北）由 `backup` 容器 `pg_dump` 到主機的 `/opt/trackport/backups`，保留 7 天；`backup.sh check` 會把最新的備份還原到暫存資料庫、比對各表筆數後刪掉。備份還在同一台主機上，AWS 恢復後要再複製到 S3。',
        '屬於單次轉換的「任務資料」。任務狀態以 DB 為準，Redis 只是傳遞工作與事件，Redis 重啟不會遺失進度。',
        'YouTube、Spotify 的 refresh token 加密後存在 `oauth_accounts`。`llm_calls` 記錄每次 Claude 呼叫的 token 用量，用來算每張歌單的成本。',
        '`shared_buffers` 128 MB、`max_connections` 30，容器記憶體上限 256 MB。',
      ],
    },
    {
      id: 'pgMap',
      zone: 'pg',
      label: '曲目對應表',
      sub: '全站共用',
      x: 705,
      y: 500,
      files: ['packages/db/src/schema.ts', 'apps/worker/src/matching/mapping-store.ts'],
      notes: [
        '`canonical_tracks`（MusicBrainz ID、ISRC）、`platform_mappings`（各平台的影片或曲目 ID）與 `track_aliases`（各種寫法）。',
        '全站共用、會越用越準的資產：規則、Claude 仲裁、使用者人工確認的結果都寫回這裡（`decided_by`）。',
        '使用者的手動選擇先記在 `mapping_votes`，馬上用在他自己之後的任務；兩位使用者選了同一支影片（或管理者選的）才改寫全站答案，單一帳號無法污染共用資料。',
        '命中的歌不花任何 YouTube 配額和 Claude token，是省錢的關鍵。',
      ],
    },
    {
      id: 'queue',
      zone: 'redis',
      label: 'BullMQ 佇列',
      sub: '工作通道',
      x: 890,
      y: 580,
      w: 125,
      files: [
        'apps/worker/src/conversion-queue.ts',
        'apps/worker/src/export/export-queue.ts',
        'apps/worker/src/worker.module.ts',
        'apps/worker/src/errors.ts',
        'infra/compose.yml',
      ],
      notes: [
        'API 和 Worker 之間唯一的工作通道，讓 API 只做快的事：`POST /jobs` 寫入資料庫、排進佇列、回 202，整個請求是毫秒級；要跑幾十秒的解析與比對在 Worker 背景執行。',
        '兩條佇列：`conversion`（一個工作依序做完解析與比對）和 `export`（寫入 YouTube／Spotify 播放清單）。工作內容只有 `{ jobId }`，任務狀態、歌曲、截圖都在 Postgres；Redis 清空也不會遺失任何進度。',
        '自動重試：每個工作最多 3 次，5 秒、10 秒指數退避，處理 Claude 529、網路逾時這類暫時性錯誤。重試不會重複花錢：每一步先存進 Postgres，下一次從中斷處接續。重試也救不了的錯誤（找不到歌、輸入有問題）拋出 `JobFailure`，它繼承 BullMQ 的 `UnrecoverableError`，直接跳過剩下的次數。',
        '配額用完不算失敗：YouTube 配額不足（或 Spotify 回 429）時，`moveToDelayed` 把工作停到配額重置（太平洋時間午夜）或 `Retry-After` 的時間，頁面顯示「等待配額」；時間到自動接續，不消耗重試次數。',
        '不重複排隊：轉換工作的 jobId 直接用任務 ID，同一個任務排兩次也只有一筆。這和 API 的 `Idempotency-Key` 是兩層保護：一個防同一張歌單建出兩個任務，一個防同一個任務跑兩次。',
        '控制並行：每條佇列一次只跑 `WORKER_CONCURRENCY` 個（預設 2）。2 GiB 的機器還要放本機 embedding 模型，不能讓任務一擁而上。MusicBrainz 每秒 1 次的限制不靠佇列：同一個任務會連續查好幾首歌，所以改用 Redis 限速器（`ratelimit:musicbrainz`），所有 worker 共用。',
        '只在放棄時收尾：最後一次嘗試也失敗，Worker 才把任務標成 `failed`、退回額度（只退一次），截圖任務順便刪掉圖片。完成的工作紀錄保留 1 天、失敗的保留 7 天，之後自動清掉。',
        'Redis 用 `noeviction`：記憶體滿了寧可拒絕寫入，也不能悄悄刪掉佇列裡的工作。另外開 `appendonly`，重啟後佇列還在。',
      ],
    },
    {
      id: 'stream',
      zone: 'redis',
      label: 'Redis Stream',
      sub: '進度事件',
      x: 1025,
      y: 580,
      w: 125,
      files: [
        'apps/worker/src/job-events.service.ts',
        'docs/adr/0004-job-progress-redis-stream.md',
      ],
      notes: [
        'Worker 每完成一步就 `XADD` 到 `job:<id>:events`，API 用 `XREAD BLOCK` 讀出來轉成 SSE 推給瀏覽器。',
        'Stream 會保存事件，SSE 的 event id 就是 Stream 的 entry id：斷線重連時瀏覽器帶 `Last-Event-ID`，API 從那之後接著讀，一則不漏；晚開頁面的人也能從頭重播。',
        '任務結束後保留 24 小時。有了這一層，API 和 Worker 分成兩個容器甚至兩台機器時也不用改程式。',
      ],
    },
    {
      id: 'cache',
      zone: 'redis',
      label: '快取 · 向量',
      sub: 'TTL · HNSW',
      x: 1160,
      y: 580,
      w: 125,
      files: [
        'apps/worker/src/matching/semantic-cache.service.ts',
        'apps/worker/src/matching/quota-budget.ts',
        'apps/worker/src/matching/rate-limiter.ts',
      ],
      notes: [
        'Redis 8 內建的向量索引（HNSW，`idx:scache`）存 Claude 仲裁的判斷，就是 semantic cache：只用在比對仲裁，不用在文字解析（一張歌單只呼叫一次，快取省不了什麼）。',
        '門檻 0.08 由評測集的曲線決定：只看向量時 0.08 會有 24% 的命中是錯的；加上精確檢查後在 0.11 以內誤命中都是 0。另抽 5% 命中存進 `scache:audit`，離線請 Claude 重判估算誤命中率。',
        '同一張截圖的 hash 也快取解析結果（`exact_image`），重複上傳不再呼叫 Claude。',
        '配額預算器的計數器也在這裡。所有快取 key 一律帶 TTL；佇列資料則不能被淘汰。',
      ],
    },
    {
      id: 'compose',
      zone: 'ec2',
      label: 'Docker Compose',
      sub: 'deploy-remote.sh',
      x: 705,
      y: 650,
      files: [
        'infra/compose.yml',
        'infra/compose.prod.yml',
        'infra/backup.sh',
        'scripts/deploy-remote.sh',
      ],
      notes: [
        '六個容器的記憶體上限：Postgres 256 MB、Redis 128 MB、backend 900 MB、Caddy 64 MB、backup 64 MB、Alloy 100 MB，系統約剩 450 MB；另有 2 GB swap 當緩衝。',
        '`backup` 容器用和資料庫同版本的 `postgres:17-alpine`，crond 每天跑一次 `pg_dump`，先檢查備份讀得出來（`pg_restore --list`）才保留。',
        '`deploy-remote.sh` 從 SSM 重新產生 `.env`、拉新 image、`compose up --wait`，health check 通過才算部署成功。',
      ],
    },
    {
      id: 'ssm',
      zone: 'aws',
      label: 'SSM Parameter Store',
      sub: '/trackport/prod/*',
      x: 720,
      y: 795,
      w: 180,
      files: ['scripts/deploy-remote.sh'],
      notes: [
        '所有秘密（`SESSION_SECRET`、`DATABASE_URL`、Google client secret 等）用 SecureString 加密存放。',
        '每次部署時由 EC2 讀出來寫成 `.env`（權限 600）。改秘密只要改 SSM 再部署一次。',
      ],
    },
    {
      id: 'iam',
      zone: 'aws',
      label: 'IAM role',
      sub: '掛在 EC2 上',
      x: 940,
      y: 795,
      files: ['scripts/ec2-bootstrap.sh'],
      notes: [
        '只允許 `ssm:GetParametersByPath` 讀 `/trackport/prod/*`。',
        'AWS CLI 透過 role 自動取得暫時性憑證，機器上不放任何 AWS 金鑰。',
      ],
    },
    {
      id: 'google',
      zone: 'ext',
      label: 'Google',
      sub: 'OIDC · YouTube scope',
      x: 1430,
      y: 110,
      files: [
        'apps/api/src/auth/google-oauth.service.ts',
        'docs/adr/0003-cross-subdomain-session.md',
      ],
      notes: [
        '登入只要 `openid email profile`：任何人都能登入試用。',
        '匯出到 YouTube 時才用 incremental authorization 另外要 YouTube scope，只開放給 Google 測試使用者名單上的帳號。',
        'PKCE + state + nonce，並檢查 `email_verified`。',
      ],
    },
    {
      id: 'claude',
      zone: 'ext',
      label: 'Claude API',
      sub: 'tool use · vision',
      x: 1430,
      y: 230,
      files: [
        'apps/worker/src/llm/track-parser.ts',
        'apps/worker/src/llm/screenshot-parser.ts',
        'apps/worker/src/llm/arbiter.ts',
        'apps/worker/src/llm/pricing.ts',
      ],
      notes: [
        '兩種用途：把文字或截圖解析成結構化曲目，以及在比對信心不足時仲裁候選。文字解析與仲裁用 Haiku 5.5（便宜、快），截圖辨識用 Sonnet 5.5。',
        'Haiku 用 tool use 強制輸出固定 JSON 結構；Sonnet 5.5 不接受強制指定 tool，改用 structured outputs 輸出同樣的 JSON。兩者都再用 Zod 驗證，不合格就重試。',
        '截圖請求開啟伺服器端 fallback（`fallbacks: "default"`）：安全分類器拒絕時，API 在同一次呼叫改用備援模型，費用依實際回答的模型（`response.model`）計算。',
        '費用有三層上限：每人每月 10 次、全站每日預算、Anthropic Console 的每月花費上限。',
      ],
    },
    {
      id: 'mb',
      zone: 'ext',
      label: 'MusicBrainz',
      sub: '標準 ID · ISRC',
      x: 1430,
      y: 350,
      files: ['apps/worker/src/adapters/musicbrainz.adapter.ts'],
      notes: [
        '免費、開放的音樂資料庫，提供標準 recording ID 與 ISRC，讓不同平台的同一首歌能對在一起。',
        '限制每秒 1 次請求，由所有 worker 共用的 Redis 限速器控制（`SET NX PX`），之後拆成多個 worker 也不會超速。',
        '回傳的歌手名稱（藝名、本名、排序名）也會加進評分，讓只寫藝名的官方影片認得出歌手。查不到或回 503 時直接跳過，不讓任務失敗。',
      ],
    },
    {
      id: 'yt',
      zone: 'ext',
      label: 'YouTube Data API',
      sub: '每日 10,000 單位',
      x: 1430,
      y: 470,
      files: [
        'apps/worker/src/adapters/youtube.adapter.ts',
        'apps/worker/src/matching/quota-budget.ts',
      ],
      notes: [
        '最重要的限制：`search.list` 每天只能呼叫約 100 次；建立清單、加入一首歌各花 50 單位。',
        '所以要有「曲目對應表」和「配額預算器」：先查對應表，呼叫前先在 Redis 扣預算，不夠就排到配額重置後。',
        '加歌前先查已加入的曲目，重試不會重複加入。',
      ],
    },
    {
      id: 'spotify',
      zone: 'ext',
      label: 'Spotify Web API',
      sub: 'Personal 方案 · 白名單',
      x: 1430,
      y: 590,
      files: [
        'apps/worker/src/adapters/spotify.adapter.ts',
        'apps/worker/src/export/spotify-resolver.ts',
        'apps/worker/src/oauth/spotify-tokens.ts',
        'apps/api/src/auth/spotify-oauth.service.ts',
        'docs/adr/0002-spotify-development-mode.md',
        'docs/adr/0009-spotify-export.md',
      ],
      notes: [
        '2026 年的規則：個人（Personal，原 Development Mode）方案的 app 擁有者要有 Premium，最多再開放給 5 個帳號，所以 Spotify 匯出只開放給白名單（管理者 + `SPOTIFY_ALLOWED_SUBS`）。',
        '2026 年 2 月的新路徑：`POST /me/playlists`、`/playlists/{id}/items`；搜尋每次最多 10 筆。',
        '和 YouTube 實作同一個 `PlaylistClient` 介面，匯出流程（先存清單 ID、用標記找回、先列再加）完全共用，證明新增平台不用改核心。',
        '收到 429 時把 `Retry-After` 寫進 Redis 的 `ratelimit:spotify`，所有 Spotify 任務一起暫停到那時；`QUOTA_EXCEEDED` 和 403 直接停止，不重試。',
      ],
    },
    {
      id: 'songlink',
      zone: 'ext',
      label: 'song.link',
      sub: '跨平台連結',
      x: 1430,
      y: 710,
      files: ['apps/worker/src/adapters/youtube.adapter.ts'],
      notes: [
        '每首歌產生一個能在任何串流平台打開的連結。不需要使用者授權，所有人都能用。',
        '直接組短網址 `https://song.link/y/<YouTube 影片 ID>`，不呼叫 API（公開 API 已改成需要金鑰），也就沒有速率限制。',
        'CSV 匯出由 API 直接從 DB 產生，不經過外部服務。',
      ],
    },
    {
      id: 'coverart',
      zone: 'ext',
      label: 'Cover Art Archive',
      sub: '專輯封面',
      x: 1690,
      y: 110,
      files: [
        'apps/worker/src/adapters/musicbrainz.adapter.ts',
        'packages/contracts/src/covers.ts',
        'apps/worker/scripts/covers-backfill.ts',
      ],
      notes: [
        'MusicBrainz 的搜尋結果本來就帶著每個錄音所在的專輯（release group），封面網址直接用 ID 組出來，不需要金鑰、不多一次搜尋。',
        '挑專輯：只收這首歌的歌手自己的專輯（不收別人的翻唱、群星合輯、卡拉 OK），官方發行優先，專輯、EP、單曲優先於合輯與現場專輯，再取最早的。新歌比對時用 HEAD 檢查前 3 個有沒有封面（不下載圖片），存進 `canonical_tracks.release_group_mbid`，之後不再查。',
        '沒有封面的歌改用選定影片的 YouTube 縮圖（裁掉上下黑邊）；再沒有就是依歌名產生的漸層色。',
        '第 8 週以前存的歌用 `pnpm --filter @trackport/worker covers:backfill` 補上（每秒 1 次 MusicBrainz）。',
      ],
    },
    {
      id: 'itunes',
      zone: 'ext',
      label: 'iTunes Search API',
      sub: '30 秒試聽',
      x: 1690,
      y: 230,
      files: ['apps/web/src/lib/preview.ts', 'apps/web/src/components/play-button.tsx'],
      notes: [
        '由瀏覽器直接查（允許 CORS、不需要金鑰），API 伺服器不用等它；每個聽眾各自有約每分鐘 20 次的額度。',
        '只在按下播放時才查，同一頁快取結果；先查台灣商店，找不到再查美國。歌名一致才採用，避免播錯歌。',
        '整頁只有一個 `<audio>`：播下一首會停掉上一首；清單的大播放鍵依序播放每首的試聽。',
      ],
    },
    {
      id: 'grafana',
      zone: 'ext',
      label: 'Grafana Cloud',
      sub: 'Prometheus · 儀表板',
      x: 1430,
      y: 815,
      files: [
        'infra/grafana/dashboards/trackport.json',
        'infra/prometheus.yml',
        'docs/adr/0010-observability.md',
      ],
      notes: [
        '免費方案的 Prometheus 與 Grafana。標籤都是固定的小集合（路由用樣板、不放任務 ID），遠低於免費方案的 series 上限。',
        '儀表板是 repo 裡的 JSON，15 個面板：完成與失敗的轉換、各層快取命中率（成功標準 2）、YouTube 配額與 Claude 預算、外部 API 呼叫與 429／5xx（成功標準 3）、延遲、佇列、記憶體。',
        '本機用 `docker compose --profile observability` 開同一份儀表板（Prometheus + Grafana，`localhost:3300`）。',
      ],
    },
    {
      id: 'repo',
      zone: 'cicd',
      label: 'GitHub repo',
      sub: 'main',
      x: 150,
      y: 540,
      files: ['package.json', 'pnpm-workspace.yaml', 'turbo.json'],
      notes: [
        'pnpm workspace + Turborepo 的 monorepo：`apps/web`、`apps/api`、`apps/worker`、`packages/contracts`、`packages/db`。',
        '推到 `main` 同時觸發兩條部署：後端走 GitHub Actions，前端走 Vercel。',
      ],
    },
    {
      id: 'ci',
      zone: 'cicd',
      label: 'Actions · CI',
      sub: 'lint → test → e2e',
      x: 420,
      y: 540,
      files: [
        '.github/workflows/ci.yml',
        'apps/web/e2e/review-export.spec.ts',
        'apps/api/test/browser-server.mjs',
      ],
      notes: [
        'lint、prettier、build、typecheck、單元測試，再用真的 Postgres、Redis service 跑 API 整合測試和 Playwright 瀏覽器測試（貼上 → 確認 → 建立清單、45 首歌的長清單用鍵盤走完）。',
        '瀏覽器測試的 API 是真的 AppModule，只把 Claude、YouTube 和配額換成假的（`apps/api/test/browser-server.mjs`），不花任何配額，結果每次都一樣。',
        '綠燈才會觸發後端部署。',
      ],
    },
    {
      id: 'deploy',
      zone: 'cicd',
      label: 'Actions · Deploy',
      sub: 'production 環境',
      x: 420,
      y: 660,
      files: ['.github/workflows/deploy.yml'],
      notes: [
        'CI 在 `main` 成功後由 `workflow_run` 觸發，也可以手動執行。同時只跑一個部署（concurrency）。',
        'secrets 只有 `EC2_HOST`、`EC2_SSH_KEY`，應用程式的秘密不經過 GitHub。',
      ],
    },
    {
      id: 'ghcr',
      zone: 'cicd',
      label: 'GHCR',
      sub: 'backend image',
      x: 420,
      y: 790,
      files: ['apps/api/Dockerfile'],
      notes: [
        'GitHub 的 image 倉庫。標籤用 commit hash 前 12 碼，每一版都對得回原始碼，退版時指定舊 hash 即可。',
        'multi-stage build + `pnpm deploy --prod`，image 約 200 MB。',
      ],
    },
  ],

  edges: [
    { id: 'browser-web', from: 'browser', to: 'web', label: '頁面請求' },
    { id: 'browser-caddy', from: 'browser', to: 'caddy', label: '直連 api.' },
    {
      id: 'browser-google',
      from: 'browser',
      to: 'google',
      label: '同意畫面',
      via: [
        [140, 18],
        [1430, 18],
      ],
    },
    { id: 'web-caddy', from: 'web', to: 'caddy', label: 'BFF 帶 cookie' },
    { id: 'caddy-api', from: 'caddy', to: 'api', label: ':4000' },
    { id: 'api-google', from: 'api', to: 'google', label: '換 token' },
    {
      id: 'api-spotify',
      from: 'api',
      to: 'spotify',
      label: 'PKCE',
      // Down a lane right of the worker's lines to the external APIs, then into Spotify
      via: [
        [1305, 150],
        [1305, 590],
      ],
    },
    { id: 'api-pgUsers', from: 'api', to: 'pgUsers', label: 'SQL' },
    {
      id: 'api-pgMap',
      from: 'api',
      to: 'pgMap',
      label: '人工確認寫回',
      // Down the gap between pgUsers and the api-queue line
      via: [
        [800, 300],
        [800, 440],
      ],
    },
    {
      id: 'api-queue',
      from: 'api',
      to: 'queue',
      label: 'enqueue',
      via: [
        [815, 200],
        [815, 580],
      ],
    },
    { id: 'queue-worker', from: 'queue', to: 'worker', label: '取出工作' },
    {
      id: 'stream-api',
      from: 'stream',
      to: 'api',
      label: 'XREAD',
      via: [
        [1045, 520],
        [1045, 150],
      ],
    },
    { id: 'worker-stream', from: 'worker', to: 'stream', label: 'XADD' },
    { id: 'worker-pgUsers', from: 'worker', to: 'pgUsers', label: '狀態與結果' },
    { id: 'worker-pgMap', from: 'worker', to: 'pgMap', label: '查／寫' },
    { id: 'worker-embed', from: 'worker', to: 'embed', label: '向量' },
    { id: 'worker-cache', from: 'worker', to: 'cache', label: '相似搜尋' },
    {
      id: 'worker-claude',
      from: 'worker',
      to: 'claude',
      label: 'tool use',
      via: [
        [1265, 340],
        [1265, 230],
      ],
    },
    {
      id: 'worker-mb',
      from: 'worker',
      to: 'mb',
      label: '1 req/s',
      via: [
        [1265, 340],
        [1265, 350],
      ],
    },
    {
      id: 'worker-yt',
      from: 'worker',
      to: 'yt',
      label: '配額',
      via: [
        [1265, 340],
        [1265, 470],
      ],
    },
    {
      id: 'worker-spotify',
      from: 'worker',
      to: 'spotify',
      label: 'adapter',
      via: [
        [1265, 340],
        [1265, 590],
      ],
    },
    {
      id: 'worker-songlink',
      from: 'worker',
      to: 'songlink',
      label: 'adapter',
      via: [
        [1265, 340],
        [1265, 710],
      ],
    },
    {
      id: 'worker-coverart',
      from: 'worker',
      to: 'coverart',
      label: 'HEAD 檢查封面',
      via: [
        [1265, 340],
        [1265, 170],
        [1690, 170],
      ],
    },
    {
      id: 'web-coverart',
      from: 'web',
      to: 'coverart',
      label: '圖片最佳化',
      via: [
        [420, 8],
        [1690, 8],
      ],
    },
    {
      id: 'browser-itunes',
      from: 'browser',
      to: 'itunes',
      label: '試聽查詢',
      via: [
        [200, 28],
        [1780, 28],
        [1780, 230],
      ],
    },
    {
      id: 'alloy-api',
      from: 'alloy',
      to: 'api',
      label: '抓 /metrics',
      via: [
        [1240, 400],
        [1240, 190],
      ],
    },
    {
      id: 'alloy-grafana',
      from: 'alloy',
      to: 'grafana',
      label: 'remote_write',
      via: [
        [1245, 420],
        [1245, 815],
      ],
    },
    { id: 'repo-ci', from: 'repo', to: 'ci', label: 'push' },
    { id: 'repo-vercel', from: 'repo', to: 'vercelBuild', label: 'push' },
    { id: 'vercel-web', from: 'vercelBuild', to: 'web', label: '部署' },
    { id: 'ci-deploy', from: 'ci', to: 'deploy', label: '綠燈' },
    { id: 'deploy-ghcr', from: 'deploy', to: 'ghcr', label: 'push image' },
    { id: 'deploy-compose', from: 'deploy', to: 'compose', label: 'SSH' },
    { id: 'ghcr-compose', from: 'ghcr', to: 'compose', label: 'pull' },
    { id: 'compose-ssm', from: 'compose', to: 'ssm', label: '讀秘密' },
    { id: 'iam-ssm', from: 'iam', to: 'ssm', label: '授權' },
  ],

  flows: [
    {
      id: 'login',
      name: 'Google 登入',
      summary: '瀏覽器直連 api. 完成 OIDC，session cookie 設在上層網域，app. 和 api. 共用。',
      steps: [
        {
          edge: 'browser-caddy',
          note: '使用者在 `app.` 按「使用 Google 登入」，連結直接指向 `api./auth/google`，不經過 BFF。',
        },
        {
          edge: 'caddy-api',
          note: 'API 產生 state、nonce、PKCE verifier，簽進 `tp_oauth_tx` cookie（path `/auth`、10 分鐘），再 302 到 Google。',
        },
        {
          edge: 'browser-google',
          note: 'Google 同意畫面只要 `openid email profile`，任何人都能登入。',
        },
        {
          edge: 'browser-caddy',
          note: 'Google 帶著 code 導回 `/auth/google/callback`；API 比對 state 是否和 cookie 裡的一致，擋掉 CSRF。',
        },
        {
          edge: 'api-google',
          note: '用 code + PKCE verifier 換 token，驗 ID token 的簽章、nonce 和 `email_verified`。',
        },
        {
          edge: 'api-pgUsers',
          note: '依 `google_sub` upsert 使用者；在 `ADMIN_GOOGLE_SUBS` 名單裡的成為管理者。',
        },
        {
          edge: 'browser-caddy',
          reverse: true,
          note: '設定 `tp_session`（HS256 JWT、httpOnly、SameSite=Lax、Domain=上層網域），302 回 `app.`。兩個子網域屬於同一個 site，所以 Lax 就夠，不必用 SameSite=None。',
        },
      ],
    },
    {
      id: 'page',
      name: '頁面請求（BFF）',
      summary: 'Next.js server 帶著使用者的 cookie 呼叫 API，回應用共用 contract 驗證。',
      steps: [
        {
          edge: 'browser-web',
          note: '打開首頁。cookie 在上層網域，所以送往 `app.` 的請求也帶著 `tp_session`。',
        },
        {
          edge: 'web-caddy',
          note: 'Next.js server 平行呼叫 `/me` 和 `/me/usage`，手動轉送 cookie header，`cache: no-store`。',
        },
        { edge: 'caddy-api', note: 'SessionGuard 驗 JWT；沒有或過期就回 401。' },
        { edge: 'api-pgUsers', note: '查使用者，並用台北時間算出本月已用次數與重置日。' },
        {
          edge: 'browser-web',
          reverse: true,
          note: '回應通過 Zod 驗證後渲染「本月剩 N 次」；401 就顯示登入按鈕。',
        },
      ],
    },
    {
      id: 'create',
      name: '建立轉換任務',
      summary: '檢查額度、寫入任務、丟進佇列，立刻回 202。',
      steps: [
        {
          edge: 'browser-web',
          note: '表單送出 server action，附上表單載入時產生的 `Idempotency-Key`；連點兩次或逾時重送都沿用同一把。',
        },
        {
          edge: 'web-caddy',
          note: 'Next.js server 轉送 cookie 呼叫 `POST /jobs`（BFF）。輸入可以是文字、單獨一個 YouTube 歌單網址，或最多 3 張截圖：截圖已在瀏覽器縮小，3 張加起來不超過 Vercel function 4.5 MB 的請求上限。',
        },
        {
          edge: 'caddy-api',
          note: '先驗證輸入（截圖檢查檔案簽名、歌單網址檢查是否讀得到），不合格回 400 且不扣次數。額度守衛：一般帳號每月 10 次，用完回 429；全站每日預算用完回 503。相同 `Idempotency-Key` 重送時回傳原本的 jobId，不會重複扣次數。',
        },
        {
          edge: 'api-pgUsers',
          note: '同一個 transaction 寫入 `conversion_jobs`（`queued`）並扣用量。',
        },
        {
          edge: 'api-queue',
          note: 'transaction 提交後才把工作排進 BullMQ 的 `conversion` 佇列：內容只有 `{ jobId }`，BullMQ 的 jobId 就是任務 ID，同一個任務不會排兩次；Worker 也不會撿到被 rollback 掉的任務。',
        },
        {
          edge: 'browser-web',
          reverse: true,
          note: '立刻回 202 和 jobId，頁面導到 `/jobs/:id` 並訂閱 SSE。API 從不等待外部服務。',
        },
      ],
    },
    {
      id: 'parse',
      name: '解析',
      summary: '把文字、截圖或 YouTube 歌單變成結構化曲目。',
      steps: [
        {
          edge: 'queue-worker',
          note: 'Worker 取出 `conversion` 工作（一個工作依序做完解析與比對），任務狀態改為 `parsing`。之前的嘗試已經解析過，就直接跳到比對。',
        },
        {
          edge: 'worker-cache',
          note: '截圖先用所有圖片的 SHA-256 查精確快取（30 天）；同樣的截圖解析過就直接用結果，不呼叫 Claude，`llm_calls` 記 `cache_layer = exact_image`。截圖不用語意快取：兩張不同的圖絕不能共用答案。',
        },
        {
          edge: 'worker-yt',
          note: '如果輸入是 YouTube 歌單網址，用 `playlistItems.list` 抓影片標題和頻道（每頁 50 支、1 單位，比搜尋便宜很多），略過已刪除和私人影片，存進 `source_payload`。每支影片寫成一行「標題 [channel: 頻道]」交給 Claude；解析出的 `raw` 對回原本那一行，記在 `job_tracks.source_video_id`。',
        },
        {
          edge: 'worker-claude',
          note: '截圖可以上傳、直接貼上（⌘V／Ctrl+V）或拖進表單。文字交給 Haiku，用 tool use 強制輸出 `{ raw, artist, artist_aliases, title, version, confidence }` 陣列；截圖交給 Sonnet 5.5（最多 3 張，瀏覽器先縮到長邊 2576 px 的 JPEG），因為 Sonnet 5.5 不接受強制 tool，改用 structured outputs 輸出同樣的 JSON，連續捲動的截圖重疊的歌只算一次。兩者都用 Zod 驗證；不合格就重試；解析完立刻刪掉圖片，只留 hash（任務失敗時也一樣）。`artist_aliases` 是歌手的其他名字（金泰亨 → V），只用來在影片標題裡認出歌手。token 用量記到 `llm_calls`。',
        },
        { edge: 'worker-pgUsers', note: '寫入 `job_tracks`，狀態改為 `matching`。' },
        { edge: 'worker-stream', note: '發出「解析完成，共 N 首」事件，同一個工作接著進入比對。' },
      ],
    },
    {
      id: 'match',
      name: '比對',
      summary: '每首歌先用最便宜的方法，解決不了才往下一層。',
      steps: [
        { edge: 'worker-pgMap', note: '第 1 層：查曲目對應表。命中就結束，不花任何配額和 token。' },
        {
          edge: 'worker-mb',
          note: '第 2 層：MusicBrainz 取標準 recording ID 與 ISRC，所有 worker 共用 Redis 限速器，每秒最多 1 次。查不到或服務掛了就跳過，不讓任務失敗。',
        },
        {
          edge: 'worker-coverart',
          note: '新歌順便決定封面：從 MusicBrainz 回傳的專輯裡挑代表的那張，HEAD 確認 Cover Art Archive 真的有圖，存進標準曲目。之後每次轉換這首歌都直接有封面。',
        },
        {
          edge: 'worker-pgMap',
          note: '用 MusicBrainz 的標準曲目再查一次對應表：寫法不同（Jay Chou／周杰倫）也能命中。',
        },
        {
          edge: 'worker-pgMap',
          note: '來源是 YouTube 歌單時，搜尋前先評這首歌原本那支影片：分數 ≥ 0.75 直接採用並寫回對應表；0.4 到 0.75（歌詞影片、現場版）只在這次任務採用，不寫回共用的對應表；低於 0.4 才搜尋，原影片留在候選裡。',
        },
        {
          edge: 'worker-yt',
          note: '第 3 層：YouTube 搜尋取前 5 筆，再用 `videos.list`（1 單位）補上影片長度後評分。搜尋前先在 Redis 扣配額預算，不夠就改成 delayed job 排到配額重置後；搜尋結果依查詢字串快取 7 天（空結果 1 天）；原歌名搜不到時，改用羅馬拼音或英文歌名再搜一次。',
        },
        {
          edge: 'worker-embed',
          note: '第 4 層：規則評分不夠確定時，先在本機把「歌手 + 歌名」轉成向量（multilingual-e5-small，384 維）。',
        },
        {
          edge: 'worker-cache',
          note: 'Semantic cache：在 Redis 向量索引找 Claude 以前對「同一首歌、別的寫法」給過的判斷。TAG 精確過濾 prompt 版本、版本（live / remix）和候選影片 ID（只會把「A 是對的」用在 A 身上），cosine 距離 ≤ 0.08，再用規則確認快取的影片標題包含這次的歌名、快取的歌名也出現在這次的歌名或別名裡。命中就不呼叫 Claude，`llm_calls` 記一筆 `cache_layer = semantic`、0 元。',
        },
        {
          edge: 'worker-claude',
          note: '第 5 層：快取沒命中才交給 Claude 仲裁；信心 ≥ 0.7 的判斷寫回 semantic cache（7 天）。同一時間的相同請求用 SET NX 鎖住，只有一個會真的呼叫 Claude。',
        },
        {
          edge: 'worker-yt',
          note: '規則和 Claude 都沒把握時，同樣的查詢加上 `official` 再搜一次（同樣先扣配額），新的候選併入後由規則與 Claude 重新決定。官方影片常被現場版、直拍擠出前 5 筆；只有原本要留給使用者的歌才多花這一次。50 首評測集因此從 88% 到 94%（不算一筆標註修正是 92%），多花 5 次搜尋。',
        },
        {
          edge: 'worker-pgUsers',
          note: '存下候選與分數；仍然不確定的曲目標成待確認，任務進入 `reviewing`，由使用者在確認頁選擇。',
        },
        {
          edge: 'worker-pgMap',
          note: '所有確定的結果（含使用者確認）寫回對應表，系統用得越多，比對越便宜。',
        },
      ],
    },
    {
      id: 'progress',
      name: '即時進度（SSE）',
      summary: 'Worker → Redis Stream → API → SSE，瀏覽器直連 api.。',
      steps: [
        {
          edge: 'browser-caddy',
          note: '`new EventSource(api./jobs/:id/events, { withCredentials: true })`。直連 `api.`，因為 Vercel function 有執行時間上限，長連線會被切斷。',
        },
        {
          edge: 'caddy-api',
          note: 'Caddy 不緩衝串流；API 從 Stream 開頭（或 `Last-Event-ID` 之後）開始讀，先補送已發生的事件，再即時推送。',
        },
        {
          edge: 'worker-stream',
          note: 'Worker 每推進一步就 `XADD` 到 `job:<id>:events`。配額用完時另外發一則 `waiting` 事件，告訴頁面什麼時候自動繼續。',
        },
        {
          edge: 'stream-api',
          note: 'API 用 `XREAD BLOCK` 等新事件，轉成 SSE；event id 就是 Stream 的 entry id。',
        },
        {
          edge: 'browser-caddy',
          reverse: true,
          note: '推給瀏覽器。斷線重連時帶 `Last-Event-ID`，API 從那一則之後接著讀，進度不會漏。任務到 `done`、`failed` 或 `reviewing`（有歌待確認）時結束串流。',
        },
      ],
    },
    {
      id: 'review',
      name: '人工確認',
      summary: '每首歌一張卡片；勾選、選影片、調整順序都先樂觀更新，再等 API 確認。',
      steps: [
        {
          edge: 'browser-web',
          note: '比對完成後每首歌是一張卡片，點開放大成詳細面板（共享版面動畫）。也能只用鍵盤：方向鍵換歌、`Enter` 打開、空白鍵勾選、數字鍵選候選、`/` 貼網址、`n` 跳到下一首待確認；手機上左右滑卡片加入或不加入。按下去畫面立刻更新（React `useOptimistic`），API 失敗就自動退回。',
        },
        {
          edge: 'browser-itunes',
          note: '卡片上的播放鍵：瀏覽器直接向 iTunes 查 30 秒試聽，不經過我們的伺服器。',
        },
        {
          edge: 'web-caddy',
          note: 'Server action 轉送 cookie 呼叫 `PATCH /jobs/:id/tracks/:trackId`（BFF）。',
        },
        { edge: 'caddy-api', note: '只有任務擁有者（或管理者）看得到這個任務，其他人一律 404。' },
        {
          edge: 'api-pgUsers',
          note: '貼上的網址先在 API 解析出影片 ID，不在候選裡才呼叫 `videos.list`（1 單位，同樣先扣配額預算）。選定的影片標成 `decided_by = user`。取消勾選只改 `included`；沒有「勾選且待確認」的歌之後任務變成 `done`，再勾回來就回到 `reviewing`。拖曳後的順序寫進 `playlist_order`。',
        },
        {
          edge: 'api-pgMap',
          note: '寫入 `mapping_votes`：使用者自己的下一個任務馬上用這個答案。兩位使用者選了同一支（或管理者選的）才改寫全站的 `platform_mappings`，而且 `user` 來源不會再被規則或 Claude 蓋掉。',
        },
      ],
    },
    {
      id: 'export',
      name: '匯出',
      summary: '需要時才要求平台權限；重試在任何一步都安全，不會重複建清單或加歌。',
      steps: [
        {
          edge: 'browser-caddy',
          note: '還沒授權 YouTube 時，頁面導向 `GET /auth/google/youtube`（整頁跳轉，不是 fetch）；Spotify 則是 `GET /auth/spotify`。CSV 由 API 直接產生。',
        },
        {
          edge: 'api-google',
          note: 'Incremental authorization：只多要 YouTube scope，加上 `include_granted_scopes`、`access_type=offline`、`prompt=consent` 確保拿到 refresh token。回來時檢查 Google 帳號（`sub`）必須和登入的是同一個，scope 也真的有勾。',
        },
        {
          edge: 'api-spotify',
          note: 'Spotify：Authorization Code + PKCE。驗證狀態與 verifier 放在 Redis（10 分鐘），callback 換到的 token 先加密暫存（5 分鐘），轉回 API 自己的網域後，只有開始這個流程的 session 能領走；別人點了授權連結也綁不到他的帳號。',
        },
        {
          edge: 'api-pgUsers',
          note: 'Token 用 AES-256-GCM 加密存進 `oauth_accounts`，使用者 ID 與 token 種類綁在 AAD，密文搬到別人那一列也解不開。接著 `POST /jobs/:id/export`：條件式更新 `done → exporting`，只放行一個請求。',
        },
        {
          edge: 'api-queue',
          note: '丟進 export 佇列，回 202 和事件游標；瀏覽器從游標之後接收進度。',
        },
        {
          edge: 'queue-worker',
          note: 'Worker 解密 token，過期前一分鐘自動用 refresh token 換新；refresh token 失效（使用者撤銷、或測試模式 7 天到期）就請使用者重新連結。',
        },
        {
          edge: 'worker-yt',
          note: '建立清單（50 單位）後馬上存 ID；回應遺失時，重試用描述裡的任務 ID 找回同一個清單。之後每次匯出都是同步：先讀出清單現在的內容，移除 TrackPort 放進去、但已經取消勾選的歌（使用者自己加的不動），再照任務的順序排好：已經排對的最長一段不動，其餘的移動或插入到位（加、刪、移動每次 50 單位）。每次嘗試都從清單的實際內容算起，任何時候中斷重試都不會重複加歌或移錯。',
        },
        {
          edge: 'worker-spotify',
          note: '匯出到 Spotify 時才把每首歌對到 Spotify：先查共用對應表，再用 MusicBrainz 給的 ISRC 精確查同一個錄音，接著搜尋（先 `track:` `artist:` 精確欄位，找不到再用「歌手 歌名」與別名放寬，YouTube 影片的頻道名也當成歌手別名），以同一套規則評分；規則沒把握時交給 Claude 仲裁（例如羅馬拼音的 bungeitengoku 就是 文藝天国）。結果寫回 `platform_mappings`。還是找不到的歌記在 `playlist_exports.missing`，頁面逐首列出。之後的建清單與同步（加入、移除、排序）和 YouTube 共用同一段程式；收到 429 時所有 Spotify 任務一起暫停到 `Retry-After`。',
        },
        { edge: 'worker-songlink', note: '為每首歌產生跨平台連結。' },
        {
          edge: 'worker-stream',
          note: '每加一首推一次進度；完成後狀態回到 `done` 並附上清單網址。失敗時也回到 `done`（歌曲結果都還在），錯誤記在 `playlist_exports.error`，可以再按一次。每個平台各有一筆 `playlist_exports`，同一個任務可以同時有 YouTube 和 Spotify 清單。',
        },
      ],
    },
    {
      id: 'observe',
      name: '監控',
      summary: '後端自己計數，Alloy 每 30 秒抓一次推到 Grafana Cloud；EC2 不存時序資料。',
      steps: [
        {
          edge: 'worker-yt',
          note: '每個外部呼叫（YouTube、Claude、MusicBrainz、Spotify、Google）都走注入的 fetch，在那一層依服務與結果（2xx、4xx、429、5xx、error）計數並記錄延遲。429 和 5xx 的曲線往上、失敗的轉換卻沒動，就是重試在發揮作用（成功標準 3）。',
        },
        {
          edge: 'worker-pgMap',
          note: '每首歌比對完回報對應表命中或未命中；搜尋快取、semantic cache、截圖精確快取也各自回報。對應表命中率就是「第二次轉換不再花搜尋與 Claude」的比例（成功標準 2）。',
        },
        {
          edge: 'alloy-api',
          note: '每 30 秒從 Docker 內網抓 `backend:4000/metrics`。抓取當下才去 Redis 讀今天的 YouTube 配額、Claude 花費和佇列長度，重啟不會歸零；已知的計數先從 0 開始，重啟後的第一批任務也算得到。',
        },
        {
          edge: 'alloy-grafana',
          note: 'remote_write 推到 Grafana Cloud 的 Prometheus。儀表板（repo 裡的 JSON）顯示完成與失敗的轉換、各層快取命中率、配額與預算、外部 API、延遲、佇列與記憶體。',
        },
        {
          edge: 'browser-caddy',
          note: '從外面打 `api./metrics` 會被 Caddy 直接回 404，指標只在 Docker 內網看得到。',
        },
      ],
    },
    {
      id: 'share',
      name: '分享',
      summary: '公開、唯讀的歌單頁：封面、試聽與連結，貼到 LINE 或 IG 會顯示封面拼貼。',
      steps: [
        {
          edge: 'web-caddy',
          note: '擁有者按「分享」：server action 呼叫 `POST /jobs/:id/share`。每次都回同一個 slug，直到按「停止分享」。',
        },
        {
          edge: 'api-pgUsers',
          note: '`share_slug` 是 72 位元的亂數（12 個 base64url 字元），不是任務 ID：關掉分享就作廢，再分享會是新連結。',
        },
        {
          edge: 'browser-web',
          note: '任何人打開 `/s/{slug}`，不需要登入。Next.js server 不帶 cookie 呼叫 `GET /share/:slug`，只拿到勾選且找到的歌（依播放清單順序），沒有擁有者的任何資料。',
        },
        {
          edge: 'web-coverart',
          note: '`opengraph-image` 抓前 4 首的封面（沒有就用 YouTube 縮圖）拼成 1200×630 的預覽圖；中文標題用 Noto Sans TC，只下載圖上用到的字。',
        },
        {
          edge: 'web-caddy',
          note: '看的人按「建立我的播放清單」：server action 呼叫 `POST /share/:slug/copy`（沒登入就先登入，`returnTo` 帶回這一頁）。API 把這些歌和選好的影片複製成他自己的任務，狀態直接是 `done`，接著用一般的匯出流程放進他的 YouTube 或 Spotify。不重新解析或搜尋，所以不花 Claude、YouTube 配額，也不佔每月次數；同一個人重複按會回到同一份。另有「在 YouTube 直接播放」：YouTube 自己的 `watch_videos` 連結，不用登入就開成一份臨時清單。',
        },
      ],
    },
    {
      id: 'deploy-backend',
      name: '後端部署',
      summary: 'CI 綠燈 → GHCR → SSH 到 EC2 → 從 SSM 取秘密 → 拉新版重啟。',
      steps: [
        {
          edge: 'repo-ci',
          note: 'push 到 `main` 觸發 CI：lint、prettier、build、typecheck、單元測試、API 整合測試。',
        },
        {
          edge: 'ci-deploy',
          note: 'CI 綠燈後由 `workflow_run` 觸發部署，跑在 GitHub 的 `production` environment。',
        },
        {
          edge: 'deploy-ghcr',
          note: 'build `linux/amd64` image（`node:24-slim`：embedding 模型的 onnxruntime 需要 glibc），建置時就下載模型到 `/app/models`，正式環境不會在執行時下載。標籤是 commit hash 前 12 碼和 `latest`，推到 GHCR。',
        },
        {
          edge: 'deploy-compose',
          note: '用 `EC2_SSH_KEY` 登入，複製 compose 檔與 `deploy-remote.sh`；GHCR token 從 stdin 傳入，不出現在指令紀錄。',
        },
        {
          edge: 'iam-ssm',
          note: 'EC2 的 IAM role 允許讀 `/trackport/prod/*`，機器上不需要任何 AWS 金鑰。',
        },
        {
          edge: 'compose-ssm',
          note: '讀出所有參數寫成 `.env`（權限 600）。秘密不在 git，也不在 GitHub。',
        },
        { edge: 'ghcr-compose', note: '`docker compose pull` 拉新 image。' },
        {
          node: 'compose',
          note: '`compose up -d --wait`：只替換有變動的容器，health check 120 秒內沒通過就算部署失敗。API 開機自動跑 migration，最後清掉舊 image。',
        },
      ],
    },
    {
      id: 'deploy-web',
      name: '前端部署',
      summary: 'Vercel 的 Git integration 自動建置與部署。',
      steps: [
        {
          edge: 'repo-vercel',
          note: 'Vercel 偵測到 push，用 pnpm 安裝，turbo 只建 `@trackport/web`。PR 會產生 preview 網址。',
        },
        {
          edge: 'vercel-web',
          note: '`NEXT_PUBLIC_API_URL` 在 build 時寫進程式碼，部署到 `app.` 網域。',
        },
      ],
    },
  ],

  // Database tab. Table and column names must match packages/db/src/schema.ts;
  // docs/architecture/check.mjs compares them so the diagram cannot drift from the schema.
  // Table x/y is the top-left corner; `lane` is the x of the vertical run of a relation line.
  db: {
    summary:
      'PostgreSQL 17，Drizzle ORM 定義在 `packages/db/src/schema.ts`。資料分成兩類：屬於單次轉換的「任務資料」，和全站共用、越用越準的「曲目資產」。',
    principles: [
      '任務資料跟著使用者走：刪除帳號會 cascade 刪掉任務、授權和用量；曲目資產不屬於任何人，永遠保留。',
      '狀態以 Postgres 為準。Redis 只負責傳遞工作和事件，重啟或清空都不會遺失任何任務進度。',
      '重送不會重複：`(user_id, idempotency_key)` 唯一，用量用原子 upsert 累加，失敗的任務用 `quota_refunded` 確保只退還一次。',
      '主鍵一律用隨機 UUID，網址上的 jobId 猜不到、也看不出系統有多少資料。',
      '時間一律 `timestamptz`；用量的月份是台北時間的 `YYYY-MM` 字串，換月不受伺服器時區影響。',
      'token 欄位以 AES-GCM 加密後才存入（`*_enc`），金鑰放在 SSM，資料庫外洩也拿不到明文。',
    ],
    enums: [
      {
        name: 'job_status',
        values: ['queued', 'parsing', 'matching', 'reviewing', 'exporting', 'done', 'failed'],
        note: '任務的狀態機，依序前進；任一階段重試超過次數才進 `failed`。',
      },
      {
        name: 'track_status',
        values: ['pending', 'matched', 'needs_review', 'skipped', 'failed'],
        note: '單首歌的比對結果；`needs_review` 的歌會出現在人工確認頁。',
      },
      {
        name: 'decided_by',
        values: ['rule', 'llm', 'user'],
        note: '是誰做的決定：評分規則、Claude 仲裁，或使用者手動確認。',
      },
      {
        name: 'cache_layer',
        values: ['none', 'mapping', 'semantic', 'exact_image'],
        note: '這次 AI 呼叫是被哪一層快取省下的，用來算快取命中率。',
      },
    ],
    groups: [
      { id: 'account', label: '帳號與額度' },
      { id: 'job', label: '轉換任務（單次）' },
      { id: 'asset', label: '曲目資產（全站共用）' },
      { id: 'cost', label: '成本紀錄' },
    ],
    tables: [
      {
        id: 'users',
        group: 'account',
        x: 40,
        y: 60,
        desc: 'Google 登入的使用者與每月額度。',
        columns: [
          { name: 'id', type: 'uuid', key: 'pk' },
          {
            name: 'google_sub',
            type: 'text',
            key: 'uq',
            note: 'Google 帳號的永久 ID；email 可能會改，sub 不會。',
          },
          { name: 'email', type: 'text' },
          { name: 'name', type: 'text?' },
          { name: 'avatar_url', type: 'text?' },
          {
            name: 'role',
            type: 'user_role',
            note: '`admin` 不受額度限制，由 `ADMIN_GOOGLE_SUBS` 決定。',
          },
          {
            name: 'job_quota',
            type: 'int',
            note: '每月可建立的任務數，預設 10；可以對個別使用者調整。',
          },
          { name: 'created_at', type: 'timestamptz' },
          { name: 'updated_at', type: 'timestamptz' },
        ],
        notes: [
          '登入時依 `google_sub` 做 upsert：第一次登入建立，之後更新名字和頭像。',
          '額度上限放在使用者身上、用量放在 `usage_counters`，調整上限不必動到用量紀錄。',
        ],
      },
      {
        id: 'usage_counters',
        group: 'account',
        x: 40,
        y: 360,
        desc: '每位使用者每個月已用的任務數。',
        columns: [
          { name: 'user_id', type: 'uuid', key: 'pk', ref: 'users.id' },
          { name: 'period', type: 'text', key: 'pk', note: '台北時間的月份，例如 `2026-12`。' },
          { name: 'jobs_used', type: 'int' },
        ],
        notes: [
          '主鍵是 `(user_id, period)`：每人每月一列，換月自然歸零，不用排程重設。',
          '扣次數用一句 `INSERT … ON CONFLICT DO UPDATE SET jobs_used = jobs_used + 1 WHERE jobs_used < quota`，並發請求也不會超用。',
        ],
      },
      {
        id: 'oauth_accounts',
        group: 'account',
        x: 40,
        y: 516,
        desc: '使用者授權給 TrackPort 的平台帳號（YouTube 走 Google、Spotify）。',
        columns: [
          { name: 'id', type: 'uuid', key: 'pk' },
          { name: 'user_id', type: 'uuid', key: 'fk', ref: 'users.id' },
          {
            name: 'provider',
            type: 'oauth_provider',
            note: '`google`（YouTube scope）或 `spotify`。',
          },
          { name: 'provider_account_id', type: 'text' },
          { name: 'access_token_enc', type: 'text?', note: 'AES-GCM 加密。' },
          {
            name: 'refresh_token_enc',
            type: 'text?',
            note: 'AES-GCM 加密；匯出時由 Worker 解密使用。',
          },
          {
            name: 'scopes',
            type: 'text[]',
            note: '已取得的權限，用來判斷要不要再做 incremental authorization。',
          },
          { name: 'expires_at', type: 'timestamptz?' },
          { name: 'created_at', type: 'timestamptz' },
          { name: 'updated_at', type: 'timestamptz' },
        ],
        notes: [
          '`(user_id, provider)` 唯一：每個平台只綁一個帳號，重新授權就是覆蓋同一列。',
          '登入本身不需要存 token（session 用 JWT）；只有要代替使用者操作 YouTube、Spotify 時才存。',
          '加密時把「使用者 ID、平台、token 種類」放進 AES-GCM 的 AAD：密文被搬到別人那一列，或 access 與 refresh 對調，都會解密失敗。',
        ],
      },
      {
        id: 'conversion_jobs',
        group: 'job',
        x: 340,
        y: 60,
        desc: '一次歌單轉換。狀態欄位就是整個任務的狀態機。',
        columns: [
          {
            name: 'id',
            type: 'uuid',
            key: 'pk',
            note: '同時是 BullMQ 的 jobId 和 SSE channel 名稱。',
          },
          { name: 'user_id', type: 'uuid', key: 'fk', ref: 'users.id' },
          {
            name: 'source_type',
            type: 'source_type',
            note: '`text`、`screenshot` 或 `youtube_playlist`。',
          },
          {
            name: 'source_payload',
            type: 'jsonb',
            note: '原始輸入：文字；歌單網址與讀到的影片；或截圖（解析前存 base64，曲目存好後只留 SHA-256）。',
          },
          { name: 'target_platform', type: 'platform' },
          { name: 'status', type: 'job_status' },
          {
            name: 'idempotency_key',
            type: 'text',
            note: '前端每次送出產生一個；網路重送時回傳同一個任務。',
          },
          {
            name: 'quota_refunded',
            type: 'bool',
            note: '系統原因失敗時退還次數，這個旗標確保只退一次。',
          },
          { name: 'error', type: 'text?' },
          {
            name: 'share_slug',
            type: 'text?',
            key: 'uq',
            note: '公開頁 `/s/{slug}`；null 表示沒有分享。關掉分享就清空。',
          },
          { name: 'created_at', type: 'timestamptz' },
          { name: 'updated_at', type: 'timestamptz' },
        ],
        notes: [
          '`(user_id, idempotency_key)` 唯一，重複送出會撞上約束，API 改為回傳原本的任務。',
          '索引 `(user_id, created_at)`：「我的任務」列表依時間排序，不用掃全表。',
          '輸入格式不同，所以 `source_payload` 用 jsonb，結構由 contracts 的 Zod schema 驗證。',
          '匯出狀態不放在這張表：一個任務可以同時匯出到 YouTube 和 Spotify，各自記在 `playlist_exports`。匯出時 `status` 暫時變成 `exporting`，同一時間只會有一個匯出。',
        ],
      },
      {
        id: 'playlist_exports',
        group: 'job',
        x: 340,
        y: 408,
        desc: '一個任務在某個平台的播放清單。',
        columns: [
          { name: 'job_id', type: 'uuid', key: 'pk', ref: 'conversion_jobs.id' },
          { name: 'platform', type: 'platform', key: 'pk', note: '`youtube` 或 `spotify`。' },
          {
            name: 'playlist_id',
            type: 'text?',
            note: '建立清單後、加歌之前就存下；重試或再次匯出都加到同一個清單。',
          },
          { name: 'exported_at', type: 'timestamptz?', note: '最近一次匯出完成的時間。' },
          {
            name: 'error',
            type: 'text?',
            note: '最近一次匯出失敗的原因；失敗時任務回到 `done`，歌曲結果不受影響。',
          },
          {
            name: 'missing',
            type: 'int[]',
            note: '最近一次匯出沒加進清單的歌（位置）：Spotify 上找不到，或 YouTube 拒絕的影片。頁面逐首列出，附搜尋連結讓使用者自己補。',
          },
          {
            name: 'managed_items',
            type: 'text[]?',
            note: 'TrackPort 放進清單的影片 ID 或 Spotify URI。同步時只會移除這些（取消勾選的歌），使用者自己加進清單的歌不動。加入前先記下，回應遺失也不會漏記。`null`：記錄之前就匯出的清單，第一次同步時把清單現有的內容都當成 TrackPort 的。',
          },
          { name: 'updated_at', type: 'timestamptz' },
        ],
        notes: [
          '主鍵 `(job_id, platform)`：每個平台一個清單。第 6 週加入 Spotify 時從 `conversion_jobs` 拆出來，migration 先把舊的 YouTube 匯出紀錄搬過來再刪欄位。',
          '清單描述裡寫 `TrackPort job <id>`：建立清單的回應遺失時，重試用這個標記找回清單，不會多建一個。',
        ],
      },
      {
        id: 'job_tracks',
        group: 'job',
        x: 640,
        y: 60,
        desc: '任務裡的每一首歌：解析結果與比對狀態。',
        columns: [
          { name: 'id', type: 'uuid', key: 'pk' },
          { name: 'job_id', type: 'uuid', key: 'fk', ref: 'conversion_jobs.id' },
          {
            name: 'position',
            type: 'int',
            note: '在原歌單的順序；沒拖曳排序時，匯出照這個順序排列。',
          },
          { name: 'raw_text', type: 'text', note: '解析前的原始文字，方便除錯與重新解析。' },
          { name: 'artist', type: 'text?' },
          {
            name: 'artist_aliases',
            type: 'text[]',
            note: '解析時 Claude 給的其他名字（金泰亨 → V、Kim Taehyung），只用來在影片標題和頻道裡認出歌手。',
          },
          { name: 'title', type: 'text?' },
          {
            name: 'title_aliases',
            type: 'text[]',
            note: '羅馬拼音或英文歌名（丸ノ内サディスティック → Marunouchi Sadistic）。原歌名搜不到時用來重搜，評分也會比對。',
          },
          {
            name: 'version',
            type: 'text?',
            note: 'live、remix、acoustic 等版本資訊，比對時用來加減分。',
          },
          { name: 'parse_confidence', type: 'real?' },
          { name: 'status', type: 'track_status' },
          { name: 'selected_candidate_id', type: 'uuid?', note: '最後選定的候選。' },
          {
            name: 'canonical_track_id',
            type: 'uuid?',
            key: 'fk',
            ref: 'canonical_tracks.id',
            note: '這首歌對應到的標準曲目，把單次任務和全站共用的對應表連起來。',
          },
          {
            name: 'match_source',
            type: 'match_source?',
            note: '`mapping`：對應表直接命中，沒搜尋也沒呼叫 Claude；`search`：這次搜尋 YouTube 找到的；`playlist`：直接用來源歌單裡的那支影片。',
          },
          {
            name: 'source_video_id',
            type: 'text?',
            note: '來源是 YouTube 歌單時，這首歌來自哪一支影片。比對時先評這支影片，分數夠就不用搜尋。',
          },
          {
            name: 'included',
            type: 'bool',
            note: '卡片右上角的勾選。false 的歌比對結果照留，但不匯出，也不用確認。',
          },
          {
            name: 'playlist_order',
            type: 'int?',
            note: '使用者拖曳後的順序；null 時用 `position`（貼上的順序）。',
          },
        ],
        notes: [
          '`(job_id, position)` 唯一，Worker 重試解析時不會插入重複的歌。',
          '`selected_candidate_id` 刻意不設外鍵：兩張表互相參照會讓插入順序變成雞生蛋問題，改由程式保證一致。',
        ],
      },
      {
        id: 'track_candidates',
        group: 'job',
        x: 640,
        y: 492,
        desc: '每首歌在目標平台找到的候選與分數。',
        columns: [
          { name: 'id', type: 'uuid', key: 'pk' },
          { name: 'job_track_id', type: 'uuid', key: 'fk', ref: 'job_tracks.id' },
          { name: 'provider', type: 'platform' },
          { name: 'external_id', type: 'text', note: 'YouTube 影片 ID 或 Spotify track ID。' },
          { name: 'title', type: 'text' },
          { name: 'artist', type: 'text?' },
          {
            name: 'duration_ms',
            type: 'int?',
            note: '和 MusicBrainz 的長度比較，是評分的重要訊號。',
          },
          { name: 'score', type: 'real' },
          {
            name: 'decided_by',
            type: 'decided_by?',
            note: '被選中時記錄是規則、Claude 還是使用者決定的。',
          },
        ],
        notes: [
          '保留所有候選而不只是贏家：人工確認頁要列出備選，評測時也要能回頭看分數分布。',
          '確定的結果會寫回 `platform_mappings`，下次同一首歌直接命中。',
        ],
      },
      {
        id: 'canonical_tracks',
        group: 'asset',
        x: 940,
        y: 60,
        desc: '經 MusicBrainz 正規化的「標準曲目」，跨平台的共同身分。',
        columns: [
          { name: 'id', type: 'uuid', key: 'pk' },
          { name: 'mbid', type: 'text?', key: 'uq', note: 'MusicBrainz recording ID。' },
          {
            name: 'isrc',
            type: 'text?',
            note: '國際標準錄音代碼，不同平台的同一個錄音會有相同 ISRC。',
          },
          { name: 'artist', type: 'text' },
          { name: 'title', type: 'text' },
          { name: 'duration_ms', type: 'int?' },
          {
            name: 'release_group_mbid',
            type: 'text?',
            note: '封面所在的專輯（MusicBrainz release group），已確認 Cover Art Archive 有圖。',
          },
          { name: 'created_at', type: 'timestamptz' },
        ],
        notes: [
          '`mbid` 唯一、`isrc` 有索引：從任一平台拿到 ISRC 都能找回同一首標準曲目。',
          '`mbid` 可以是空的：MusicBrainz 查不到的歌（例如獨立創作）也能先建立，靠使用者確認累積。',
        ],
      },
      {
        id: 'platform_mappings',
        group: 'asset',
        x: 940,
        y: 312,
        desc: '曲目對應表：標準曲目在各平台的 ID。省下配額與 token 的關鍵。',
        columns: [
          { name: 'canonical_track_id', type: 'uuid', key: 'pk', ref: 'canonical_tracks.id' },
          { name: 'platform', type: 'platform', key: 'pk' },
          { name: 'external_id', type: 'text' },
          { name: 'confidence', type: 'real' },
          {
            name: 'source',
            type: 'decided_by',
            note: '`user` 確認過的優先於 `llm`，`llm` 優先於 `rule`；`user` 來源不會被規則或 Claude 覆蓋。',
          },
          { name: 'confirmed_count', type: 'int', note: '被多少次任務確認過；越高越可信。' },
          { name: 'updated_at', type: 'timestamptz' },
        ],
        notes: [
          '主鍵 `(platform, canonical_track_id)`：每首標準曲目在每個平台只有一個答案，寫回時用 upsert。',
          '命中這張表的歌完全不呼叫 YouTube 搜尋和 Claude，系統用得越多，平均成本越低。',
        ],
      },
      {
        id: 'track_aliases',
        group: 'asset',
        x: 940,
        y: 564,
        desc: '正規化後的「歌手|歌名」寫法，各自指向一首標準曲目。對應表的第一層精確查詢就靠它。',
        columns: [
          {
            name: 'alias_key',
            type: 'text',
            key: 'pk',
            note: '例如 `周杰倫|晴天`；全形、大小寫、標點與「Official MV」都先去掉。',
          },
          { name: 'canonical_track_id', type: 'uuid', key: 'fk', ref: 'canonical_tracks.id' },
          { name: 'created_at', type: 'timestamptz' },
        ],
        notes: [
          '多種寫法可以指向同一首歌：`周杰倫|晴天` 和 `jaychou|sunnyday` 由 MusicBrainz 的同一個錄音連在一起。',
          '查詢順序：Redis 熱快取 `map:youtube:{歌手}:{歌名}`（30 天）→ 這張表 → `platform_mappings`。',
        ],
      },
      {
        id: 'mapping_votes',
        group: 'asset',
        x: 940,
        y: 720,
        desc: '每位使用者對一首歌的手動選擇。決定人工確認能不能改寫全站共用的答案。',
        columns: [
          {
            name: 'user_id',
            type: 'uuid',
            key: 'pk',
            ref: 'users.id',
            note: '刪除帳號時一併刪除。',
          },
          { name: 'platform', type: 'platform', key: 'pk' },
          { name: 'canonical_track_id', type: 'uuid', key: 'pk', ref: 'canonical_tracks.id' },
          { name: 'external_id', type: 'text', note: '這位使用者選的影片。' },
          { name: 'updated_at', type: 'timestamptz' },
        ],
        notes: [
          '主鍵 `(user_id, platform, canonical_track_id)`：每人每首歌一票，改選就覆蓋。',
          '比對時先查任務擁有者自己的選擇，再查 `platform_mappings`：改過的歌下次馬上對，不必等別人同意。',
          '同一支影片累積 2 票（或管理者選的）才寫進 `platform_mappings`：一個帳號無法把熱門歌指到錯的影片，影響所有人。',
        ],
      },
      {
        id: 'llm_calls',
        group: 'cost',
        x: 340,
        y: 788,
        desc: '每一次 AI 呼叫的成本與快取紀錄。',
        columns: [
          { name: 'id', type: 'uuid', key: 'pk' },
          { name: 'job_id', type: 'uuid?', key: 'fk', ref: 'conversion_jobs.id' },
          { name: 'user_id', type: 'uuid?', key: 'fk', ref: 'users.id' },
          {
            name: 'purpose',
            type: 'llm_purpose',
            note: '`parse_text`、`parse_image` 或 `judge`（仲裁）。',
          },
          { name: 'model', type: 'text' },
          { name: 'input_tokens', type: 'int' },
          { name: 'output_tokens', type: 'int' },
          {
            name: 'cost_usd',
            type: 'numeric(12,6)',
            note: '用 numeric 不用浮點數，加總金額才不會有誤差。',
          },
          { name: 'cache_layer', type: 'cache_layer' },
          { name: 'latency_ms', type: 'int' },
          { name: 'created_at', type: 'timestamptz' },
        ],
        notes: [
          '全站每日預算就是把今天的 `cost_usd` 加總，所以 `created_at` 有索引。',
          '外鍵用 `ON DELETE SET NULL`：使用者刪帳號後，成本統計仍然保留。',
          'README 要放的「每張歌單的 Claude 成本」與「快取命中率」都從這張表算出來。',
        ],
      },
    ],
    relations: [
      { from: 'usage_counters.user_id', to: 'users.id', lane: 16 },
      { from: 'oauth_accounts.user_id', to: 'users.id', lane: 28 },
      { from: 'conversion_jobs.user_id', to: 'users.id', lane: 310 },
      { from: 'llm_calls.user_id', to: 'users.id', lane: 295, onDelete: 'set null' },
      { from: 'llm_calls.job_id', to: 'conversion_jobs.id', lane: 325, onDelete: 'set null' },
      { from: 'job_tracks.job_id', to: 'conversion_jobs.id', lane: 610 },
      { from: 'playlist_exports.job_id', to: 'conversion_jobs.id', lane: 595 },
      { from: 'track_candidates.job_track_id', to: 'job_tracks.id', lane: 896 },
      {
        from: 'job_tracks.selected_candidate_id',
        to: 'track_candidates.id',
        lane: 910,
        logical: true,
        label: '不設外鍵',
        labelAt: [905, 450],
      },
      {
        from: 'track_candidates.external_id',
        to: 'platform_mappings.external_id',
        lane: 925,
        logical: true,
        label: '確定後寫回',
        labelAt: [925, 500],
      },
      { from: 'platform_mappings.canonical_track_id', to: 'canonical_tracks.id', lane: 1200 },
      { from: 'track_aliases.canonical_track_id', to: 'canonical_tracks.id', lane: 1214 },
      { from: 'mapping_votes.canonical_track_id', to: 'canonical_tracks.id', lane: 1228 },
      {
        from: 'job_tracks.canonical_track_id',
        to: 'canonical_tracks.id',
        lane: 932,
        onDelete: 'set null',
      },
    ],
  },

  // "失敗與重試" tab: how every error is classified, and what makes retries safe
  reliability: {
    summary:
      '外部服務一定會失敗。每個錯誤先分類：暫時性的交給重試，需要人處理的立刻停，輸入本身的問題直接告訴使用者。任務不會卡在半路，也不會重複扣錢。',
    lanes: [
      {
        id: 'transient',
        label: '暫時性錯誤',
        tone: 'ink',
        examples: [
          'Claude 429 限流、529 過載、連線逾時',
          'YouTube 5xx',
          '解析輸出被截斷（`max_tokens`）',
        ],
        steps: [
          'Anthropic SDK 先自動重試 2 次',
          '仍失敗就拋出一般 Error，BullMQ 重試，共 3 次（5 秒、10 秒指數退避）',
          '每次重試從資料庫接續：已解析就不再呼叫 Claude，已找到的歌不再搜尋',
        ],
        outcome: '3 次都失敗才標成 failed',
        refund: true,
        files: ['apps/worker/src/conversion-queue.ts', 'apps/worker/src/conversion.processor.ts'],
      },
      {
        id: 'operator',
        label: '需要人處理',
        tone: 'red',
        examples: [
          'Claude 400 餘額不足、401 金鑰錯誤、403 無權限',
          'YouTube 400／403 金鑰錯誤或 API 未啟用',
          '金鑰未設定、全站每日預算用完',
        ],
        steps: [
          '拋出 `JobFailure`（繼承 BullMQ 的 `UnrecoverableError`）',
          'BullMQ 跳過剩下的重試：同樣的錯誤等幾秒不會自己好',
          '使用者看到固定的中文訊息；上游錯誤原文只寫進 log',
        ],
        outcome: '立刻標成 failed',
        refund: true,
        files: [
          'apps/worker/src/errors.ts',
          'apps/worker/src/llm/track-parser.ts',
          'apps/worker/src/adapters/youtube.adapter.ts',
        ],
      },
      {
        id: 'input',
        label: '輸入本身的問題',
        tone: 'mute',
        examples: ['貼上的內容裡找不到任何歌', 'Claude 拒絕處理（`stop_reason: refusal`）'],
        steps: ['拋出 `JobFailure`（`refund: false`）', '不重試：同樣的輸入再試一次，結果也一樣'],
        outcome: '立刻標成 failed',
        refund: false,
        files: ['apps/worker/src/errors.ts'],
      },
      {
        id: 'quota',
        label: '外部配額用完',
        tone: 'ink',
        examples: [
          'YouTube 當日搜尋次數或 10,000 單位用完',
          '預算器先擋下，或 YouTube 自己回 403 `quotaExceeded`',
        ],
        steps: [
          '拋出 `QuotaExhausted`：這不是失敗',
          '`job.moveToDelayed` 排到太平洋時間午夜（台北下午 4 點）之後，再拋 `DelayedError`',
          '已比對的歌留著，其餘歌曲在配額重置後自動繼續；不算一次重試',
        ],
        outcome: '配額重置後自動完成',
        refund: null,
        files: ['apps/worker/src/matching/quota-budget.ts', 'apps/worker/src/worker.module.ts'],
      },
    ],
    finish: {
      title: '收尾：`ConversionProcessor.fail()`',
      steps: [
        '任務狀態改成 failed，寫入給使用者看的錯誤訊息',
        '要退款時，用條件式更新把 `quota_refunded` 從 false 改成 true；只有搶到的那一次會把當月 `jobs_used` 減 1',
        '發出 SSE `status: failed` 事件，進度頁立即顯示原因',
      ],
      files: ['apps/worker/src/conversion.processor.ts'],
    },
    guarantees: [
      {
        title: 'Idempotency-Key',
        how: '表單載入時產生一把，連點兩次或逾時重送都回同一個任務。`(user_id, idempotency_key)` 唯一，兩個請求同時搶也只會成立一個，輸的那個連同扣次數一起 rollback。',
        file: 'apps/api/src/jobs/jobs.service.ts',
      },
      {
        title: '先 commit 再排隊',
        how: '任務寫入資料庫並提交後才丟進佇列，worker 不會撿到被 rollback 掉的任務。',
        file: 'apps/api/src/jobs/jobs.service.ts',
      },
      {
        title: 'jobId = 任務 ID',
        how: 'BullMQ 以任務 ID 當 jobId，同一個任務不會排兩次。',
        file: 'apps/worker/src/conversion-queue.ts',
      },
      {
        title: '先存再走',
        how: '每一步先寫進 Postgres，重試從中斷處接續，付費的 Claude 呼叫與 YouTube 搜尋不會重做。',
        file: 'apps/worker/src/conversion.processor.ts',
      },
      {
        title: '只退一次',
        how: '`quota_refunded` 用條件式更新，就算失敗處理被觸發兩次，次數也只退一次。',
        file: 'apps/worker/src/conversion.processor.ts',
      },
      {
        title: 'SSE 接續',
        how: 'event id 就是 Redis Stream 的 entry id，斷線重連帶 `Last-Event-ID` 從斷點接著送。',
        file: 'apps/worker/src/job-events.service.ts',
      },
      {
        title: '非必要的服務失敗就降級',
        how: 'MusicBrainz 查不到或掛了，照樣用 YouTube 比對；Claude 仲裁失敗或沒把握，改成「待確認」。這兩個環節只會讓結果變好，不會讓任務失敗。',
        file: 'apps/worker/src/matching/matching-engine.ts',
      },
      {
        title: '寫入目標不重複',
        how: '建立清單後馬上存 ID，回應遺失就用描述裡的任務 ID 找回同一個清單；每次嘗試都先列出清單已有的影片、只加缺少的，任何時候中斷重試都不會重複。兩個同時送出的匯出請求，靠條件式更新只放行一個。',
        file: 'apps/worker/src/export/export.processor.ts',
      },
    ],
  },

  // "成本防護" tab: the layers that keep the Claude bill bounded, outermost first
  costGuard: {
    summary:
      'Claude 是唯一依用量計費的服務。五層防護由外到內，越外層越便宜、越早擋下；最內層是 Anthropic 帳戶端的硬上限，就算程式有 bug，帳單也不會失控。',
    layers: [
      {
        name: '任務大小',
        rule: '每次最多 50 首、5,000 字；截圖最多 3 張',
        where: '`CreateJobRequest` Zod schema，前後端共用同一份',
        response: '400，不扣次數；前端在送出前就提示',
        blocks: '一次任務就吃光預算',
        files: ['packages/contracts/src/jobs.ts'],
      },
      {
        name: '每月額度',
        rule: '一般帳號每月 10 次，管理者不限',
        where:
          '`usage_counters` 一句 upsert 同時檢查與扣除（`ON CONFLICT … WHERE jobs_used < quota`）',
        response: '429 並附重置日；系統原因失敗自動退還',
        blocks: '單一帳號重複使用',
        files: ['apps/api/src/jobs/quota.service.ts'],
      },
      {
        name: '全站每日預算',
        rule: '每天 `CLAUDE_DAILY_BUDGET_USD`（預設 1 美元），台北時間換日',
        where:
          '每次呼叫把 token × 單價累加到 Redis `budget:claude:{日期}`；建立任務前與呼叫 Claude 前各檢查一次',
        response: '新任務回 503；進行中的任務 failed 並退還；管理者不受限',
        blocks: '大量註冊帳號濫用',
        files: ['apps/worker/src/budget.service.ts', 'apps/worker/src/llm/pricing.ts'],
      },
      {
        name: 'Console 花費上限',
        rule: 'Anthropic Console 設每月上限',
        where: 'Anthropic 帳戶端，程式碰不到',
        response: 'API 回 400，任務立刻 failed（`claude_unavailable`）並退還',
        blocks: '程式 bug 造成的失控',
        files: [],
      },
      {
        name: '寫入白名單',
        rule: 'YouTube 匯出只開給 Google 測試名單；Spotify 只開給授權的 5 個帳號',
        where: 'Google OAuth 測試使用者、Spotify Development Mode',
        response: '不在名單內的帳號只能用 song.link 與 CSV',
        blocks: '平台本身的配額與人數上限',
        files: [],
      },
    ],
    measured: [
      {
        label: '7 首歌（實測）',
        value: 'US$0.00033',
        detail: '1,151 輸入 + 383 輸出 token，4.1 秒',
      },
      {
        label: '50 首歌（實測）',
        value: 'US$0.0047',
        detail: '解析 US$0.0027 ＋ 20 首走到 Claude 仲裁 US$0.0020',
      },
      {
        label: '2 張截圖（實測）',
        value: 'US$0.015',
        detail: 'Sonnet 5.5，7 首，6.5 秒；同樣的截圖再傳一次 0 元',
      },
      { label: '每日預算 US$1', value: '約 210 張', detail: '50 首的文字歌單' },
    ],
    notes: [
      '解析用 Claude Haiku 5.5：每百萬 token 輸入 0.10 美元、輸出 0.50 美元（prompt 超過 100K token 時改為 0.50／2.50）。',
      '每次呼叫都寫進 `llm_calls`（token、成本、延遲），每張歌單的成本與快取命中率都從這張表算。',
      'YouTube 是另一種硬限制：每天 10,000 單位、每次搜尋 100 單位，約可搜 100 首。曲目對應表與配額預算器就是為它設計的。',
    ],
  },

  // "三層快取" tab: what each cache layer saves and where it must not be used
  caching: {
    summary:
      '三層快取各自解決不同的重複：結果重複、語意重複、前綴重複。每首歌先查最便宜、最精確的一層，命中就不往下走。',
    layers: [
      {
        name: '曲目對應表',
        match: '精確 key：正規化後的歌手＋歌名',
        store: 'Redis 熱快取 `map:{平台}:{歌手}:{歌名}`（30 天）＋ PostgreSQL `platform_mappings`',
        saves: '同一首歌的整個比對流程：YouTube 搜尋與 Claude 仲裁',
        notFor: '不做模糊比對；寫法不同的交給下一層',
        files: ['apps/worker/src/matching/mapping-store.ts', 'packages/db/src/schema.ts'],
      },
      {
        name: 'Semantic cache',
        match:
          '向量相似度（本機 multilingual-e5-small，384 維，cosine ≤ 0.08）找候選，再用 TAG 與規則精確確認：候選影片、版本、歌名都要對得上',
        store: 'Redis 8 HNSW 向量索引 `idx:scache`（7 天），每筆是 Claude 一次有信心的仲裁',
        saves:
          '寫法不同的同一首歌再次走到仲裁時的 Claude 呼叫（周杰伦 → 周杰倫）。實測第二位使用者換寫法：仲裁 token 少 22%，0 次誤命中',
        notFor:
          '只用在比對仲裁：文字解析一張歌單只呼叫一次，省不了什麼；截圖改用圖片 SHA-256 精確快取（`icache:*`，30 天），兩張不同的圖絕不共用答案',
        files: [
          'apps/worker/src/matching/semantic-cache.service.ts',
          'apps/worker/src/matching/embedding.service.ts',
        ],
      },
      {
        name: 'Claude prompt caching',
        match:
          '完全相同的 prompt 前綴：工具定義＋system prompt，約 1,000 token，超過 Haiku 5.5 的 512 token 門檻',
        store: 'Anthropic 伺服器端，5 分鐘',
        saves: '重複前綴的輸入費用：命中時只收 0.1 倍',
        notFor: '前綴變一個字就整段失效，所以 system prompt 不放時間或使用者資料',
        files: ['apps/worker/src/llm/track-parser.ts'],
      },
    ],
    rules: [
      {
        title: 'metadata 精確過濾',
        how: '`purpose`、`prompt_version`、`version`（live／remix…）、`candidate_id` 用 TAG 欄位完全比對，向量只比「歌手 歌名」。快取絕不會把「影片 A 是對的」套用到影片 B。',
      },
      {
        title: '門檻由評測決定',
        how: '用評測集的 124 種寫法和 100 個難分辨的負例畫曲線（`docs/scache-curve.svg`）。只看向量時，0.08 有 24% 的命中是錯的（七里香和稻香距離只有 0.048）；加上命中後的規則確認（快取影片的標題要包含這次的歌名、快取的歌名也要出現在這次的歌名或別名裡），0.11 以內誤命中都是 0，所以採用 0.08。',
      },
      {
        title: '失效',
        how: '條目 TTL 7 天；改 prompt 或模型時提高 `prompt_version`，舊條目自然查不到，不必清空。',
      },
      {
        title: '防雪崩',
        how: '未命中時用 `SET NX` 對「歌名、版本、候選影片」加鎖，同一時間的相同請求只有一個真的呼叫 Claude，另一個最多等 5 秒拿它的答案。',
      },
      {
        title: '搜尋結果也快取',
        how: 'YouTube 搜尋結果依查詢字串存 7 天。待確認或找不到的歌不會寫進對應表，但第二次也不必再花 100 單位重搜。',
      },
      {
        title: '只快取好結果',
        how: '錯誤、JSON 驗證失敗、低信心的回應都不寫入。',
      },
      {
        title: '監控誤命中',
        how: '命中寫一筆 `llm_calls`（`cache_layer = semantic`、0 元），命中率直接從資料庫算；另抽 5% 命中存進 `scache:audit`，`scache:audit` 指令離線請 Claude 重判，估算誤命中率。快取或模型出錯只會退回直接問 Claude。',
      },
    ],
  },

  // "比對評分" tab: how one YouTube candidate is scored, who decides at each score, real cases
  scoring: {
    summary:
      '規則評分處理大多數歌；只有規則沒把握的中間地帶才交給 Claude，Claude 也沒把握就留給使用者確認。昂貴、不確定的 LLM 永遠是最後一道，而不是第一道。總分除以理論最高分（1.2）而不是封頂在 1，強的候選才不會並列第一。',
    weights: [
      {
        label: '歌名',
        weight: 0.45,
        how: '歌名出現在影片標題的程度（字元雙字組，中日韓文也適用）',
      },
      {
        label: '歌手',
        weight: 0.3,
        how: '歌手的每個名字（本名、藝名、MusicBrainz 名稱）在標題或頻道中出現的最高程度',
      },
      {
        label: '長度',
        weight: 0.25,
        how: '和 MusicBrainz 標準長度的差距：3 秒內滿分，差 30 秒以上 0 分；不知道就給一半',
      },
    ],
    adjustments: [
      {
        label: '版本不符',
        delta: -0.3,
        how: 'live、cover、remix、KTV、粉絲直拍、Performance Video、Dance Practice、THE FIRST TAKE、頒獎典禮…而使用者沒有指定；60 秒以下的片段；指定的版本影片沒提到',
      },
      {
        label: '非官方上傳',
        delta: -0.15,
        how: '中字、中文歌詞、繁中、lyrics、sub、fan made…，或標題有 2 個以上 hashtag',
      },
      {
        label: '官方 MV',
        delta: 0.15,
        how: '標題有 Official MV／Official Music Video／[MV]／官方',
      },
      {
        label: '其他官方上傳',
        delta: 0.12,
        how: 'Official Audio、Visualizer，或頻道是 `- Topic`、VEVO、歌手本人；略低於 MV，兩者才不會並列',
      },
      { label: '搜尋排名', delta: 0.05, how: '第 1 筆 +0.05，往後遞減' },
    ],
    bands: [
      { from: 0, to: 0.4, label: '待確認', who: '保留最接近的結果，交給使用者', tone: 'mute' },
      {
        from: 0.4,
        to: 0.75,
        label: 'Claude 仲裁',
        who: 'Haiku 從前 5 筆中挑，信心 ≥ 0.7 才採用',
        tone: 'ink',
      },
      {
        from: 0.75,
        to: 1,
        label: '規則採用',
        who: '還要領先第二名 0.05 以上，否則也交給 Claude',
        tone: 'red',
      },
    ],
    cases: [
      {
        song: '金泰亨 – Love me again',
        problem:
          '官方 MV 只寫藝名「V」，比對不到本名，歌手分數 0；粉絲中字版把各種名字都塞進標題，反而拿滿分。',
        before: '中字版 0.92、官方 MV 0.67 → 規則直接選中字版',
        after: '解析時取得藝名 V，並對中字扣分 → 官方 MV 0.89、中字版 0.65 → 規則選官方 MV',
        decidedBy: '規則',
      },
      {
        song: '鬍子男dism – Vintage',
        problem:
          '使用者寫英文歌名，影片標題是日文ビンテージ；樂團名 Official髭男dism 裡的「Official」讓舊規則把歌詞版當成官方。',
        before: '舊規則選粉絲歌詞版並寫進對應表',
        after:
          '官方加分只看「Official Video／MV」這類字；最高分 0.645 不夠確定 → Claude 選對官方 Official Video',
        decidedBy: 'Claude',
      },
      {
        song: '椎名林檎 – 丸ノ内サディスティック',
        problem:
          'YouTube Data API 對含有這個日文歌名的查詢一律回 0 筆（換歌手寫法、關掉 safeSearch 都一樣），網站上卻搜得到。空結果還被快取 7 天。',
        before: '直接顯示「找不到」，7 天內重貼也一樣',
        after:
          '解析時取得羅馬拼音 Marunouchi Sadistic；0 筆時用它重搜一次，評分也比對歌名別名 → 規則選中官方 Topic 音源；空結果只快取 1 天',
        decidedBy: '規則',
      },
      {
        song: 'Furui Riho – Your Sun',
        problem: '前 5 筆搜尋結果裡沒有這首歌，最高分的是另一首（太陽になれたら）。',
        before: '第 2 週會直接取第一筆，錯得很有自信',
        after: '規則 0.7 不夠確定、Claude 也沒把握 → 標成待確認，不亂猜',
        decidedBy: '使用者（人工確認）',
      },
    ],
    validation: [
      {
        title: '同一次搜尋算兩種正確率',
        how: '評測腳本同時算出「第一筆」baseline（第 2 週做法）與引擎最終選擇的正確率。50 首評測集第一次跑：引擎 72% 反而低於 baseline 82%；修正評分、解析與標註後，引擎 88%、baseline 78%。',
      },
      {
        title: '門檻表決定門檻（0.75）',
        how: '列出「最高分 ≥ 門檻就自動採用」時的涵蓋率與準確率，從中選出 `THRESHOLDS`，門檻有數據根據。',
      },
      {
        title: '錄製一次，離線重跑',
        how: '`EXTERNAL_API_MODE=record` 存下所有外部回應；調整權重或門檻後用 `replay` 重跑，不花配額也不花錢。',
      },
      {
        title: '真實案例變成測試',
        how: 'Love me again 的標題、頻道、長度原封不動寫成單元測試，之後改評分時不會悄悄壞掉。',
      },
    ],
    files: [
      'apps/worker/src/matching/score.ts',
      'apps/worker/src/matching/score.spec.ts',
      'apps/worker/src/llm/arbiter.ts',
      'apps/worker/scripts/eval.ts',
    ],
  },
};
