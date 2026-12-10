# 評測集

每週用同一份標註資料量一次正確率，確認改動真的有變好。第 2 週先記下 baseline。

## 資料格式

`eval/dataset.jsonl`，一行一首歌：

```json
{
  "input": "01. 周杰倫 - 晴天",
  "artist": ["周杰倫", "Jay Chou"],
  "title": ["晴天"],
  "youtubeId": "xxxxxxxxxxx"
}
```

| 欄位              | 說明                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`           | 使用者會貼上的原始文字，越雜亂越好（編號、時間戳、emoji、「Official MV」）                                                                                  |
| `artist`、`title` | 正確答案；可以列多種寫法，任一種都算對（周杰倫／Jay Chou）。比對時忽略大小寫、空白與標點                                                                    |
| `youtubeId`       | 選填。正確的 YouTube 影片 ID（網址 `watch?v=` 後面那 11 個字元）；有填的才計入比對正確率。好幾支都算對時（官方 MV 和官方音源）可以寫成清單 `["id1", "id2"]` |

目標是 50 首、華語與英文混合（規格的成功標準）。先複製範例再改：

```bash
cp eval/dataset.example.jsonl eval/dataset.jsonl
```

## 執行

需要根目錄 `.env` 有 `ANTHROPIC_API_KEY`；比對還需要 `YOUTUBE_API_KEY`，填了 `MUSICBRAINZ_CONTACT` 才會用到 MusicBrainz。

```bash
pnpm --filter @trackport/worker build
pnpm --filter @trackport/worker eval --validate                          # 只檢查資料格式，不呼叫任何 API
pnpm --filter @trackport/worker eval --parse-only                        # 只測解析，不花 YouTube 配額
EXTERNAL_API_MODE=record pnpm --filter @trackport/worker eval            # 完整比對，並錄下所有回應
EXTERNAL_API_MODE=replay pnpm --filter @trackport/worker eval            # 離線重播，不花任何配額
```

- **解析正確率**：歌手與歌名都對的比例。
- **Baseline（第一筆）**：有標 `youtubeId` 的歌裡，搜尋第一筆就是正確影片的比例，也就是第 2 週的做法。
- **Engine（最終選擇）**：比對引擎（規則評分 + Claude 仲裁）最後確定、而且正確的比例；留給人工確認的不算對。
- **門檻表**：如果規則把最高分 ≥ 門檻的都直接採用，會涵蓋多少歌、其中多少是對的。用它決定 `apps/worker/src/matching/score.ts` 的 `THRESHOLDS`。
- 每次結果存在 `eval/results/<時間>.json`，包含每首歌的候選、分數與 Claude 花費。

### 建議流程：先錄、再標、再算

不必一首一首上 YouTube 找影片 ID：`record` 本來就會搜尋每首歌，順便錄下前 5 筆結果，標註時直接從裡面挑。

1. `youtubeId` 先留 `null`，跑 `eval --validate` 確認格式。
2. 台北時間下午 4 點後（YouTube 配額剛重置）跑一次 `EXTERNAL_API_MODE=record ... eval`。50 首約 50 到 60 次搜尋，是每日配額的一半多；這次沒有標註，所以正確率先顯示 n/a。
3. 跑 `pnpm --filter @trackport/worker eval:label`：每首歌列出錄下的影片（照 YouTube 原本的順序，不顯示系統的分數，避免影響判斷），輸入編號即可，可多選（`1,3`）；正確影片不在清單裡就貼網址。每答一題就存檔，隨時可以 `q` 離開、下次接著標。完全離線，不花配額。
4. 跑 `EXTERNAL_API_MODE=replay ... eval`，算出 baseline、engine 正確率與門檻表。

之後調整評分或門檻都用 `replay` 重跑比較。評分邏輯改了但查詢字串沒變時，重播一樣有效；改了任何一行 `input` 或查詢字串，就要重新 `record`。錄製時遇到的 503、429 這類暫時性錯誤不會被存下來，重新 `record` 就能補上。

## 紀錄

50 首（華語 20、英文 10、日文 10、韓文 5、刻意刁難 5），每首至少一個人工確認的正確影片。

| 日期       | 版本                                    | 解析正確率 | 比對正確率 | 備註                                                                                                                                                        |
| ---------- | --------------------------------------- | ---------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-09 | 第 3 週初版（修正前）                   | 86%        | 72%        | 低於同一次搜尋的 baseline 82%；當時標註有 7 筆問題（結果檔 `2026-12-09T06-22-14-897Z.json`）                                                                |
| 2026-12-09 | 第 2 週做法：YouTube 第一筆（baseline） | 100%       | 78%        | 修正後的標註                                                                                                                                                |
| 2026-12-09 | 第 3 週：規則評分 + Claude 仲裁         | 100%       | 88%        | 門檻 0.75：規則自己決定 90% 的歌，準確率 93.3%；4 首留待人工確認，都是官方版本不在搜尋前 5 筆（結果檔 `2026-12-09T06-46-13-457Z.json`）                     |
| 2026-12-10 | 第 7 週：沒把握時加 `official` 再搜一次 | 100%       | **94%**    | 0 首留待人工確認（不算〈bad guy〉的標註修正是 92%）；搜尋 55 次、Claude $0.0049；第二次轉換搜尋 0 次、Claude 0 次（結果檔 `2026-12-10T13-21-06-484Z.json`） |

從初版到最終版做了什麼，見 [`docs/challenges.md`](../docs/challenges.md) 第 12、18 項。

### 第二次轉換（成功標準 2）

```bash
EXTERNAL_API_MODE=replay pnpm --filter @trackport/worker eval --twice
```

`--twice` 用同一份對應表和搜尋快取把整批歌再轉一次，最後把留給人工確認的歌照標註確認後再轉第三次；結果檔的 `youtube.secondPass`、`youtube.afterReview` 應該都是 0 次搜尋、0 次 Claude。

`fill` 模式只對沒錄過的請求連網；`EVAL_MAX_LIVE_SEARCHES=5` 限制最多幾次真的搜尋，超過的歌記成 `capped`、不算進正確率。

## Semantic cache（第 5 週）

```bash
pnpm --filter @trackport/worker build
pnpm --filter @trackport/worker scache:curve                                   # 門檻曲線，不花任何 API；第一次會下載模型
pnpm --filter @trackport/worker scache:curve --chart=docs/scache-curve.svg     # 重畫文件裡的曲線
EXTERNAL_API_MODE=fill pnpm --filter @trackport/worker scache:cost --max-searches=10   # 快取前後的 Claude 成本
pnpm --filter @trackport/worker scache:audit                                   # 抽樣的命中請 Claude 重判
```

- `scache:curve` 用 `dataset.jsonl` 每首歌標註的各種寫法當正例，`scache-distractors.jsonl`（同歌手的其他歌、同名不同歌手）當難分辨的負例。`--model=`、`--format=` 可以比較其他模型與文字格式。
- `scache:cost` 先照原本寫法跑一遍（填滿對應表和快取），再把過 Claude 仲裁的歌換一種寫法、各跑一次「沒快取／有快取」。換寫法的搜尋要花真實配額，`--max-searches` 是上限；用自己的快取 key 與索引，跑完會刪掉。
