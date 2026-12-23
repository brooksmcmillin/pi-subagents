#!/usr/bin/env bash
set -euo pipefail

source "$(dirname "$0")/sync-git-env.sh"
scripts=$(cd "$(dirname "$0")" && pwd)
prepare="$scripts/prepare-upstream-sync"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export HOME="$fixture/test home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.org
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.org
export GIT_ALLOW_PROTOCOL=file
mkdir -p "$HOME"
git init -q -b main "$fixture/fork"
cd "$fixture/fork"
echo base > shared
git add shared
git commit -qm base
git clone -q . ../source
git remote add origin "$PWD"
git remote add upstream "$fixture/source"
# An explicit fetch destination alone doesn't suppress configured refmaps.
git config remote.upstream.fetch '+refs/heads/*:refs/remotes/origin/*'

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
mkdir "$fixture/objects"
if GIT_OBJECT_DIRECTORY="$fixture/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$PWD/.git/objects" "$prepare" 2>error; then exit 1; fi
grep -F 'Unset GIT_' error
if git show-ref --verify --quiet refs/remotes/origin/main; then exit 1; fi
"$prepare" > report
grep -Fx 'Already integrated.' report
echo fork > shared
git commit -qam fork
fork=$(git rev-parse HEAD)
for mode in clean conflict; do
  if [[ $mode == clean ]]; then
    echo '{}' > ../source/package.json
    mkdir ../source/scripts
    touch ../source/scripts/résumé.sh
  else
    echo upstream > ../source/shared
  fi
  git -C ../source add .
  git -C ../source commit -qm "$mode"
  tip=$(git -C ../source rev-parse HEAD)
  root="$HOME/.worktrees/brooksmcmillin/pi-subagents/sync-${tip:0:12}"
  status=0
  # Reporting must cover the whole repository, even from a subdirectory or with
  # inherited pathspec modes.
  mkdir -p nested
  (cd nested && GIT_LITERAL_PATHSPECS=1 "$prepare") > report || status=$?
  grep -Fx package.json report
  grep -F 'scripts/r' report
  [[ $(git rev-parse origin/main) == "$fork" ]]
  [[ $(git rev-parse HEAD) == "$fork" && $(git -C "$root" rev-parse HEAD) == "$fork" ]]
  [[ $(git -C "$root" rev-parse MERGE_HEAD) == "$tip" ]]
  if [[ $mode == clean ]]; then
    [[ $status == 0 && -f $root/package.json ]]
    if "$prepare"; then exit 1; fi
  else
    [[ $status != 0 && $(git -C "$root" diff --name-only --diff-filter=U) == shared ]]
    grep -Fx shared report
    cp "$scripts"/{check-upstream-sync,sync-git-env.sh} "$root/scripts/"
    if GIT_INDEX_FILE="$PWD/.git/index" "$root/scripts/check-upstream-sync" 2>error; then exit 1; fi
    grep -F 'Unset GIT_INDEX_FILE' error
    # CDPATH must not redirect the relative cd into another checkout.
    mkdir -p "$fixture/decoy/scripts"
    if (cd "$root" && CDPATH="$fixture/decoy" scripts/check-upstream-sync) 2>error; then exit 1; fi
    grep -F 'Resolve and stage all merge conflicts' error
    echo resolved > "$root/shared"
    git -C "$root" add .
    if "$root/scripts/check-upstream-sync" 2>error; then exit 1; fi
    grep -F 'Commit the merge' error
    git -C "$root" commit -qm merge
    # A committed merge must reach the next gate; the fake Node stops it there.
    printf '#!/bin/sh\necho 22\n' > "$fixture/node"
    chmod +x "$fixture/node"
    if "$root/scripts/check-upstream-sync" 2>error; then exit 1; fi
    grep -F 'Use Node 24' error
    touch "$root/untracked"
    if "$root/scripts/check-upstream-sync" 2>error; then exit 1; fi
    grep -F 'Commit the merge' error
  fi
done
