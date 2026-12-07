#!/bin/bash
# Double-click to start Easy3D Key. It opens in your browser.
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  echo "First run: installing libraries..."
  npm install
fi
node server.js --open
