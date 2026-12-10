# 開發困難點與解決方式

開發 TrackPort 時實際遇到的問題，依 STAR（情境 Situation、任務 Task、行動 Action、結果 Result）整理。每一項都附上當時的數字與對應的程式碼或文件，方便面試時展開說明。

| #   | 困難點                                           | 類別       | 關鍵字                                          |
| --- | ------------------------------------------------ | ---------- | ----------------------------------------------- |
| 1   | 粉絲中字版贏過官方 MV                            | 比對品質   | 藝名與本名、非官方上傳扣分、錯誤結果已寫入快取  |
| 2   | YouTube API 對特定日文歌名回 0 筆                | 比對品質   | 控制變因實驗、備用查詢、空結果快取              |
| 3   | 不需要重試的錯誤被重試了 3 次                    | 可靠性     | 錯誤分類、立即失敗、只退款一次                  |
| 4   | 測試任務被開發伺服器搶走，花到真實配額           | 可靠性     | 共用佇列、命名空間隔離、測試資料清理            |
| 5   | 重複送出與額度扣除的競態                         | 並行       | 冪等鍵、唯一約束、原子 upsert                   |
| 6   | SSE 斷線後進度遺失                               | 即時通訊   | Redis Stream、Last-Event-ID                     |
| 7   | YouTube 每天只能搜尋約 100 次                    | 成本與配額 | 對應表、配額預算器、延後任務                    |
| 8   | 外部服務不穩定或限速                             | 可靠性     | 跨進程限速、降級、song.link API 下架            |
| 9   | 同一個套件被安裝兩份，型別互不相容               | 工具鏈     | pnpm peer dependency、單一來源 re-export        |
| 10  | 部署環境突然無法使用                             | 部署       | 本機完整運行、錄製重播                          |
| 11  | CI 與部署腳本的小地雷                            | 部署       | 平行建置衝突、runner 環境假設                   |
| 12  | 評測顯示新引擎比舊做法還差                       | 評測方法   | 標註品質、錨定效應、用數據調門檻                |
| 13  | 一個帳號的人工確認會改掉所有人的答案             | 資料完整性 | 共用快取污染、投票門檻、個人優先                |
| 14  | 匯出中斷後重試，可能重複建清單或加歌             | 可靠性     | 冪等、找回遺失的回應、先列再加、AES-GCM AAD     |
| 15  | Semantic cache 會把七里香當成稻香                | 快取正確性 | 門檻曲線、難分辨負例、TAG 過濾、命中後再驗證    |
| 16  | Spotify 不接受 localhost，callback 拿不到 cookie | 安全       | PKCE、狀態放 Redis、同一個 session 才能領 token |
| 17  | 瀏覽器測試找到 API 測試看不到的問題              | 測試       | Playwright、假的外部服務、測試資料隔離          |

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

## 12. 評測顯示新引擎比舊做法還差

**情境**：第 3 週做完規則評分、Claude 仲裁和對應表之後，第一次用 50 首人工標註的評測集量化。結果比對引擎只有 **72%**，反而低於第 2 週「直接取 YouTube 第一筆」的 **82%**。這次的驗收條件正是「正確率要高於 baseline」。

**任務**：找出是引擎真的變差，還是量測方式有問題，並讓結論站得住腳。

**行動**：

- 逐首拆解 14 首「錯」的歌，把搜尋結果裡的頻道名稱也撈出來比對，結果分成兩類：
  - **標註問題（7 首）**：有 3 首標註的影片其實是個人重新上傳（`音樂無疆界`、`convar HUN`…），系統選的才是官方 `Topic`／`VEVO`；1 首標成了另一首歌；3 首只標了 MV，系統選了同樣官方的音源。
  - **引擎問題**：粉絲直拍、Performance Video、Dance Practice、KTV、THE FIRST TAKE、頒獎典禮片段都沒被扣分；繁體與簡體對不上（薛之谦 vs 薛之謙，官方 MV 只拿 0.5 分）；分數在 1.0 封頂，好幾支並列第一，只好全丟給 Claude；同一個名字寫成兩種語言（JJ Lin 林俊傑）會被當成一整串歌手名。
