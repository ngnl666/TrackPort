# 開發困難點與解決方式

開發 TrackPort 時實際遇到的問題，依 STAR（情境 Situation、任務 Task、行動 Action、結果 Result）整理。每一項都附上當時的數字與對應的程式碼或文件，方便面試時展開說明。

| #   | 困難點                                 | 類別       | 關鍵字                                         |
| --- | -------------------------------------- | ---------- | ---------------------------------------------- |
| 1   | 粉絲中字版贏過官方 MV                  | 比對品質   | 藝名與本名、非官方上傳扣分、錯誤結果已寫入快取 |
| 2   | YouTube API 對特定日文歌名回 0 筆      | 比對品質   | 控制變因實驗、備用查詢、空結果快取             |
| 3   | 不需要重試的錯誤被重試了 3 次          | 可靠性     | 錯誤分類、立即失敗、只退款一次                 |
| 4   | 測試任務被開發伺服器搶走，花到真實配額 | 可靠性     | 共用佇列、命名空間隔離、測試資料清理           |
| 5   | 重複送出與額度扣除的競態               | 並行       | 冪等鍵、唯一約束、原子 upsert                  |
| 6   | SSE 斷線後進度遺失                     | 即時通訊   | Redis Stream、Last-Event-ID                    |
| 7   | YouTube 每天只能搜尋約 100 次          | 成本與配額 | 對應表、配額預算器、延後任務                   |
| 8   | 外部服務不穩定或限速                   | 可靠性     | 跨進程限速、降級、song.link API 下架           |
| 9   | 同一個套件被安裝兩份，型別互不相容     | 工具鏈     | pnpm peer dependency、單一來源 re-export       |
| 10  | 部署環境突然無法使用                   | 部署       | 本機完整運行、錄製重播                         |
| 11  | CI 與部署腳本的小地雷                  | 部署       | 平行建置衝突、runner 環境假設                  |

---

## 1. 粉絲中字版贏過官方 MV

**情境**：使用者貼上「金泰亨 Love me again」，系統選了一支粉絲上傳、加上中文字幕的版本，而不是 HYBE LABELS 的官方 MV。一般人找歌時都會想要官方版本。

**任務**：找出評分哪裡出錯，修正後不能讓其他歌變差，也要防止同樣的問題再發生。

**行動**：

- 從資料庫取出這首歌的 5 個候選與分數，逐項拆解：中字版 0.92、官方 MV 0.67。差距全部來自「歌手」這一項——官方 MV 的標題只寫藝名「V」，比對不到本名「金泰亨」，歌手分數是 0；中字版的上傳者把 BTS、V、Taehyung、金泰亨、김태형 全塞進標題，反而拿滿分。
- 修正三處：
  1. 解析時請 Claude 一併回傳歌手的其他名字（`artist_aliases`），評分取所有名字中最高的。單一字母的藝名（V、IU）只在獨立成詞時才算，避免任何含字母 v 的標題都被當成命中。
  2. 新增「非官方上傳」扣分：中字、中文歌詞、lyrics、sub 等字眼扣 0.15。
  3. 官方訊號加分從 0.05 提高到 0.15，而且只認「Official MV／Official Audio」這類完整片語。
- 檢查對應表時發現另一筆錯誤：Vintage 選中了粉絲的歌詞版，因為樂團名「Official髭男dism」裡剛好有 Official，舊規則誤給了官方加分。
- 這兩筆錯誤結果已經寫進全站共用的對應表，不清掉的話，下次同一首歌會直接命中錯誤答案，新的評分根本不會執行。所以刪除了這兩筆對應與它們的 Redis 熱快取。

**結果**：

- 官方 MV 1.0、中字版 0.775，由規則直接選對官方 MV；沒有藝名資訊時兩者分數接近，會改交給 Claude 判斷，不會自動選錯。
- 重跑後 Vintage 由 Claude 仲裁選中官方 Official Video。
- 真實的標題、頻道、長度原封不動寫成單元測試。

**學到的事**：會被快取、會被重複使用的結果，錯了的代價會放大。修正評分之外，也要清掉已經寫入的錯誤資料。

相關：[`score.ts`](../apps/worker/src/matching/score.ts)、[`score.spec.ts`](../apps/worker/src/matching/score.spec.ts)、[`track-parser.ts`](../apps/worker/src/llm/track-parser.ts)

---

## 2. YouTube API 對特定日文歌名回 0 筆

**情境**：椎名林檎的〈丸ノ内サディスティック〉和〈歌舞伎町の女王〉都是名曲，系統卻顯示「找不到」；同一位歌手的〈長く短い祭〉正常。歌手與歌名的解析都是正確的。

