# ADR-0003：登入 session 用上層網域的 httpOnly cookie，SSE 由瀏覽器直連 API

- 狀態：已採用
- 日期：2026-11-30

## 情境

- 前端在 Vercel 的 `app.<domain>`，後端在 EC2 的 `api.<domain>`，兩者不同 origin 但同一個 site。
- 任務進度用 SSE 推送，一個任務可能跑好幾分鐘；Vercel 的 serverless function 有執行時間上限，不適合轉送長連線。
- 原生 `EventSource` 不能自訂 header，無法帶 `Authorization: Bearer`。

## 決定

1. 登入完成後，API 簽發 HS256 JWT（7 天），放在 `tp_session` cookie：`HttpOnly`、`Secure`、`SameSite=Lax`、`Domain=<上層網域>`。
2. 瀏覽器以 `fetch(..., { credentials: 'include' })` 與 `new EventSource(url, { withCredentials: true })` 直連 `api.`，CORS 只允許 `WEB_PUBLIC_URL` 並開啟 credentials。
3. Next.js 伺服器端（BFF）讀到同一個 cookie，原樣轉送給 API。
4. OAuth 來回所需的 state、nonce、PKCE verifier 放在 10 分鐘的簽章 cookie（`Path=/auth`），API 不必存狀態。

## 理由

- `SameSite=Lax` 在同 site 的子網域之間會送出 cookie，又能擋掉其他網站發起的跨站 POST。
- JWT 放 httpOnly cookie，前端 JavaScript 讀不到，XSS 偷不走 token。
- SSE 不經 Vercel，不受 serverless 執行時間限制；Caddy 對 `text/event-stream` 會立即 flush。

## 代價

- 本機開發時 `localhost:3000` 與 `localhost:4000` 靠「cookie 不分 port」運作，和正式環境的子網域機制不同，所以跨網域行為一定要在正式網域驗證（第 1 週驗收）。
- JWT 無法單獨撤銷；登出只清 cookie。之後若需要強制登出，再加 Redis 黑名單或縮短效期。
- session 裡的 role 是簽發當下的值；`/me` 一律從資料庫讀最新資料。
