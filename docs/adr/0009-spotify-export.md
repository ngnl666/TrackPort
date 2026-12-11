# ADR-0009：Spotify 匯出在匯出時才對歌、授權狀態放在 Redis；匯出狀態依平台分表

- 狀態：已採用（2026-12-10 用真實帳號驗證，見 ADR-0002）
- 日期：2026-12-10

## 情境

- Spotify 2026 年的規則（官方 2026-02-06、2026-07-23、2026-12-08 公告）：Development Mode 改名為 Personal 方案，app 擁有者要有 Premium，最多再開放給 5 個帳號（Developer Dashboard 的 User Management）。2026 年 2 月起建清單改用 `POST /me/playlists`、加歌改用 `/playlists/{id}/items`，搜尋每次最多 10 筆；`external_ids`（ISRC）在 3 月恢復。同一個開發者帳號的所有 app 共用一份額度，額度用完回 429 `QUOTA_EXCEEDED`，官方要求停止而不是重試。
- Spotify 的 redirect URI 只接受 HTTPS 或 `127.0.0.1`，不接受 `localhost`。本機開發時網站和 cookie 都在 `localhost`，callback 打到 `127.0.0.1` 時瀏覽器不會帶 TrackPort 的 cookie，第 4 週 Google 授權「把流程狀態放在簽章 cookie、callback 時檢查同一個 session」的做法不能照搬。
- 匯出狀態原本放在 `conversion_jobs`（一個 `target_playlist_id`），只能有一個平台。

## 決定

### 連結 Spotify

- Authorization Code + PKCE，不需要 client secret（伺服器上少一個秘密）。scope：`playlist-modify-private`、`playlist-modify-public`、`playlist-read-private`。
- 三步驟：
  1. `GET /auth/spotify`（需要登入）：PKCE verifier 與發起者 ID 存進 Redis（`oauth:spotify:tx:{state}`，10 分鐘），導向 Spotify。
  2. `GET /auth/spotify/callback`（`SPOTIFY_REDIRECT_URI`，可以在 `127.0.0.1`，不需要 cookie）：用 `state` 取回並刪掉狀態，換 token、查 Spotify 使用者 ID，把 token 加密後暫存在 Redis（一次性 nonce，5 分鐘），轉到 API 自己網域的第 3 步。
  3. `GET /auth/spotify/finish`（需要登入）：只有開始第 1 步的同一個 session 能領走 token；別的 session 拿到連結只會看到 `wrong_account`，token 直接作廢。
- 第 3 步擋的是「把自己的授權連結傳給別人」：沒有這一步，對方點了連結，他的 Spotify 就會被綁到發起者的 TrackPort 帳號（反過來也一樣）。
- 白名單：管理者，加上 `SPOTIFY_ALLOWED_SUBS` 列出的 Google 帳號；每個人也必須在 Spotify Dashboard 的 User Management 裡，否則 Spotify 回 403。
- Token 存法和 YouTube 相同（AES-256-GCM、AAD 綁使用者與 token 種類）；refresh 時 Spotify 可能給新的 refresh token，有就換掉舊的；`invalid_grant` 或解不開就清掉、請使用者重新連結。

### 對到 Spotify 的歌

- 不在轉換時做，而是匯出到 Spotify 時才做：YouTube 仍是核心比對，沒有要匯出 Spotify 的任務不花任何 Spotify 呼叫。
- 每首已確定的歌依序：
  1. 共用對應表 `platform_mappings`（`platform = spotify`）。
  2. MusicBrainz 給標準曲目的 ISRC：`q=isrc:…` 精確找同一個錄音。
  3. 搜尋，以 YouTube 候選同一套規則評分：先用 `track:"…" artist:"…"` 精確欄位；規則不接受時再用「歌手 歌名」不加欄位、歌手別名、歌名別名放寬。YouTube 上選定影片的頻道名（去掉 `- Topic`）也當成歌手別名，因為它常是歌手的原文名字。Spotify 的同一個錄音常同時在專輯和單曲上，所以不套「第一名要領先第二名」的規則，第一名過門檻就採用。
  4. 有候選但規則沒把握時，交給 Claude 仲裁（和 YouTube 一樣，信心 ≥ 0.7 才採用，算進每日 Claude 預算並記在 `llm_calls`）。跨文字的歌手名（parser 寫成羅馬拼音 bungeitengoku，Spotify 是 文藝天国）、多了英文副標的歌名（客客氣氣 COURTESY）規則判斷不了，Claude 可以。
- 找到的答案寫回 `platform_mappings`（`source` 是 `rule` 或 `llm`，不覆蓋使用者或管理者的選擇），下一次匯出同一首歌直接命中。
- 還是找不到的歌記在 `playlist_exports.missing`，任務頁逐首列出，附「到 Spotify 搜尋」連結讓使用者自己補；之後再匯出會同步清單（ADR-0012）。YouTube 拒絕的影片也用同一個欄位列出。

### 匯出

- 和 YouTube 共用 `ExportProcessor` 與 `PlaylistClient` 介面：清單建立後立刻存 ID、用描述裡的 `TrackPort job <id>` 找回回應遺失的清單、每次先讀出清單現在的內容再同步（ADR-0012）。新增一個平台只寫了 adapter、token store 和對歌的 resolver，匯出流程本身沒改。
- 429：把 `Retry-After` 寫進 Redis 的 `ratelimit:spotify`，所有 Spotify 任務在發請求前都先看這個 key，一起暫停到那時（BullMQ delayed job，畫面顯示何時繼續）。`QUOTA_EXCEEDED`、403 直接失敗並說明原因，不重試。
- 匯出狀態移到新表 `playlist_exports`（主鍵 `(job_id, platform)`）：同一個任務可以同時有 YouTube 和 Spotify 清單，各自記錄清單 ID、完成時間與錯誤。migration 先把既有的 YouTube 匯出紀錄搬過去，再刪掉 `conversion_jobs` 的舊欄位。
- 同一時間只有一個匯出（任務狀態 `exporting`），另一個平台的按鈕會顯示「另一個匯出正在進行」。

## 後果

- 測試：adapter 單元測試（ISRC 查詢、分頁讀清單、401 換 token 一次、429 暫停所有任務、`QUOTA_EXCEEDED` 與 403 停止）；e2e 用假的 Spotify 帳號驗證白名單、PKCE 與 callback 沒有 cookie 的完整連結流程、別的 session 領不到 token、ISRC → 搜尋 → 找不到的匯出結果、建立回應遺失加上加歌後 503 仍然只有一個清單且每首一次、429 暫停後完成。
- 第一次用真實帳號匯出 10 首：7 首加入、3 首找不到。查下來不是 Spotify 沒有，而是對歌太嚴格（羅馬拼音的歌手名、多了英文副標的歌名），因此加上放寬搜尋、頻道名當別名與 Claude 仲裁，並把找不到的歌列給使用者看。
- 本機要用 `127.0.0.1` 當 redirect URI；正式環境用 `https://api.<domain>/auth/spotify/callback`。
- Spotify 沒有「不公開」：選「不公開」的清單在 Spotify 會是私人清單。
- 每次匯出重試都會重新對一次歌，但對到的歌已寫回對應表，重試只會重查 Spotify 上找不到的那幾首。
