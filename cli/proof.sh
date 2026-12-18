#!/usr/bin/env bash
# End-to-end proof runs for cli/PROOF.md. Outputs go to out/proof/ (git-ignored).
#   bash cli/proof.sh
# Needs: the W3C BAD mirror (bench/independent/w3c-bad/site), rw-react served on 127.0.0.1:4101
# (builder), and free ports 4180-4182.
set -u
cd "$(dirname "$0")/.."
O=out/proof
rm -rf "$O" && mkdir -p "$O"
BAD=bench/independent/w3c-bad/site/www.w3.org

# The "fixed" copy: the home page gets lang, alt text on its four nav images, and (a new defect)
# an icon-only close button.
cp -r "$BAD" "$O/bad-fixed"
node -e '
  const fs = require("fs"); const f = process.argv[1]; let s = fs.readFileSync(f, "latin1");
  s = s.replace(/<html/i, (m) => m + " lang=\"en\"");
  s = s.replace(/(<img name="nav_home")/, "$1 alt=\"Home\"");
  for (const [k, v] of [["news", "News"], ["facts", "Facts"], ["survey", "Survey"]]) s = s.replace(new RegExp("<IMG ([^>]*nav_" + k + "\\.gif)"), "<IMG alt=\"" + v + "\" $1");
  s = s.replace(/(<body[^>]*>)/i, "$1<button type=\"button\" class=\"promo-close\"><img src=\"./img/close.gif\" width=\"16\" height=\"16\"></button>");
  fs.writeFileSync(f, s, "latin1");
' "$O/bad-fixed/WAI/demos/bad/before/home.html"

node builder/static-server.mjs "$BAD" 4180 > /dev/null & S1=$!
node builder/static-server.mjs "$O/bad-fixed" 4182 > /dev/null & S2=$!
node builder/static-server.mjs "$O" 4181 > /dev/null & S3=$!
trap 'kill $S1 $S2 $S3 2>/dev/null' EXIT
sleep 1

pages() { for p in home news tickets survey template; do printf ' http://127.0.0.1:%s/WAI/demos/bad/before/%s.html' "$1" "$p"; done; }
run() { local name=$1; shift; echo "== $name"; local t0=$SECONDS; node cli/accessibility.js scan "$@" --quiet | grep -v '^reports:'; echo "   (${name}: $((SECONDS - t0)) s)"; }

{
  run "bad 1: original"        $(pages 4180) --out "$O/bad-1" --store "$O/bad-store"
  run "bad 2: original again"  $(pages 4180) --out "$O/bad-2" --store "$O/bad-store"
  run "bad 3: home page fixed" $(pages 4182) --out "$O/bad-3" --store "$O/bad-store"
  run "bad 4: original again"  $(pages 4180) --out "$O/bad-4" --store "$O/bad-store"
  run "bad 5: home fixed again" $(pages 4182) --out "$O/bad-5" --store "$O/bad-store"
  run "bad 6: home page only"  http://127.0.0.1:4180/WAI/demos/bad/before/home.html --out "$O/bad-6" --store "$O/bad-store"
  echo "== ledger"; node cli/accessibility.js ledger verify --store "$O/bad-store"
  run "rw-react 1" http://127.0.0.1:4101/ --pages 3 --out "$O/rw-react-1" --store "$O/rw-react-store"
  run "rw-react 2" http://127.0.0.1:4101/ --pages 3 --out "$O/rw-react-2" --store "$O/rw-react-store"
  run "self: the bad-4 report" http://127.0.0.1:4181/bad-4/report.html --out "$O/self" --store "$O/self-store" --fail-on none
  run "self: the rw-react-2 report" http://127.0.0.1:4181/rw-react-2/report.html --out "$O/self-rw" --store "$O/self-rw-store" --fail-on none
} 2>&1 | tee "$O/proof.log"
