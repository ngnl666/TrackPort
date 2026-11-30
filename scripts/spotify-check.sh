#!/usr/bin/env bash
# 第 1 週：驗證 Spotify Development Mode 能不能建清單與加歌（社群回報過 403）。
# 需要：Spotify Premium 帳號、Developer Dashboard 建好的 app，
#       Redirect URI 加上 http://127.0.0.1:8888/callback，且自己的帳號在 User Management 名單內。
# 用法：SPOTIFY_CLIENT_ID=... SPOTIFY_CLIENT_SECRET=... bash scripts/spotify-check.sh
# 結果貼進 docs/adr/0002-spotify-development-mode.md。
set -euo pipefail

: "${SPOTIFY_CLIENT_ID:?}" "${SPOTIFY_CLIENT_SECRET:?}"
REDIRECT_URI="http://127.0.0.1:8888/callback"
SCOPES="playlist-modify-private playlist-modify-public user-read-private"
API="https://api.spotify.com/v1"

enc() { python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1"; }

echo "1) 用瀏覽器打開下面網址並同意授權："
echo "https://accounts.spotify.com/authorize?response_type=code&client_id=${SPOTIFY_CLIENT_ID}&scope=$(enc "$SCOPES")&redirect_uri=$(enc "$REDIRECT_URI")"
echo
echo "2) 瀏覽器會跳到 127.0.0.1:8888（打不開沒關係），把網址列 code= 後面的值貼上："
read -r CODE

TOKEN=$(curl -fsS https://accounts.spotify.com/api/token \
  -u "${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}" \
  -d grant_type=authorization_code --data-urlencode "code=${CODE}" \
  --data-urlencode "redirect_uri=${REDIRECT_URI}" |
  python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')
AUTH="Authorization: Bearer ${TOKEN}"

step() { printf '\n== %s\n' "$1"; }
call() { curl -sS -w '\nHTTP %{http_code}\n' -H "$AUTH" "$@"; }

step "GET /me"
call "$API/me" | tail -c 400

step "GET /search（用 ISRC 精準查歌：TWA530211003 = 周杰倫〈晴天〉，查不到可換其他 ISRC）"
SEARCH=$(curl -sS -H "$AUTH" "$API/search?type=track&limit=1&q=$(enc 'isrc:TWA530211003')")
echo "$SEARCH" | head -c 400; echo
TRACK_URI=$(echo "$SEARCH" | python3 -c 'import sys,json;i=json.load(sys.stdin).get("tracks",{}).get("items",[]);print(i[0]["uri"] if i else "spotify:track:4cOdK2wGLETKBW3PvgPWqT")')

step "POST /me/playlists（建立私人清單）"
CREATE=$(call -X POST "$API/me/playlists" -H 'Content-Type: application/json' \
  -d '{"name":"TrackPort dev-mode check","public":false,"description":"week 1 curl check"}')
echo "$CREATE" | tail -c 400
PLAYLIST_ID=$(echo "$CREATE" | sed '$d' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)

if [ -n "$PLAYLIST_ID" ]; then
  step "POST /playlists/${PLAYLIST_ID}/items（加入 ${TRACK_URI}）"
  call -X POST "$API/playlists/${PLAYLIST_ID}/items" -H 'Content-Type: application/json' \
    -d "{\"uris\":[\"${TRACK_URI}\"]}" | tail -c 400
else
  echo "建立清單失敗，略過加歌。"
fi

echo
echo "記下每一步的 HTTP 狀態碼，填進 ADR-0002。測完可以在 Spotify 刪掉這張清單。"
