#!/usr/bin/env bash
set -euo pipefail

prepare="$(cd "$(dirname "$0")" && pwd)/prepare-upstream-sync"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export HOME="$fixture/test home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.org
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.org
export GIT_ALLOW_PROTOCOL=file
mkdir -p "$HOME"
cd "$fixture"
git init -q -b main fork
cd fork
echo base > shared
git add shared
git commit -qm base
git clone -q . ../source
git remote add origin "$PWD"
git remote add upstream "$fixture/source"

# Only spoof URL inspection. Fetch and merge use real local repositories.
export REAL_GIT=$(command -v git)
cat > "$fixture/git" <<'SH'
#!/usr/bin/env bash
case "$*" in
  'remote get-url --all origin') echo git@github.com:brooksmcmillin/pi-subagents.git ;;
  'remote get-url --all --push origin') echo "${PUSH_URL:-git@github.com:brooksmcmillin/pi-subagents.git}" ;;
  'remote get-url --all upstream') echo https://github.com/nicobailon/pi-subagents ;;
  *) exec "$REAL_GIT" "$@" ;;
esac
SH
chmod +x "$fixture/git"
export PATH="$fixture:$PATH"
if PUSH_URL=https://github.com/other/pi-subagents "$prepare"; then exit 1; fi
"$prepare" > report
grep -Fx 'Already integrated.' report
echo fork > shared
git commit -qam fork
fork=$(git rev-parse HEAD)
for mode in clean conflict; do
  if [[ $mode == clean ]]; then
    echo '{}' > ../source/package.json
  else
    echo upstream > ../source/shared
  fi
  git -C ../source add .
  git -C ../source commit -qm "$mode"
  tip=$(git -C ../source rev-parse HEAD)
  root="$HOME/.worktrees/brooksmcmillin/pi-subagents/sync-${tip:0:12}"
  status=0
  "$prepare" > report || status=$?
  grep -Fx package.json report
  [[ $(git rev-parse HEAD) == "$fork" && $(git -C "$root" rev-parse HEAD) == "$fork" ]]
  [[ $(git -C "$root" rev-parse MERGE_HEAD) == "$tip" ]]
  if [[ $mode == clean ]]; then
    [[ $status == 0 && -f $root/package.json ]]
    if "$prepare"; then exit 1; fi
  else
    [[ $status != 0 && $(git -C "$root" diff --name-only --diff-filter=U) == shared ]]
    grep -Fx shared report
  fi
done
