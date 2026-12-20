# ADR-0010：後端自己出 Prometheus 指標，EC2 只跑 Grafana Alloy 推到 Grafana Cloud

- 狀態：已採用（本機以 Prometheus + Grafana 驗證；正式環境等 AWS 恢復後接上 Grafana Cloud）
- 日期：2026-12-10

## 情境

- 成功標準 2、3 要能持續看到，不是只在評測時量一次：第二次轉換有沒有命中快取、外部 API 失敗後有沒有重試、任務有沒有卡住。
- 每天的硬限制（YouTube 搜尋約 100 次、全站 Claude 預算）用完時，任務會排到隔天，從畫面上看不出原因。
- EC2 t3.small 只有 2 GiB，記憶體預算已經分完（規格：Alloy 約 100 MB）。自己架 Prometheus 與 Grafana 要多兩個容器、還要保存資料。

## 決定

### 指標

後端用 prom-client 出 `GET /metrics`，每個 `Metrics` 物件有自己的 registry（測試在同一個 process 裡開好幾個 app，計數不會互相影響）。

| 指標                                                                      | 回答的問題                                                                |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `trackport_cache_lookups_total{layer,result}`                             | 對應表、搜尋快取、semantic cache、截圖精確快取各自的命中率（成功標準 2）  |
| `trackport_external_calls_total{service,outcome}`、`_call_seconds`        | YouTube、Claude、MusicBrainz、Spotify、Google 的呼叫數、429、5xx、延遲    |
| `trackport_jobs_finished_total{status}`、`trackport_job_duration_seconds` | 完成、待確認、失敗的任務數與耗時（成功標準 3：失敗只會是重試用完）        |
| `trackport_exports_finished_total{platform,outcome}`                      | YouTube、Spotify 匯出成敗                                                 |
| `trackport_youtube_quota_used/limit{kind}`                                | 今天的搜尋次數與單位（太平洋時間）                                        |
| `trackport_claude_spend_today_usd`、`trackport_claude_budget_usd`         | 今天的 Claude 花費與全站預算（台北時間）                                  |
| `trackport_queue_jobs{queue,state}`                                       | 佇列裡等待、執行、延後（等配額或 Retry-After）、失敗的工作                |
| `trackport_http_request_seconds{method,route,status}`                     | API 延遲；`route` 是路由樣板（`/jobs/:id`），找不到的路徑一律 `unmatched` |
| Node 預設指標（`trackport_` 開頭）                                        | RSS、V8 heap、event loop 延遲                                             |

- 外部呼叫在 fetch 這一層計數（`instrumentFetch`）：唯讀 API 共用的 record/replay fetch，和匯出、token 換發用的 fetch 都包起來，任何一個新 adapter 只要用注入的 fetch 就自動有指標。
- 配額、花費與佇列是抓取時才去 Redis 讀，不是事件發生時累加，所以重啟不會歸零。先讀完再序列化；讀取失敗只記 `trackport_metrics_reading_errors_total`、保留上次的值，其他指標照常輸出。
- 已知的標籤組合（快取層 × 命中、任務狀態、平台 × 結果）啟動時先設成 0，否則重啟後的第一批事件在 `increase()` 裡算不到。
- SSE 連線一開就是幾分鐘，不計入 API 延遲；`/health`、`/metrics` 是被輪詢的，也不計。

### 收集與顯示

- 正式環境：Compose 多一個 `alloy` 容器（`grafana/alloy`，記憶體上限 100 MB），每 30 秒從 Docker 內網抓 `backend:4000/metrics`，用 remote_write 推到 Grafana Cloud 的 Prometheus（免費方案）。設定在 `infra/config.alloy`，帳號資訊放 SSM：`GRAFANA_CLOUD_PROMETHEUS_URL`、`GRAFANA_CLOUD_PROMETHEUS_USER`、`GRAFANA_CLOUD_API_KEY`。部署腳本只在 `GRAFANA_CLOUD_PROMETHEUS_URL` 有值時才啟動 Alloy（`alloy` profile），所以還沒接 Grafana Cloud 時部署不會被一個設定不完整的容器卡住。
- `/metrics` 不對外：Caddy 對 `/metrics` 直接回 404，只有 Docker 內網拿得到。
- 儀表板是 repo 裡的 JSON（`infra/grafana/dashboards/trackport.json`），資料來源用變數，同一份可以匯入 Grafana Cloud，也可以在本機用。
- 本機：`docker compose -f infra/compose.yml --profile observability up -d prometheus grafana`，Prometheus 抓 host 上的 `:4000`（`pnpm dev`）與 `:4100`（瀏覽器測試的 API），Grafana 在 `http://localhost:3300`，免登入、首頁就是儀表板。

## 理由

- Alloy 是單一個小 binary，EC2 不需要存任何時序資料，也不必開 Grafana 的連接埠；Grafana Cloud 免費方案的 10k series 對這個規模綽綽有餘（標籤都是固定的小集合，路由用樣板，不會因為任務 ID 爆量）。
- 指標用 Prometheus 格式而不是 OpenTelemetry SDK：只需要計數、直方圖和幾個抓取時讀的數字，prom-client 零設定、沒有額外的 collector；Alloy 之後也可以收 OTLP，要加 tracing 時不必換掉這一層。
- 儀表板放在 repo，和程式一起 review，本機與雲端用同一份。

## 代價

- 正式環境多一個容器、約 100 MB 記憶體；系統緩衝從約 550 MB 降到約 450 MB（`compose.prod.yml` 的預算註解已更新）。
- 推送失敗（Grafana Cloud 或網路中斷）時，Alloy 只保留短暫的 WAL，太久的中斷會有一段空白；這是看趨勢用的，不是帳務紀錄，Claude 花費的準確數字仍以 `llm_calls` 表為準。
- `increase()` 會外插，短時間內的計數可能出現 8.9 這種非整數；儀表板的計數一律取整。