- 發現 baseline 被高估：好幾筆錯誤標註剛好是搜尋第一筆（重新上傳的影片排在最前面），「取第一筆」因此被算對。標註時看第一筆、沒看頻道，就是錨定效應。
- 修正引擎：補齊非原版字詞（英文改成整字比對，Alive 不會被當成 live）、60 秒以下與多 hashtag 視為片段、分數改成除以理論最高分不再封頂、官方 MV 略高於官方音源；解析時補繁簡兩種寫法、修正明顯錯字、沒寫歌手的名曲補上原唱。
- 新增 `fill` 模式：只對沒錄過的請求連網，整個調整過程只多花 6 次 YouTube 搜尋與不到 0.01 美元。
- 依「官方 MV 優先、官方音源也算對、個人重新上傳不算」的規則修正標註，再用 replay 重算。

**結果**：

|                    | 修正前 | 修正後  |
| ------------------ | ------ | ------- |
| 解析正確率         | 86%    | 100%    |
| Baseline（第一筆） | 82%    | 78%     |
| 比對引擎           | 72%    | **88%** |
| 門檻 0.75 的準確率 | 77.6%  | 93.3%   |

剩下 6 首：4 首正確影片根本不在搜尋前 5 筆，系統正確地留給人工確認；只有 2 首真的選錯。新的失敗案例都寫成了單元測試。

**學到的事**：評測資料本身也會錯，而且錯的方向會系統性地偏袒某一方。數字不如預期時，先檢查量測工具，再檢查被量的東西。標註時要看頻道名稱（標註工具有顯示），不能只看標題和排序；評測結果檔也加上頻道，下次分析不必再回頭翻錄製檔。

相關：[`eval/README.md`](../eval/README.md)、[`score.ts`](../apps/worker/src/matching/score.ts)、[`label.ts`](../apps/worker/scripts/label.ts)

---

## 13. 一個帳號的人工確認會改掉所有人的答案

**情境**：第 3 週發現選錯的影片一旦寫進對應表，之後每次都直接命中錯的答案，所以第 4 週的人工確認要能改任何一首歌，並寫回對應表，而且使用者的選擇不能再被規則或 Claude 蓋掉。設計時發現問題：對應表是全站共用的，照這個規則，任何一個登入的帳號都能把熱門歌（例如〈晴天〉）指到錯的影片，所有人都會拿到，而且永遠不會被修正。

**任務**：讓修正馬上對修正的人有效，又不讓單一帳號污染共用資料。

**行動**：

- 新增 `mapping_votes`：每人每首歌一票，改選就覆蓋。比對時先查任務擁有者自己的選擇，再查共用的 `platform_mappings`，所以改過的歌對自己馬上生效。
- 同一支影片累積 2 位使用者（或管理者選的）才以 `source = user` 寫入共用表。
- e2e 測試：A 改了之後，A 的下一個任務直接命中、不花搜尋；B 的任務仍然是原本的結果；B 也選同一支之後，共用表才改變。

**結果**：修正立刻對修正的人生效，共用答案則需要第二個人同意，或由管理者修正。

**學到的事**：快取或共用資料只要能被使用者寫入，就要先問「誰能影響誰」。個人層和共用層分開，再用門檻決定什麼時候往上升級。

相關：[ADR-0006](adr/0006-review-write-back-and-youtube-export.md)、[`track-review.service.ts`](../apps/worker/src/review/track-review.service.ts)

---

## 14. 匯出中斷後重試，可能重複建清單或加歌

**情境**：匯出是寫進使用者自己的 YouTube 帳號，不能回滾。中斷可能發生在任何一步：YouTube 建好清單但回應在網路上遺失、加歌成功但回了 503、程式重啟。BullMQ 一重試，就可能多一個清單或同一首歌加兩次。使用者也可能連按兩次匯出。

**任務**：讓匯出可以在任何一步安全重跑，而且結果只有一份。

**行動**：

- 連按：用條件式更新把 `done` 改成 `exporting`，同時送出的兩個請求只有一個成功，另一個回 409。
- 建清單：建好立刻存 ID。為了「YouTube 建好了但回應遺失」的情況，在清單描述寫入 `TrackPort job <id>`，重試時先用這個標記找回清單，找不到才建立。
- 加歌：每次嘗試都先列出清單已有的影片，只加缺少的。加歌的 5xx 不在 adapter 裡就地重試，因為 YouTube 可能其實已經加了；改成讓 BullMQ 重跑整個流程，靠「先列再加」去重。
- Token：AES-256-GCM 加密，並把「使用者 ID、平台、token 種類」放進 AAD，密文被搬到別人那一列也解不開。refresh token 失效時，任務回到 `done`，畫面顯示「重新連結」，不會一直重試。
- 用假的 YouTube 帳號寫 e2e：同一次匯出同時注入「建立後回應遺失」和「加歌後回 503」，驗證最後只有一個清單、每支影片剛好一次。

