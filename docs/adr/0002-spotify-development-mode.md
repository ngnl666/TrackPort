# ADR-0002：Spotify Development Mode（Personal 方案）能否建清單與加歌

- 狀態：**已採用**（2026-12-10 用真實帳號驗證可行）
- 日期：2026-12-10（第 1 週開立，第 6 週依 2026 年的官方公告更新）

## 情境

- 第 1 週時：Development Mode 需要 Premium、每位開發者只能有一個 Client ID、每個 Client ID 最多授權 5 位使用者；社群回報過在 Development Mode 建清單或加歌時收到 403。
- 規格把 Spotify 當成第二個目標 adapter（第 6 週），要先確認這條路走得通。

## 2026 年官方規則（第 6 週查證）

| 來源                                         | 重點                                                                                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-02-06 Update on Developer Access        | Development Mode 需要 Premium；每個 Client ID 最多 5 位授權使用者；可用的端點縮小（3 月 9 日起套用到既有 app）                                                                  |
| 2026 年 2 月 Web API changelog               | `POST /users/{id}/playlists` 移除，改用 `POST /me/playlists`；`/playlists/{id}/tracks` 全部改成 `/items`；搜尋 `limit` 上限 50 → 10；`POST /me/playlists`、`GET /search` 仍可用 |
| 2026 年 3 月 changelog                       | 曲目的 `external_ids`（ISRC）恢復                                                                                                                                               |
| 2026-07-23 Web API quota updates             | 每個開發者帳號最多 25 個 app，但所有 app 共用一份額度；額度用完回 429 並附 `reason: QUOTA_EXCEEDED`                                                                             |
| 2026-12-08 Updates to Spotify for Developers | 方案改名為 Personal／Business／Partner；Development Mode 的 app 現在是 Personal，最多服務 5 個使用者                                                                            |

依這些公告，Personal 方案的 app 仍然能替白名單上的使用者建清單（`POST /me/playlists`）、加歌（`POST /playlists/{id}/items`）、用 ISRC 搜尋（`GET /search?q=isrc:…`）。

## 驗證方式

在 TrackPort 裡實際跑一次（取代第 1 週的 `scripts/spotify-check.sh`）：Developer Dashboard 建立 app → 填好 `.env` → 任務頁「連結 Spotify 帳號」→「建立 Spotify 播放清單」。記錄每一步的結果：

| 步驟                   | 端點                         | 結果 | 備註                                               |
| ---------------------- | ---------------------------- | ---- | -------------------------------------------------- |
| 授權與換 token（PKCE） | `accounts.spotify.com`       | 成功 | 本機 redirect URI 用 `127.0.0.1`                   |
| 取得使用者             | `GET /me`                    | 成功 |                                                    |
| ISRC 查歌              | `GET /search?q=isrc:...`     | 成功 | 有 ISRC 的 2 首都有對到（ISRC 查詢在搜尋之前執行） |
| 建立清單               | `POST /me/playlists`         | 成功 | 沒有 403                                           |
| 加入曲目               | `POST /playlists/{id}/items` | 成功 | 10 首加入 7 首；另 3 首是對歌太嚴格（ADR-0009）    |

## 決定

可行：第 6 週照規格實作白名單匯出（ADR-0009），並用真實帳號驗證通過；社群回報的 403 沒有出現。

## 代價

- 只能開放給擁有者以外的 5 個帳號，所以 Spotify 匯出是白名單功能，其他人用 YouTube 與 song.link。
- 擁有者要持續付 Premium；額度是整個開發者帳號共用，測試用的 app 也會吃到同一份。
