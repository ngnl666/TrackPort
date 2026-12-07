# ADR-0004：任務進度用 Redis Stream 傳遞，SSE 以 Stream entry id 當 event id

- 狀態：已採用
- 日期：2026-12-07

## 情境

- Worker 處理任務，API 負責把進度用 SSE 推給瀏覽器；兩者之後可能拆成不同容器，所以不能靠同一個進程的記憶體傳事件。
- 瀏覽器的 `EventSource` 斷線會自動重連，並在 `Last-Event-ID` 標頭帶上最後收到的 event id。
- 使用者可能在任務跑到一半才打開進度頁，或是手機鎖屏後回來。
- 原本的架構圖用 Redis Pub/Sub：它不保存訊息，斷線期間的事件會遺失，只能另外從資料庫重組狀態再補送。

## 決定

1. Worker 每推進一步就 `XADD job:{id}:events`，內容是 `@trackport/contracts` 的 `JobEvent`（status、tracks、track 三種）；`MAXLEN ~ 1000`，任務結束後 24 小時過期。
2. `GET /jobs/:id/events` 用獨立連線 `XREAD BLOCK`，SSE 的 `id` 直接用 Stream 的 entry id。沒有 `Last-Event-ID` 時從頭讀，有的話從那一則之後讀。
3. 讀到 `status` 為 `done` 或 `failed` 就結束串流。事件已過期的舊任務，API 從 Postgres 組出最終狀態送出。
4. 任務狀態仍以 Postgres 為準；Stream 只負責傳遞，弄丟也能重建。

## 理由

- 斷線重連只要照 `Last-Event-ID` 接著讀，一則不漏，不需要額外的補送邏輯。
- 晚打開的頁面從頭重播事件即可得到完整狀態；前端只需要一個套用事件的 reducer。
- 和 BullMQ 共用同一個 Redis，不多一個服務。

## 代價

- 每個 SSE 連線佔一條 Redis 連線（`XREAD BLOCK` 會卡住連線）。MVP 同時在線的人少，可以接受；人多時改成一條連線讀多個 Stream，再在程式裡分派。
- 事件存在 Redis，佔記憶體。每個任務最多約 1,000 則、結束後 24 小時刪除；配合 `maxmemory 100mb` 與 `noeviction`，要留意總量。
- 原本排在第 6 週的「SSE 改用 Redis Stream」提前在第 2 週完成。