**結果**：三種中斷情境的測試都通過；再按一次匯出只會補上缺少的歌（例如人工確認後換掉的那一首）。

**學到的事**：外部寫入無法放進資料庫交易，只能讓每一步可以重做：結果一出來就存下來、能從對方系統查回自己做過什麼、每次動手前先看現況。重試發生在 adapter 層還是整個流程層，決定了能不能去重。

相關：[ADR-0006](adr/0006-review-write-back-and-youtube-export.md)、[`export.processor.ts`](../apps/worker/src/export/export.processor.ts)、[`review-export.e2e-spec.ts`](../apps/api/test/review-export.e2e-spec.ts)

---

## 15. Semantic cache 會把七里香當成稻香

**情境**：規格要在 Claude 仲裁前放 semantic cache：把「歌手 歌名」轉成向量，距離 ≤ 0.08 就直接用舊答案。上線前要用測試集畫「門檻 vs. 命中率／誤命中率」曲線。

**任務**：決定門檻，確認快取不會把 A 歌的答案給 B 歌。

**行動**：

- 測試集不只用「同一首歌的不同寫法」（124 個，從評測集的標註來：周杰伦、Jay Chou、Light Years Away），還加了 48 首**難分辨的負例**：同歌手的其他歌、同名不同歌手（Adele 和 Lionel Richie 的 Hello）。只測正例的話，曲線會好看但沒有意義。
- 第一次跑就發現問題：「周杰倫 七里香」和「周杰倫 稻香」的距離 0.048，比「鄧紫棋 Light Years Away」和「鄧紫棋 光年之外」（0.046）還近。規格的 0.08 會讓 24% 的命中拿到別首歌的答案；只看向量，零誤命中的門檻只到 0.04，命中率 22.6%。
- 換模型（e5-base、MiniLM）、換文字格式都一樣：embedding 只看出「都是周杰倫的歌」。
- 改成「語意找候選、精確做決定」：TAG 精確過濾 prompt 版本、版本、候選影片 ID；向量命中後再用規則確認快取的影片標題包含這次的歌名，而且快取當時的歌名也出現在這次的歌名或別名裡（擋「bad guy (with Justin Bieber)」用在「bad guy」）。
- 剩下的兩個「誤命中」查下去，是測試資料本身的問題：評測集把「All Too Well」標成 10 分鐘版的合法寫法，負例檔又把它當成另一首歌。這種同一個字串屬於兩首歌的請求，任何快取都不可能對，所以從曲線裡排除並註明。

**結果**：加上精確檢查後，0.11 以內誤命中都是 0；採用 0.08，命中率 34%（沒有別名）到 60%（有別名）。實測第二位使用者用別的寫法貼同一批歌，仲裁 token 少 22%、0 次誤命中。但對應表和 MusicBrainz 已經接住大部分「寫法不同」的情況，所以 semantic cache 每張歌單只省約 $0.0001。

**學到的事**：向量相似度回答的是「這兩段文字像不像」，不是「這兩個請求要的是不是同一個東西」。快取的正確性要靠負例量出來；能精確比的欄位（ID、版本）就不要交給語意比。也要誠實面對「這一層省得不多」的結果。

相關：[ADR-0008](adr/0008-semantic-cache-and-screenshots.md)、[`semantic-cache.service.ts`](../apps/worker/src/matching/semantic-cache.service.ts)、[`scache-curve.ts`](../apps/worker/scripts/scache-curve.ts)、[曲線](scache-curve.svg)

---

## 16. Spotify 不接受 localhost，callback 拿不到 cookie

**情境**：Spotify 的 redirect URI 只接受 HTTPS 或 `127.0.0.1`。本機的網站和登入 cookie 在 `localhost`，Spotify 把瀏覽器導回 `127.0.0.1:4000` 時，瀏覽器不會帶任何 TrackPort 的 cookie。第 4 週 YouTube 授權的做法（流程狀態放在簽章 cookie，callback 時確認是同一個 session）在這裡行不通。

**任務**：讓本機和正式環境都能連結 Spotify，而且不能讓 token 綁錯人。

**行動**：

