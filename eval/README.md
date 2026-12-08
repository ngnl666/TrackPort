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

建議流程：先用 `record` 完整跑一次（50 首約用 50 次搜尋，是每日配額的一半），之後調整評分或門檻都用 `replay` 重跑比較，不再花配額。評分邏輯改了但查詢字串沒變時，重播一樣有效；改了查詢字串就要重新錄。

## 紀錄

| 日期                 | 版本                            | 解析正確率 | 比對正確率 | 備註 |
| -------------------- | ------------------------------- | ---------- | ---------- | ---- |
| （第 2 週 baseline） | Haiku 5.5 + YouTube 第一筆      |            |            |      |
| （第 3 週）          | 規則評分 + Claude 仲裁 + 對應表 |            |            |      |
