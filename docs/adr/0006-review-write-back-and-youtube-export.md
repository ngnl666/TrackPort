# ADR-0006：人工確認以「投票」寫回對應表；YouTube 匯出可在任何一步安全重試

- 狀態：已採用
- 日期：2026-12-09

## 情境

- 第 3 週發現：規則或 Claude 選錯的影片寫進對應表後，同一首歌之後每次都直接命中這個錯的答案（Love Me Again 的粉絲字幕版）。所以人工確認要能改**任何一首**，不只「待確認」的歌，而且結果要寫回對應表。
- 對應表是全站共用的。如果任何一個帳號的選擇都直接改寫共用答案，一個帳號就能把熱門歌指到錯的影片，影響所有人。
- 匯出要寫入使用者的 YouTube 帳號：建立清單 50 單位、每加一首 50 單位，而且是不能回滾的外部寫入。網路中斷、YouTube 回 5xx、程式重啟都可能發生在任何一步。
- OAuth 應用程式在 Testing 狀態時，只有測試名單上的帳號能授權 YouTube scope，refresh token 7 天後失效。

## 決定

### 人工確認與寫回

- `PATCH /jobs/:id/tracks/:trackId` 接受三種操作：選一個已存的候選、貼任意 YouTube 網址（不在候選裡就呼叫 `videos.list`，1 單位，先扣配額預算），或略過。任務是 `reviewing` 或 `done` 時都能改。
- 每次選擇寫進 `mapping_votes`（每人每首歌一票，改選就覆蓋）。比對時先查**任務擁有者自己**的選擇，再查共用的 `platform_mappings`：改過的歌，這個人下一次馬上就對。
- 同一支影片有 2 位使用者選（或管理者選的），才以 `source = user` 寫進 `platform_mappings`；這個來源之後不會被規則或 Claude 覆蓋。
- 沒有待確認的歌之後，任務從 `reviewing` 變成 `done`（條件式更新，並發請求不會互相蓋掉）。
- 前端用 `useOptimistic` 先更新畫面，API 失敗就自動退回；確認頁可以只用鍵盤操作。

### YouTube 授權

- 登入只要 `openid email profile`。第一次匯出時才導向 `GET /auth/google/youtube`，以 incremental authorization 多要 `youtube` scope（`include_granted_scopes`、`access_type=offline`、`prompt=consent`，確保有 refresh token）。
- 回來時沿用同一個 callback，由簽章 cookie 裡的 `purpose` 分辨是登入還是授權。要求：瀏覽器仍是同一個 session、Google `sub` 和登入的帳號相同、使用者真的勾了 YouTube 權限。`returnTo` 只接受站內路徑，避免 open redirect。
- Token 以 AES-256-GCM 加密存進 `oauth_accounts`，格式 `v1.<iv>.<密文+tag>`，金鑰 `TOKEN_ENCRYPTION_KEY` 只放在環境變數（正式環境在 SSM）。「使用者 ID、平台、token 種類」作為 AAD：密文被搬到別人那一列，或 access 和 refresh 對調，都會解密失敗。
- Worker 在 access token 到期前一分鐘用 refresh token 換新；收到 `invalid_grant` 就清掉 token，請使用者重新連結。
- 金鑰換了或遺失時，舊的 refresh token 解不開，處理方式和 `invalid_grant` 相同：清掉 token，畫面改成「連結 YouTube 帳號」，而不是每次匯出都以一般錯誤失敗。access token 解不開時只當成快取失效，改用 refresh token 換一張新的。

### 匯出

- `POST /jobs/:id/export` 用條件式更新把 `done` 改成 `exporting`，兩個同時送出的請求只有一個會成功；工作進入獨立的 `export` 佇列，回 202 與事件游標。
- 每次嘗試（包括 BullMQ 重試、再按一次匯出）都：
  1. 已有 `target_playlist_id` 就沿用；清單被使用者刪了就重建。
  2. 還沒有時，先用描述裡的 `TrackPort job <id>` 找「上一次嘗試建了、但回應遺失」的清單，找不到才建立，建立後**立刻**存 ID。
  3. 列出清單裡已有的影片，只加缺少的。同一支影片在歌單裡出現兩次只加一次。（第 8 週起再匯出改成同步：也會移除取消勾選的歌、照順序重排，見 ADR-0012。）
- 因此任何一步中斷都可以整個重跑：不會多建清單，也不會重複加歌。加歌的 5xx 不在 adapter 裡就地重試（YouTube 可能其實加成功了），而是交給 BullMQ 重跑整個流程，靠第 3 步去重。
- 配額不足時和比對一樣排到太平洋時間午夜後繼續。匯出失敗時任務回到 `done`（歌曲結果都還在），記下 `export_error`；授權失效時 UI 顯示「重新連結」。

## 後果

- 一個帳號無法污染共用對應表；代價是一般使用者的修正要等第二個人同意才惠及所有人。管理者可以直接修正。
- 再次匯出只會「補上」缺少的歌，不會刪掉清單裡已經不在任務中的影片（使用者可能自己加過歌，刪除有風險）。
- 每次匯出多花 2 到 3 單位做列表查詢，換來可以安全重試。
- 匯出寫入不走 record/replay 的 fetch：重播一次建立清單的請求只會假裝成功。測試改用注入的假 YouTube 帳號，模擬「建立後回應遺失」「加歌後回 503」「授權被撤銷」三種情況。
- Playwright 端到端測試（貼上 → 確認 → 建立清單）移到第 6 週；目前由 API e2e 測試以假 YouTube 帳號覆蓋同一條路徑。