- 流程狀態（PKCE verifier、發起者）改放 Redis，用隨機的 `state` 當 key，callback 不需要 cookie 也能換 token。
- 但這樣就少了「是不是同一個人」的檢查：如果 A 把自己的授權連結傳給 B，B 點了以後，B 的 Spotify 會被綁到 A 的 TrackPort 帳號，A 就能往 B 的 Spotify 寫歌單。
- 所以多一步：callback 換到的 token 先加密暫存在 Redis（一次性 nonce），再把瀏覽器轉回 API 自己的網域（有 cookie 的地方）。只有開始流程的那個 session 能領走 token，其他人只會看到「帳號不符」，token 直接作廢。
- e2e 測試照真實情況，callback 不帶 cookie，並驗證別的 session 領不到。

**結果**：本機用 `127.0.0.1`、正式環境用 HTTPS，同一套程式。授權連結被轉傳也綁不到別人身上。

**學到的事**：OAuth 的 `state` 只能防 CSRF，不能證明「完成授權的人就是發起的人」。當 callback 拿不到 session 時，要另外找一個能驗證 session 的地方把結果綁回使用者。

相關：[ADR-0009](adr/0009-spotify-export.md)、[`spotify-oauth.service.ts`](../apps/api/src/auth/spotify-oauth.service.ts)、[`spotify-export.e2e-spec.ts`](../apps/api/test/spotify-export.e2e-spec.ts)

---

## 17. 瀏覽器測試找到 API 測試看不到的問題

**情境**：前五週的驗收都靠 API 整合測試（假的 YouTube、假的 Claude）。第 6 週補上 Playwright 的「貼上 → 確認 → 建立清單」，第一次跑就失敗了。

**任務**：找出原因，並讓瀏覽器測試可以穩定地跑在本機和 CI，不花任何配額。

**行動**：

- 失敗一：從首頁建立任務後直接進任務頁，等比對完成，「待確認」的那首卻沒有展開，無法貼網址。原因是「展開哪一首」只在列表第一次渲染時決定，而那時任務還在跑、列表是空的。第 4 週我用一個已經跑完的任務手動測試，所以沒發現。改成任務完成、還沒有展開任何一首時，自動展開第一首待確認的歌。
- 失敗二：測試用的 API 雖然用假的搜尋，配額預算器還是在 Redis 裡記帳，而那個 key 和本機開發伺服器共用；跑了三次測試，當天的計數就被記到上限，開發伺服器會以為配額用完。改成測試伺服器換掉配額預算器，完全不碰真的計數；當天被污染的計數是我造成的，清掉後才繼續。
- 測試伺服器被 Playwright 直接終止時，清理程式沒有跑完，留下測試帳號。改成 SIGTERM 時先清理再關閉，而且每次啟動都先清掉之前留下的資料。
- 順便用同一個瀏覽器截圖檢查架構圖，發現 `display: grid` 蓋掉了 `hidden` 屬性，所有分頁一直疊在一起顯示。

**結果**：兩個瀏覽器測試（完整流程、45 首長清單的虛擬捲動與鍵盤操作）在本機和 CI 都能跑，不花配額、不留資料。修掉一個使用者實際會遇到的 bug，和一個架構圖本身的顯示問題。

**學到的事**：API 測試驗證的是「資料對不對」，瀏覽器測試驗證的是「使用者實際走一遍會不會卡住」。測試環境要和開發環境完全隔離，包括看起來無害的計數器。

相關：[`review-export.spec.ts`](../apps/web/e2e/review-export.spec.ts)、[`browser-server.mjs`](../apps/api/test/browser-server.mjs)、[`review-list.tsx`](../apps/web/src/app/jobs/[id]/review-list.tsx)

---

## 18. 正確率卡在 88%：改 prompt 反而更差

**情境**：第 7 週要讓 50 首評測集的比對正確率從 88% 到 ≥ 90%（成功標準 1）。剩下 6 首不對：4 首留給人工確認、2 首選錯。

**任務**：在不多花太多 YouTube 配額的前提下提高正確率，並確定提升來自引擎本身，不是改標註改出來的。

**行動**：