**任務**：找出是我們的問題還是 YouTube 的問題，並讓這類歌曲能被找到。

**行動**：

- 先確認不是評分篩掉：資料庫裡這兩首歌連一個候選都沒有，代表 YouTube 回傳的就是空陣列。
- 用控制變因的方式做了 6 次實際搜尋（花 600 配額單位）：

  | 搜尋字串                                            | 結果                      |
  | --------------------------------------------------- | ------------------------- |
  | `Sheena Ringo 丸ノ内サディスティック`（系統送出的） | 0 筆                      |
  | 同上，關閉 safeSearch                               | 0 筆                      |
  | `椎名林檎 丸ノ内サディスティック`                   | 0 筆                      |
  | `丸ノ内サディスティック`（只有歌名）                | 0 筆                      |
  | `Sheena Ringo Marunouchi Sadistic`（羅馬拼音）      | 第一筆就是官方 Topic 音源 |
  | `椎名林檎 長く短い祭`（對照組）                     | 正常                      |

  結論：只要查詢裡有這個日文歌名，Data API 就回 0 筆，與歌手寫法和 safeSearch 無關。這是 YouTube API 端的行為，比網站更嚴格。

- 同時發現我們自己的問題：空結果也被快取 7 天，這兩首歌一週內重貼都會直接失敗。
- 修正：解析時多取歌名的羅馬拼音或英文名（`title_aliases`）；原歌名搜尋 0 筆時，用別名再搜一次（只在 0 筆時發生，最多多花 100 單位）；評分的歌名也比對別名；空結果只快取 1 天。

**結果**：以實際搜尋結果寫成的測試中，官方 `Sheena Ringo - Topic` 音源由規則直接採用。

**學到的事**：先用最少的實驗排除假設（我最初猜是 safeSearch，實驗證明不是）。外部 API 的行為可能和網站介面不同，要有備案。

相關：[`matching-engine.ts`](../apps/worker/src/matching/matching-engine.ts)、[ADR-0005](adr/0005-matching-cascade-and-quota.md)

---

## 3. 不需要重試的錯誤被重試了 3 次

**情境**：第一次實際使用時，Anthropic 帳戶還沒儲值，API 回 400「credit balance is too low」。系統照樣重試 3 次（指數退避），最後只顯示「處理時發生錯誤，已重試多次仍失敗」，看不出原因。

**任務**：讓系統分辨「等一下就會好」和「等再久也不會好」的錯誤，並給使用者有意義的訊息。

**行動**：

- 把錯誤分成四類：
  - 暫時性（429、529、5xx、連線逾時）：交給重試。
  - 需要人處理（餘額不足、金鑰錯誤、權限不足）：拋出 `JobFailure`，它繼承 BullMQ 的 `UnrecoverableError`，會跳過剩下的重試，立即失敗。
  - 輸入本身的問題（找不到任何歌、AI 拒絕）：立即失敗，不退還次數。
  - 外部配額用完：不算失敗，改成延後執行（見第 7 項）。
- 使用者看到固定的中文訊息，上游錯誤原文只寫進 log。
- 退還次數用條件式更新 `quota_refunded = false → true`，就算失敗處理被觸發兩次也只退一次。
- 事後能從 BullMQ 保存的 `failedReason` 查到真正原因，第一次就是這樣查出餘額不足。

**結果**：設定類錯誤立即回報「AI 服務目前無法使用」並退還次數；限流與伺服器錯誤照常重試。每一類都有測試。

相關：[`errors.ts`](../apps/worker/src/errors.ts)、架構圖的「失敗與重試」分頁

---

## 4. 測試任務被開發伺服器搶走，花到真實配額

**情境**：開著 `pnpm dev` 跑 e2e 測試時，原本會通過的測試失敗了。檢查後發現：測試建立的任務被開發伺服器的 worker 搶去，用真的 Claude 和 YouTube 處理掉，結果與假資料對不上，還花掉了約 9 次真實的 YouTube 搜尋。

**任務**：讓測試與開發環境互不干擾，而且測試永遠不會碰到真實 API。

**行動**：

- 原因是兩邊共用同一個 Redis 和同一個 BullMQ 佇列名稱。新增 `QUEUE_PREFIX`，測試用 `e2e`，開發用預設的 `bull`。
- 測試另外做了三層保護：Claude 與 YouTube 換成假實作；測試設定寫在程式裡，不讀 `.env` 的金鑰；BullMQ 佇列用獨立前綴。
- 第 3 週加入全站共用的對應表後，又有新的風險：測試的假影片可能寫進真實對應表。所以每次測試的歌名都帶一個隨機標記，結束時刪掉帶這個標記的標準曲目，並還原配額計數器。

