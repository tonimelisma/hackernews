#!/bin/sh
# Tests for script/ci-tested-tree: its pure decision (self-test), and the whole script against a
# stand-in for gh that answers the artifact lookup.
# Run: tests/ci_tested_tree_test.sh (tests/unit/ciTestedTree.test.js runs it in the backend suite).
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }

if "$root/script/ci-tested-tree" self-test >/dev/null 2>&1; then ok self-test; else bad self-test; fi

# A checkout with one commit; its tree is what the script looks up.
git -C "$work" init -q repo
git -C "$work/repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m one
tree=$(git -C "$work/repo" rev-parse 'HEAD^{tree}')

# The stand-in gh prints what GitHub's --jq would: the run id when $PROOF is set, else nothing.
mkdir "$work/bin"
cat >"$work/bin/gh" <<'EOF'
#!/bin/sh
echo "$*" >>"$CALLS"
case "$*" in
  *"name=ci-passed-$TREE&"*) [ -n "${PROOF:-}" ] && echo "$PROOF" ;;
esac
exit 0
EOF
chmod +x "$work/bin/gh"

run() { (cd "$work/repo" && PATH="$work/bin:$PATH" GITHUB_REPOSITORY=o/r CALLS="$work/calls" \
  TREE="$tree" PROOF="$2" "$root/script/ci-tested-tree" "$1" 2>/dev/null); }

out=$(run pull_request 4242)
case $out in *tested=true*) ok "a tested tree skips" ;; *) bad "a tested tree skips: $out" ;; esac
case $out in *"tree=$tree"*) ok "the tree is printed" ;; *) bad "the tree is printed: $out" ;; esac
out=$(run push "")
case $out in *tested=false*) ok "an untested tree runs" ;; *) bad "an untested tree runs: $out" ;; esac
: >"$work/calls"
out=$(run schedule 4242)
case $out in *tested=false*) ok "a scheduled run always runs" ;; *) bad "a scheduled run always runs: $out" ;; esac
if [ -s "$work/calls" ]; then bad "a scheduled run asks GitHub nothing"; else ok "a scheduled run asks GitHub nothing"; fi

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
