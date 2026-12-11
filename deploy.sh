#!/bin/sh
# Publish StediMail on stedimail.com (Paul, 2026-12-09: work lives on `next`, which every commit pushes; the
# website is `main`). Stamps asset links with a fresh version so browsers don't mix old and new files,
# commits on next, then moves main up to next and pushes it: that is the publish.
set -e
cd "$(dirname "$0")"
[ "$(git symbolic-ref -q --short HEAD)" = next ] || { echo "deploy.sh: switch to the next branch first (git switch next)"; exit 1; }
v=$(date +%Y%m%d%H%M%S)
sed -i -E "s/(app\.js|pagemap\.js|style\.css|theme\.js)(\?v=[0-9]+)?\"/\1?v=$v\"/g" index.html
node --check app.js
git add -A
git -c user.name="StediSuite" -c user.email="stedisuite@gmail.com" commit -q -m "${1:-Update}

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" || true
# The commit hook also pushes next, in the background; if both push at once one is refused, so retry.
for i in 1 2 3 4 5; do git pull -q --no-rebase origin next && git push -q origin next && break; sleep 3; done
git fetch -q origin main
git merge-base --is-ancestor origin/main next || git merge -q --no-edit origin/main   # a fix merged straight into main
git push -q origin next:main
git log --oneline -1