**結果**：開著開發伺服器跑 e2e，22 個測試全部通過，不花任何真實配額，也不污染資料。

**學到的事**：共用的基礎設施（Redis、資料庫）是測試互相干擾最常見的來源，命名空間要從一開始就分好。

---

## 5. 重複送出與額度扣除的競態

**情境**：每位使用者每月 10 次額度。如果先查剩幾次再扣，兩個同時進來的請求都會看到「剩 9 次」而都通過；使用者連點兩次或網路逾時重送，也可能建立兩個任務、扣兩次額度。

**任務**：在不加分散式鎖的前提下，保證額度不超用、同一次送出只建立一個任務。

**行動**：

- **額度**：用一句 `INSERT … ON CONFLICT DO UPDATE SET jobs_used = jobs_used + 1 WHERE jobs_used < quota`，檢查和扣除在同一個原子操作裡完成。
- **冪等**：表單載入時產生一把 `Idempotency-Key`；`(user_id, idempotency_key)` 設唯一約束。
- 兩個帶同一把 key 的請求同時通過前置檢查時，後寫入的那個會撞上唯一約束，整個 transaction（連同扣額度）一起 rollback，再回傳先成立的那個任務。
- 先 commit 再丟進佇列，worker 不會撿到被 rollback 掉的任務。

**結果**：重送回傳同一個任務（`Idempotent-Replayed: true`），額度只扣一次；e2e 測試驗證。

相關：[`quota.service.ts`](../apps/api/src/jobs/quota.service.ts)、[`jobs.service.ts`](../apps/api/src/jobs/jobs.service.ts)

---

## 6. SSE 斷線後進度遺失

**情境**：原本的設計用 Redis Pub/Sub 把 worker 的進度傳給 API，再以 SSE 推給瀏覽器。但 Pub/Sub 不保存訊息：手機鎖屏、網路切換造成的斷線期間，事件就遺失了；晚一點才打開頁面的人也看不到前面的進度。

**任務**：讓斷線重連後進度完整，而且不需要額外寫一套補送邏輯。

**行動**：

- 改用 Redis Stream：worker `XADD` 到 `job:{id}:events`，API 用 `XREAD BLOCK` 讀取。
- SSE 的 event id 直接用 Stream 的 entry id。瀏覽器重連時本來就會帶 `Last-Event-ID`，API 從那一則之後接著讀。
- 前端只寫一個套用事件的 reducer：從頭重播就能重建整個任務狀態。
- 任務結束後事件保留 24 小時；過期的舊任務改從 Postgres 組出最終狀態。

**結果**：原本排在第 6 週的「SSE 斷線補送」在第 2 週就完成；e2e 測試驗證「從第 4 則之後接續」只收到後面的事件。

相關：[ADR-0004](adr/0004-job-progress-redis-stream.md)

---

## 7. YouTube 每天只能搜尋約 100 次

**情境**：YouTube Data API 的 `search.list` 每天約 100 次，一張 50 首的歌單就用掉一半。這是整個系統最緊的資源。

**任務**：讓系統越用越省配額，而且配額用完時任務不失敗。

**行動**：

- **便宜的先做**：每首歌依序查對應表（免費）→ MusicBrainz 取得標準曲目再查一次對應表（免費）→ 才搜尋 YouTube（100 單位）。確定的結果寫回全站共用的對應表。
- **配額預算器**：每次呼叫前，用一段 Redis Lua script 同時檢查與扣除，兩個 worker 不可能同時搶到最後一次。依太平洋時間換日，與 YouTube 重置時間一致。
- **延後而不是失敗**：預算用完或 YouTube 回 `quotaExceeded` 時，用 BullMQ 的 `moveToDelayed` 把任務排到配額重置後，已比對的歌保留，不算一次重試。頁面會顯示什麼時候繼續。
- 搜尋結果再依查詢字串快取 7 天，待確認的歌第二次也不必重搜。

**結果**：同一張歌單第二次執行，`search.list` 用量為 0（第 3 週驗收條件，e2e 測試驗證）。實際使用時，7 首歌裡有 4 首直接由對應表回答。

相關：[`quota-budget.ts`](../apps/worker/src/matching/quota-budget.ts)、[ADR-0005](adr/0005-matching-cascade-and-quota.md)

---

## 8. 外部服務不穩定或限速

**情境**：

- MusicBrainz 限制每秒 1 次，開發時還直接回過 503。
- song.link 的公開 API 改成需要金鑰，實測回 401 `PUBLIC_API_ACCESS_DEPRECATED`。

**任務**：外部服務出狀況時，系統仍要能完成任務。

**行動**：

