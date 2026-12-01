#!/usr/bin/env bash
# Week 1: check whether Spotify Development Mode can create playlists and add tracks (403s have been reported).
# Requires: a Spotify Premium account and an app in the Developer Dashboard with
#           http://127.0.0.1:8888/callback as a Redirect URI and your account in User Management.
# Usage: SPOTIFY_CLIENT_ID=... SPOTIFY_CLIENT_SECRET=... bash scripts/spotify-check.sh
# Record the results in docs/adr/0002-spotify-development-mode.md.
set -euo pipefail

: "${SPOTIFY_CLIENT_ID:?}" "${SPOTIFY_CLIENT_SECRET:?}"
REDIRECT_URI="http://127.0.0.1:8888/callback"
SCOPES="playlist-modify-private playlist-modify-public user-read-private"
API="https://api.spotify.com/v1"

enc() { python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1"; }

echo "1) Open this URL in a browser and approve access:"
echo "https://accounts.spotify.com/authorize?response_type=code&client_id=${SPOTIFY_CLIENT_ID}&scope=$(enc "$SCOPES")&redirect_uri=$(enc "$REDIRECT_URI")"
echo
echo "2) The browser is redirected to 127.0.0.1:8888 (a load error is fine). Paste the value after code= from the address bar:"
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

step "GET /search (exact lookup by ISRC: TWA530211003 = Jay Chou - Sunny; try another ISRC if not found)"
SEARCH=$(curl -sS -H "$AUTH" "$API/search?type=track&limit=1&q=$(enc 'isrc:TWA530211003')")
echo "$SEARCH" | head -c 400; echo
TRACK_URI=$(echo "$SEARCH" | python3 -c 'import sys,json;i=json.load(sys.stdin).get("tracks",{}).get("items",[]);print(i[0]["uri"] if i else "spotify:track:4cOdK2wGLETKBW3PvgPWqT")')

step "POST /me/playlists (create a private playlist)"
CREATE=$(call -X POST "$API/me/playlists" -H 'Content-Type: application/json' \
  -d '{"name":"TrackPort dev-mode check","public":false,"description":"week 1 curl check"}')
echo "$CREATE" | tail -c 400
PLAYLIST_ID=$(echo "$CREATE" | sed '$d' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))' 2>/dev/null || true)

if [ -n "$PLAYLIST_ID" ]; then
  step "POST /playlists/${PLAYLIST_ID}/items (add ${TRACK_URI})"
  call -X POST "$API/playlists/${PLAYLIST_ID}/items" -H 'Content-Type: application/json' \
    -d "{\"uris\":[\"${TRACK_URI}\"]}" | tail -c 400
else
  echo "Playlist creation failed; skipping add-track step."
fi

echo
echo "Record each HTTP status code in ADR-0002. Delete the test playlist in Spotify afterwards."
