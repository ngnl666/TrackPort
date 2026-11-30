# ADR-0002：Spotify Development Mode 能否建清單與加歌

- 狀態：**待驗證**（第 1 週驗收項目）
- 日期：

## 情境

- Spotify Development Mode 需要 Premium、每位開發者只能有一個 Client ID、每個 Client ID 最多授權 5 位使用者。
- 社群回報過在 Development Mode 建清單或加歌時收到 403。
- 規格把 Spotify 當成第二個目標 adapter（第 6 週），要先確認這條路走得通。

## 驗證方式

執行 `scripts/spotify-check.sh`，記錄每一步的 HTTP 狀態碼：

| 步驟       | 端點                         | 狀態碼 | 備註 |
| ---------- | ---------------------------- | ------ | ---- |
| 取得使用者 | `GET /me`                    |        |      |
| ISRC 查歌  | `GET /search?q=isrc:...`     |        |      |
| 建立清單   | `POST /me/playlists`         |        |      |
| 加入曲目   | `POST /playlists/{id}/items` |        |      |

## 決定

（依結果填寫：可行 → 第 6 週照規格實作白名單匯出；不可行 → Spotify 只提供 song.link 連結，並記下替代方案）

## 代價

（填寫）