- 逐首看 4 首待確認的歌：官方影片根本不在搜尋前 5 筆，被現場版、直拍和歌詞重新上傳擠掉了。規則和 Claude 再聰明，候選裡沒有正確答案就選不到。
- 第一個嘗試是改 Claude 仲裁的 prompt，叫它「優先選官方 MV」。結果降到 86%：Daft Punk 那首，它選了粉絲頻道 `convar HUN` 標題寫著「(Official Video)」的重新上傳，放掉了真正的官方音源。標題是上傳者自己寫的，越強調「官方」兩個字，越容易被標題騙。整個改動退回，prompt 版本維持 `judge_v1`，semantic cache 的舊答案也不必作廢。
- 改從候選下手：規則和 Claude 都沒把握時，同樣的查詢加上 `official` 再搜一次，新候選併入後重新決定。只有原本要人工確認的歌才多花這一次搜尋。
- 評測腳本跟著修正：重搜的第一筆會讓「取第一筆」的 baseline 看起來變好（78% → 84%），所以重搜的候選加上標記、不算進 baseline。
- 用 `fill` 模式只對新的查詢連網，並加上 `EVAL_MAX_LIVE_SEARCHES` 上限，整個過程只多花 4 次搜尋。
- 標註只改了一筆，而且先和資料集的主人確認：〈bad guy〉原本標的是第三方上傳，加上 Billie Eilish 自己頻道的官方音源。〈怪美的〉維持只算 MV（系統選的是官方歌詞影片，照樣算錯）。

**結果**：

|                    | 第 3 週 | 第 7 週          |
| ------------------ | ------- | ---------------- |
| Baseline（第一筆） | 78%     | 78%              |
| 比對引擎           | 88%     | **94%**（47/50） |
| 留給人工確認       | 4 首    | 0 首             |
| YouTube 搜尋       | 50 次   | 55 次            |

拆開來看：重搜讓 4 首待確認的歌都有了答案，2 首對（宇多田光〈First Love〉、Mrs. GREEN APPLE〈ケセラセラ〉）、2 首選到另一支官方影片（〈小幸運〉電影公司頻道的 MV、〈Dynamite〉舞蹈版 MV）；〈bad guy〉的標註修正多算對 1 首。不算這筆標註修正，引擎是 92%，一樣達標。剩下 3 首錯誤都是「選到另一支官方影片」，對使用者來說仍是能聽的正確歌曲。同一批歌第二次轉換：YouTube 搜尋 0 次、Claude 0 次（成功標準 2，`eval --twice`）。

**學到的事**：LLM 只能在給它的候選裡挑，候選不對時改 prompt 是在錯的地方用力，甚至會讓它更相信可以偽造的訊號（標題）。先問「正確答案在不在輸入裡」，再決定要改檢索還是改判斷。

相關：[`matching-engine.ts`](../apps/worker/src/matching/matching-engine.ts)、[`eval.ts`](../apps/worker/scripts/eval.ts)、[ADR-0005](adr/0005-matching-cascade-and-quota.md)

---

## 其他設定類問題（簡述）

- **Google OAuth `redirect_uri_mismatch`**：程式送出的回呼網址必須和 Google Console 登記的一字不差（含 http／https、結尾斜線）。
- **Vercel 找不到 repository**：Vercel 的 GitHub App 沒有這個 repo 的存取權，到 GitHub 的 Installed Apps 授權即可。
- **`pnpm dev` 啟動失敗**：根目錄 `.env` 不存在時，Node 的 `--env-file` 會直接結束。
- **embedding 模型在 Alpine 跑不起來**：onnxruntime-node 需要 glibc，Docker image 改用 `node:24-slim`。
- **Sonnet 5.5 回 400**：它不接受強制指定 tool（`tool_choice: tool`），截圖解析改用 structured outputs。
- **ioredis 6 的 `FT.SEARCH` 回傳格式不同**：預設用 RESP3，結果是 `results` / `extra_attributes` 的鍵值對，不是 RESP2 的平面陣列；解析兩種都接受。
- **Grafana 的完成數一開始是 0**：counter 第一次 `inc()` 才出現，Prometheus 的 `increase()` 沒有起點，重啟後的第一批任務永遠算不到。啟動時把已知的標籤組合先設成 0。
- **一個指標讀取失敗讓整個 `/metrics` 回 500**：prom-client 同時序列化所有指標，`collect()` 拋錯就整頁失敗，而且錯誤計數會晚一次抓取才出現。改成先讀完 Redis 與佇列的數字（失敗只記一筆錯誤、保留上次的值），再序列化。
- **截圖上傳的大小上限有三層**：Next.js server action 預設 1 MB、Vercel 函式 4.5 MB、Nest 的 JSON 預設 100 KB。瀏覽器先縮圖到每張 1.3 MB 以內，API 只放寬 `/jobs`。
