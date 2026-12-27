#!/bin/bash
# Starts Easy3D Key on this computer only. (Linux; also used by the other Mac and Linux start files.)
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  # opened by double-click, the usual install places may not be known yet
  export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"
  [ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed yet. Install the LTS version from https://nodejs.org, then start this again."
  read -r -p "Press Enter to close."
  exit 1
fi
if [ ! -d node_modules/three ]; then
  echo "First run: installing libraries. This can take a minute..."
  if ! npm install --omit=dev; then
    echo "Install failed. Check your internet connection and try again."
    read -r -p "Press Enter to close."
    exit 1
  fi
fi
exec node server.js --open "$@"
