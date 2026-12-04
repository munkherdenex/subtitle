#!/usr/bin/env bash
# Builds the static site and publishes it to the gh-pages branch, which GitHub Pages serves.
# The gh-pages branch holds only build output and is overwritten on every deploy.
set -euo pipefail
cd "$(dirname "$0")/.."

remote="$(git remote get-url origin)"
npm test
NEXT_BASE_PATH=/subtitle npx next build
touch out/.nojekyll # stop Jekyll from hiding the _next/ folder

cd out
rm -rf .git
git init -q -b gh-pages
git add -A
git -c user.name="$(git -C .. log -1 --format=%an)" -c user.email="$(git -C .. log -1 --format=%ae)" \
  commit -q -m "Deploy $(git -C .. rev-parse --short HEAD)"
git push -q -f "$remote" gh-pages
rm -rf .git
echo "Published. https://munkherdenex.github.io/subtitle/ updates within a minute or two."
