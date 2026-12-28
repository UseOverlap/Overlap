#!/bin/bash
# Deploys Overlap (site + scanning backend) to the existing Cloudflare Worker named "overlap".
# Full instructions: "DEPLOY TO CLOUDFLARE.txt" in this folder.
cd "$(dirname "$0")" || exit 1
export PATH="$PWD/.tools/node/bin:$PATH"

pause_exit() { echo; read -r -p "Press Enter to close this window."; exit "${1:-0}"; }

echo "Overlap - deploy to Cloudflare (Worker: overlap, site: useoverlap.xyz)"
echo "Instructions: DEPLOY TO CLOUDFLARE.txt"
echo

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local v major minor
  v=$(node -v 2>/dev/null | sed 's/^v//')
  major=${v%%.*}; minor=$(echo "$v" | cut -d. -f2)
  [ -n "$major" ] || return 1
  if [ "$major" -gt 22 ]; then return 0; fi
  if [ "$major" -eq 22 ] && [ "$minor" -ge 19 ]; then return 0; fi
  return 1
}

if ! node_ok; then
  echo "Downloading a private copy of Node.js for this folder (one time, about 30 MB)..."
  case "$(uname -m)" in
    arm64) ARCH=arm64 ;;
    x86_64) ARCH=x64 ;;
    *) echo "Unsupported Mac processor: $(uname -m)"; pause_exit 1 ;;
  esac
  VER=v22.19.0
  mkdir -p .tools
  if ! curl -fsSL "https://nodejs.org/dist/$VER/node-$VER-darwin-$ARCH.tar.gz" -o .tools/node.tar.gz; then
    echo "Could not download Node.js. Check your internet connection and try again."
    pause_exit 1
  fi
  rm -rf .tools/node && mkdir -p .tools/node
  tar -xzf .tools/node.tar.gz -C .tools/node --strip-components=1 && rm -f .tools/node.tar.gz
  if ! node_ok; then echo "Node.js setup failed."; pause_exit 1; fi
fi
echo "Using Node.js $(node -v)"

WR="npx --yes wrangler@4.177.0"

WHO=$($WR whoami 2>&1)
if ! echo "$WHO" | grep -qiE "logged in|associated with"; then
  echo
  echo "A browser window will open. Log in to Cloudflare and click Allow."
  $WR login || { echo "Cloudflare login did not finish."; pause_exit 1; }
fi

echo
echo "Deploying... (existing secrets such as HELIUS_API_KEY are kept)"
if $WR deploy --keep-vars; then
  echo
  echo "Deployed. Checking https://useoverlap.xyz/api/config ..."
  sleep 3
  CFG=$(curl -s -m 20 "https://useoverlap.xyz/api/config?t=$(date +%s)" 2>/dev/null)
  echo "$CFG"
  if echo "$CFG" | grep -q '"hosted":true'; then
    if echo "$CFG" | grep -q '"heliusServerSide":true'; then
      echo "The scanning backend is live and the Helius key is set on the server."
    else
      echo "The scanning backend is live, but no Helius key is set on the server yet."
    fi
  else
    echo "useoverlap.xyz did not return the backend response yet."
    echo "If it stays that way, the domain may be attached to a Worker with a different name."
    echo "See 'If the site still says Unexpected end of JSON input' in DEPLOY TO CLOUDFLARE.txt."
  fi

  echo
  if echo "$CFG" | grep -q '"heliusServerSide":true'; then
    read -r -p "Replace the Helius API key on the server? (y/N) " ANS
  else
    read -r -p "Add your Helius API key to the server now? (y/N) " ANS
  fi
  case "$ANS" in
    y|Y|yes|YES)
      echo
      echo "Paste your Helius API key and press Enter. It stays hidden while you paste and is stored"
      echo "only as an encrypted Cloudflare secret named HELIUS_API_KEY."
      if $WR secret put HELIUS_API_KEY; then
        echo "Helius key saved."
        sleep 2
        curl -s -m 20 "https://useoverlap.xyz/api/config?t=$(date +%s)"; echo
      else
        echo "The key was not saved. You can try again later with: npx wrangler secret put HELIUS_API_KEY"
        echo "or add it in the Cloudflare dashboard (see DEPLOY TO CLOUDFLARE.txt)."
      fi
      ;;
    *)
      echo "Skipped. Existing secrets are unchanged."
      ;;
  esac
  echo
  echo "Done. Open https://useoverlap.xyz and hard-refresh (Cmd+Shift+R)."
  echo "Important: do not use the dashboard 'Upload static files' / drag-and-drop upload later, it removes the scanning backend."
else
  echo
  echo "Deploy failed. See the messages above and DEPLOY TO CLOUDFLARE.txt."
fi
pause_exit 0
