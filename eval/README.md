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

| 欄位              | 說明                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `input`           | 使用者會貼上的原始文字，越雜亂越好（編號、時間戳、emoji、「Official MV」）               |
| `artist`、`title` | 正確答案；可以列多種寫法，任一種都算對（周杰倫／Jay Chou）。比對時忽略大小寫、空白與標點 |
| `youtubeId`       | 選填。正確的 YouTube 影片 ID（網址 `watch?v=` 後面那 11 碼）；有填的才計入比對正確率     |

目標是 50 首、華語與英文混合（規格的成功標準）。先複製範例再改：

```bash
cp eval/dataset.example.jsonl eval/dataset.jsonl
```

## 執行

需要根目錄 `.env` 有 `ANTHROPIC_API_KEY`；比對還需要 `YOUTUBE_API_KEY`。

```bash
pnpm --filter @trackport/worker build
pnpm --filter @trackport/worker eval --parse-only   # 只測解析，不花 YouTube 配額
pnpm --filter @trackport/worker eval                # 解析加 YouTube 搜尋
```

- **解析正確率**：歌手與歌名都對的比例。
- **比對正確率**：有標 `youtubeId` 的歌裡，搜尋第一筆結果就是正確影片的比例。
- 每次結果存在 `eval/results/<時間>.json`，包含每首歌的解析結果與 Claude 花費。

注意配額：完整跑一次 50 首會呼叫 50 次 `search.list`，等於每日 YouTube 配額（10,000 單位）的一半。

## 紀錄

| 日期                 | 版本                       | 解析正確率 | 比對正確率 | 備註 |
| -------------------- | -------------------------- | ---------- | ---------- | ---- |
| （第 2 週 baseline） | Haiku 5.5 + YouTube 第一筆 |            |            |      |
