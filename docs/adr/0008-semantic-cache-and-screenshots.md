# ADR-0008：Semantic cache 只放在比對仲裁前，並用精確檢查擋誤命中；截圖用精確快取

- 狀態：已採用
- 日期：2026-12-10

## 情境

- 規格要求在每次 Claude 呼叫前放一層 semantic cache：本機 embedding、Redis 8 向量索引、cosine 距離 ≤ 0.08 起始，再用測試集畫「門檻 vs. 命中率／誤命中率」曲線決定。
- 第 4 週後調整：文字解析是一張歌單只呼叫一次 Claude，快取省不了什麼，所以 semantic cache 只用在**比對仲裁**（規則不確定、要請 Claude 從候選影片挑一支時）。
- 截圖輸入（Sonnet）延到這週。規格明定截圖不用語意快取，改用圖片內容雜湊做精確快取。
- 後端容器只有 900 MB，embedding 模型要放在裡面。

## 實測：只看向量不夠

`pnpm --filter @trackport/worker scache:curve` 用評測集的 50 首歌與它們標註的各種寫法（124 個不同寫法的請求），加上 48 首難分辨的負例（同歌手的其他歌、同名不同歌手），量每個門檻下「正確命中」與「拿到別首歌的答案」的比例：

| 模型、文字格式                           | 只看向量，零誤命中的最高門檻（命中率） | 0.08 時的命中率／誤命中率 | 加上精確檢查，零誤命中的最高門檻（命中率） |
| ---------------------------------------- | -------------------------------------- | ------------------------- | ------------------------------------------ |
| **multilingual-e5-small，「歌手 歌名」** | 0.04（22.6%）                          | 59.7%／23.7%              | **0.11（83.1%）**                          |
| multilingual-e5-base                     | 0.045（16.9%）                         | 37.9%／17.5%              | 0.13（83.9%）                              |
| paraphrase-multilingual-MiniLM-L12-v2    | 0.045（16.1%）                         | 21.0%／3.7%               | 0.2（35.5%）                               |
| multilingual-e5-small，「歌名 - 歌手」   | 0.03（16.9%）                          | 71.0%／35.3%              | 0.09（79.0%）                              |

- 三個模型都一樣：「周杰倫 七里香」和「周杰倫 稻香」的距離（0.048）比很多正確的寫法還近（「鄧紫棋 Light Years Away」→「鄧紫棋 光年之外」0.046）。只看向量，規格的 0.08 會讓四分之一的命中拿到別首歌的答案。
- 門檻 0.03 以下的命中幾乎都是簡體／繁體（张惠妹 → 張惠妹）；真正跨語言的命中（Accusefive → 告五人、Mayday → 五月天）在 0.03 到 0.06 之間，正好和「同歌手別首歌」重疊。
- 曲線：[docs/scache-curve.svg](../scache-curve.svg)；數據：`eval/results/scache-curve-*.json`。

## 決定

### Semantic cache（比對仲裁）

- 一筆快取 = Claude 的一次有信心（≥ 0.7）的判斷：「這首歌，影片 V 是對的」。存在 Redis hash `scache:judge:*`（7 天），由 `idx:scache`（HNSW、cosine、384 維）搜尋。
- 哪些欄位用語意比、哪些必須完全相同：
  - **語意**：「歌手 歌名」的向量（multilingual-e5-small，q8，`query:` 前綴），距離 ≤ **0.08**。
  - **TAG 精確過濾**：prompt 版本（改 prompt 或模型就提高，舊條目自然查不到）、版本（original / live / remix…，雜湊成 tag）、候選影片 ID（必須是這次搜尋的候選之一：絕不把「A 是對的」套到 B）。
  - **命中後的規則確認**（`confirmsCachedVideo`）：快取的影片標題要包含這次的歌名或別名、不能帶這次沒有的版本字樣；快取當時的歌名也要出現在這次的歌名或別名裡（擋「bad guy (with Justin Bieber)」用在「bad guy」）。
