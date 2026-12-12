#!/bin/sh
# Copies only the files the public website needs into ./site (what you upload to Netlify).
# Leaves out the database script, server code, tools and notes.
set -e
cd "$(dirname "$0")/.."
rm -rf site && mkdir -p site/assets
cp index.html privacy.html terms.html config.js api.js app.js places.js styles.css sw.js manifest.webmanifest site/
cp assets/*.png site/assets/
echo "Built site/ with $(find site -type f | wc -l | tr -d ' ') files"