- MusicBrainz 的限速不能靠 BullMQ 的佇列限速，因為同一個任務會連續查好幾首歌。改用 Redis `SET NX PX` 做跨進程的限速器，之後拆成多個 worker 也不會超速。
- 區分「必要」與「加分」的服務：MusicBrainz 和 Claude 仲裁只會讓結果更好，所以失敗時降級（跳過 MusicBrainz、改成待確認），不讓任務失敗。
- song.link 改用不需要 API 的短網址 `https://song.link/y/<YouTube 影片 ID>`，順便免除了它每分鐘 10 次的限制。

**結果**：任何一個加分服務掛掉，任務照樣完成，只是準確度略低。

相關：[`rate-limiter.ts`](../apps/worker/src/matching/rate-limiter.ts)、[`musicbrainz.adapter.ts`](../apps/worker/src/adapters/musicbrainz.adapter.ts)

---

## 9. 同一個套件被安裝兩份，型別互不相容

**情境**：加入 BullMQ 和 Anthropic SDK 後，TypeScript 開始報「`SQL<unknown>` 不能指派給 `SQL<unknown>`」這種看似矛盾的錯誤。之後 `drizzle-kit generate` 又突然失敗，只說「請安裝最新版 drizzle-orm」。

**任務**：找出根本原因，而不是用型別轉換把錯誤蓋掉。

**行動**：

- 錯誤訊息裡的兩個路徑不同：`drizzle-orm@0.45.4_@opentelemetry+api…` 和 `drizzle-orm@0.45.4_postgres…`。新套件帶進了 `@opentelemetry/api`，而 drizzle-orm 把它列為選用的 peer dependency，pnpm 因此為不同的 peer 組合各安裝一份 drizzle-orm。兩份的 class 雖然長得一樣，TypeScript 卻視為不同型別。
- 讓 `@trackport/db` 成為唯一來源：它 re-export `eq`、`and`、`sql` 等查詢函式，api 和 worker 都不再直接依賴 drizzle-orm。
- drizzle-kit 失敗的原因是 pnpm 的共用連結還指向那份已經移除的副本，重新安裝修正連結即可。

**結果**：整個 monorepo 只剩一份 drizzle-orm，型別檢查恢復正常。

**學到的事**：monorepo 裡同一個函式庫出現兩份，症狀往往很奇怪；讀完整的錯誤路徑比猜測有效。

---

## 10. 部署環境突然無法使用

**情境**：開發到第 2 週時，AWS 帳號被鎖，無法部署到正式環境；但每週的驗收條件都寫著「在正式環境」驗證。

**任務**：不讓進度停下來，而且之後恢復時不用大改。

**行動**：

- 評估後確認，除了「放程式的機器」和「保管秘密」，沒有任何功能依賴 AWS：外部服務都不會主動連回我們的伺服器，OAuth 也是透過瀏覽器導回，所以 `localhost` 收得到。
- 秘密改用本機 `.env`；架構本身是 Docker Compose，搬到任何主機只需改 `deploy-remote.sh` 讀秘密的那幾行。
- 第 3 週加入錄製與重播：`EXTERNAL_API_MODE=record` 存下 Claude、YouTube、MusicBrainz 的真實回應（不含金鑰），`replay` 完全離線重跑，開發與評測都不花配額。

**結果**：第 2、3 週的所有功能都在本機完整驗證；部署相關的驗收（HTTPS、跨子網域 cookie）待環境恢復後補做。

---

## 11. CI 與部署腳本的小地雷

**情境與處理**：

- **平行建置衝突**：Turborepo 同時跑 Next.js 的 build 和 typecheck，兩者都寫入 `apps/web/.next`，偶爾互相覆蓋。CI 改成依序執行這兩步。
- **runner 環境假設**：第一次自動部署失敗，錯誤是 `known_hosts: No such file`——GitHub Actions 的 runner 預設沒有 `~/.ssh` 目錄。部署前先建立目錄（權限 700），並在缺少 secret 時直接列出缺了哪一個，而不是在後面的步驟失敗。
- **Node 20 淘汰警告**：把 GitHub Actions 升級到以 Node 24 執行的版本。

**學到的事**：CI 失敗時先看第一個錯誤，並把「設定缺漏」變成明確的錯誤訊息，下一個人就不用再查一次。

---

## 其他設定類問題（簡述）

- **Google OAuth `redirect_uri_mismatch`**：程式送出的回呼網址必須和 Google Console 登記的一字不差（含 http／https、結尾斜線）。
- **Vercel 找不到 repository**：Vercel 的 GitHub App 沒有這個 repo 的存取權，到 GitHub 的 Installed Apps 授權即可。
- **`pnpm dev` 啟動失敗**：根目錄 `.env` 不存在時，Node 的 `--env-file` 會直接結束。
