#!/usr/bin/env bash
# Merges the newest upstream Postiz release into a local `upstream-merge/<tag>` branch cut from
# nullspool, for the upstream-autopilot workflow. Writes tag, branch and status (current, young,
# exists, conflict, merged) plus conflicts and workflow_changes to $GITHUB_OUTPUT.
#
# A release must be MIN_AGE_DAYS old (7, Suf's rule for new versions) unless TAG names it.
# Runs locally too: `TAG=v2.28.0 .github/scripts/upstream-merge.sh` merges and prints the outputs.
set -euo pipefail

UPSTREAM=${UPSTREAM:-https://github.com/gitroomhq/postiz-app.git}
MIN_AGE_DAYS=${MIN_AGE_DAYS:-7}
BASE=${BASE:-origin/nullspool}
TAG=${TAG:-}
OUT=${GITHUB_OUTPUT:-/dev/stdout}
# Upstream workflows the fork deletes: the scheduled ones need upstream's secrets (PR #8), and the
# release ones publish upstream's images and releases. When upstream edits one, git reports a
# modify/delete conflict, which this script settles by keeping the file deleted.
DROP=(
  .github/workflows/stale.yml
  .github/workflows/staging-conflicts.yml
  .github/workflows/build-containers.yml
  .github/workflows/release-from-tag.yml
)

drop_files() {
  for f in "${DROP[@]}"; do
    if [[ -e "$f" ]] || git ls-files --error-unmatch "$f" > /dev/null 2>&1; then
      git rm --quiet --force "$f"
    fi
  done
}

out() { echo "$1=$2" >> "$OUT"; }
out_list() { { echo "$1<<__END__"; echo "$2"; echo "__END__"; } >> "$OUT"; }

# A namespace of their own, so upstream tags never mix with the fork's -nullspool tags.
git fetch --quiet --no-tags --force --prune "$UPSTREAM" '+refs/tags/v*:refs/upstream-tags/v*'

if [[ -z "$TAG" ]]; then
  cutoff=$(( $(date +%s) - MIN_AGE_DAYS * 86400 ))
  # creatordate is the tagger date of an annotated tag, else the commit date.
  TAG=$(git for-each-ref --format='%(refname:lstrip=2) %(creatordate:unix)' refs/upstream-tags \
    | awk -v cutoff="$cutoff" '$1 ~ /^v[0-9]+\.[0-9]+\.[0-9]+$/ && $2 <= cutoff { print $1 }' \
    | sort -V | tail -n 1)
  newest=$(git for-each-ref --format='%(refname:lstrip=2)' refs/upstream-tags \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1)
  if [[ "$newest" != "$TAG" ]]; then
    echo "Upstream $newest is younger than $MIN_AGE_DAYS days; it waits for a later run."
  fi
fi
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "No upstream release tag to merge (got '$TAG')"; exit 1; }
git rev-parse --quiet --verify "refs/upstream-tags/$TAG" > /dev/null || { echo "Upstream has no tag $TAG"; exit 1; }

BRANCH="upstream-merge/$TAG"
out tag "$TAG"
out branch "$BRANCH"

if git merge-base --is-ancestor "refs/upstream-tags/$TAG" "$BASE"; then
  echo "nullspool already contains upstream $TAG."
  out status current
  exit 0
fi

# A branch from an earlier run means a PR was already opened (or closed on purpose) for this tag.
if git ls-remote --exit-code --heads origin "$BRANCH" > /dev/null; then
  echo "Branch $BRANCH already exists; not merging $TAG again."
  out status exists
  exit 0
fi

git checkout --quiet -B "$BRANCH" "$BASE"
if ! git merge --no-ff --no-edit -m "Merge upstream $TAG into nullspool" "refs/upstream-tags/$TAG"; then
  drop_files
  conflicts=$(git diff --name-only --diff-filter=U)
  if [[ -z "$conflicts" ]]; then
    git commit --quiet --no-edit
  fi
fi
if git rev-parse --quiet --verify MERGE_HEAD > /dev/null; then
  git merge --abort
  echo "Merging $TAG conflicts in:"
  echo "$conflicts"
  out status conflict
  out_list conflicts "$conflicts"
  exit 0
fi

# A clean merge can still bring a dropped workflow back, when upstream adds it anew.
drop_files
if ! git diff --cached --quiet; then
  git commit --quiet --amend --no-edit
fi

out status merged
out_list workflow_changes "$(git diff --name-only "$BASE" HEAD -- .github/workflows)"
echo "Merged upstream $TAG into $BRANCH."
