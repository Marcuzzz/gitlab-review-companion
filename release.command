#!/usr/bin/env bash
# Release script: bumps the version, builds the VSIX, commits, tags, pushes
# and creates a GitHub release with the VSIX attached.
#
# Usage:  ./release.command [patch|minor|major]   (double-click in Finder works too)
set -euo pipefail

cd "$(dirname "$0")"

# Keep the Terminal window open when launched by double-click.
pause() {
  if [[ -t 0 ]]; then
    echo
    read -r -p "Press Enter to close..." _ || true
  fi
}
trap pause EXIT

fail() { echo "❌ $*" >&2; exit 1; }

# --- Preconditions -----------------------------------------------------------
command -v gh >/dev/null      || fail "GitHub CLI (gh) not found. Install with: brew install gh"
command -v python3 >/dev/null || fail "python3 not found."
gh auth status >/dev/null 2>&1 || fail "gh is not logged in. Run: gh auth login"

branch=$(git rev-parse --abbrev-ref HEAD)
[[ "$branch" == "main" ]] || fail "Not on main (on '$branch')."
[[ -z "$(git status --porcelain)" ]] || fail "Working tree is not clean. Commit or stash first."

echo "Fetching origin..."
git fetch --tags origin
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] \
  || fail "Local main differs from origin/main. Pull/push first."

# --- Determine new version ---------------------------------------------------
current=$(python3 -c 'import json;print(json.load(open("package.json"))["version"])')
IFS=. read -r major minor patch <<<"$current"

bump="${1:-}"
if [[ -z "$bump" ]]; then
  echo "Current version: $current"
  echo "  1) patch -> $major.$minor.$((patch + 1))"
  echo "  2) minor -> $major.$((minor + 1)).0"
  echo "  3) major -> $((major + 1)).0.0"
  read -r -p "Choose bump [1]: " choice
  case "${choice:-1}" in
    1) bump=patch ;; 2) bump=minor ;; 3) bump=major ;;
    *) fail "Invalid choice." ;;
  esac
fi

case "$bump" in
  patch) new="$major.$minor.$((patch + 1))" ;;
  minor) new="$major.$((minor + 1)).0" ;;
  major) new="$((major + 1)).0.0" ;;
  *) fail "Unknown bump '$bump' (use patch, minor or major)." ;;
esac
tag="v$new"

git rev-parse -q --verify "refs/tags/$tag" >/dev/null && fail "Tag $tag already exists."

read -r -p "Release $current -> $new ($tag)? [y/N] " ok
[[ "$ok" =~ ^[Yy]$ ]] || fail "Aborted."

# --- Bump, build, commit, tag, push -----------------------------------------
# Replace only the version field so the rest of package.json keeps its formatting.
python3 - "$new" <<'PY'
import re, sys, pathlib
p = pathlib.Path("package.json")
s, n = re.subn(r'("version"\s*:\s*")[^"]+(")', rf'\g<1>{sys.argv[1]}\g<2>', p.read_text(), count=1)
if n != 1:
    sys.exit("Could not find version in package.json")
p.write_text(s)
PY

vsix=$(python3 package.py)
[[ -f "$vsix" ]] || fail "Build did not produce $vsix"
echo "Built $vsix"

git add package.json
git commit -m "chore: release $tag"
git tag -a "$tag" -m "Release $tag"
git push origin main
git push origin "$tag"

# --- GitHub release ----------------------------------------------------------
gh release create "$tag" "$vsix" --title "$tag" --generate-notes

echo
echo "✅ Released $tag"
gh release view "$tag" --json url -q .url