- 門檻 0.08：加上精確檢查後，0.11 以內誤命中都是 0；留一點餘裕選 0.08，命中率 34%（解析沒給別名的最差情況）到 60%（有別名）。
- 未命中時用 `SET NX` 對這次請求加鎖，同時間的相同請求只有一個真的呼叫 Claude，另一個等它的答案（最多 5 秒）。
- 快取在 Claude 預算檢查之前：今天的預算用完時，已經判斷過的歌照樣能用。
- 命中寫一筆 `llm_calls`（`cache_layer = semantic`、0 token、0 元），命中率直接從資料庫算。另抽 5% 命中存進 `scache:audit`，`pnpm --filter @trackport/worker scache:audit` 離線請 Claude 重判，估算正式環境的誤命中率。
- 快取或模型出錯（Redis、模型沒載入）只會退回「直接問 Claude」，不會讓任務失敗。`SEMANTIC_CACHE=off` 可以整個關掉，連模型都不載入。

### Embedding 模型

- Transformers.js（onnxruntime-node）在 Worker 進程裡跑，不花任何 API 費用。Docker image 在建置時下載模型到 `/app/models`（130 MB），正式環境不會在執行時下載；Worker 啟動時在背景載入並先跑一次向量（約 4 秒）。
- onnxruntime-node 需要 glibc，所以 image 從 `node:24-alpine` 改成 `node:24-slim`，並刪掉其他平台的二進位檔。image 658 MB。

### 截圖輸入

- 最多 3 張。瀏覽器先把每張縮到長邊 2576 px（Sonnet 5.5 的上限，再大 Claude 也會縮）、轉成 JPEG，超過 1.3 MB 就逐步降畫質：3 張加起來不超過 Vercel 函式 4.5 MB 的請求上限。
- API 檢查解碼後的大小和檔案簽名（PNG／JPEG／WebP），不符就 400，且在扣次數之前。只有 `/jobs` 的 JSON 上限放寬到 8 MB，其他路由維持 100 KB。
- Sonnet 5.5 不接受強制指定 tool（`tool_choice: tool` 會 400），所以截圖解析改用 structured outputs 輸出和文字解析同樣的 JSON，欄位規則共用。開啟伺服器端 fallback（`fallbacks: "default"`）：安全分類器拒絕時，API 在同一次呼叫裡改用預設的備援模型，費用依實際回答的模型計算。
- 精確快取：所有圖片的 SHA-256 依序組成 key（`icache:{prompt 版本}:…`，30 天），命中記 `cache_layer = exact_image`。
- 解析完、曲目存好後，立刻從 `source_payload` 刪掉圖片，只留 hash。

## 後果

- **快取前後的 Claude 成本**（`pnpm --filter @trackport/worker scache:cost`，評測集）：一張 50 首的歌單，解析 $0.0027、仲裁 20 次 $0.0020。第二位使用者用別的寫法貼同一批歌（只測到過仲裁的 12 首）：沒有快取 5 次仲裁、6,140 token；有快取 4 次、4,804 token（少 22%，1 次命中、0 次誤命中）。另外 7 首在第二次根本沒走到 Claude：對應表和 MusicBrainz 已經接住了大部分「寫法不同」的情況。
- 所以 semantic cache 在這個系統裡省的錢很少（每張歌單約 $0.0001），主要價值在：預算用完時仍能回答、以及這份「只看向量會誤命中」的實測。三層快取各管一件事：prompt caching 管前綴、對應表管同一首歌、semantic cache 只補對應表漏掉的寫法。
- **記憶體**（`docker stats`，900 MB 上限、`--max-old-space-size=640`，本機模擬）：開機載入模型時峰值 503 MiB，模型載入後閒置 389 MiB，兩個截圖任務同時跑之後 433 MiB。原生記憶體（模型約 250 MB）不算在 V8 heap 裡，所以正式環境把 `--max-old-space-size` 降到 512，讓 heap 上限加上模型仍在 900 MB 內。
- 截圖實測：兩張連續捲動、重疊一首的截圖，Sonnet 5.5 正確讀出 7 首（重疊的只算一次、「Live Aid」分到版本、附上別名），$0.015、6.5 秒。
- 每筆快取約 2 KB（384 維 float32 加欄位），7 天 TTL；Redis 128 MB 上限下可以放數萬筆。
