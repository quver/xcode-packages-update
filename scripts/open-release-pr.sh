#!/usr/bin/env bash
set -euo pipefail

fail() {
    echo "::error::$1" >&2
    exit 1
}

prepared_release_commit() {
    local tip=$1 parent=$2
    [[ "$parent" =~ ^[0-9a-f]{40}$ ]] &&
        [[ "$(git show --no-patch --format=%s "$tip")" == "release: v$RELEASE_VERSION" ]] &&
        git diff --quiet "$parent" "$tip" -- . \
            ':(exclude,literal)package.json' ':(exclude,literal)package-lock.json' \
            ':(exclude,literal)dist/main/index.cjs' ':(exclude,literal)dist/post/index.cjs' &&
        git show "$tip:package.json" | jq -e --arg version "$RELEASE_VERSION" '.version == $version' >/dev/null
}

[[ -n "$RELEASE_APP_SLUG" && "$ACTUAL_APP_SLUG" == "$RELEASE_APP_SLUG" ]] ||
    fail 'RELEASE_APP_SLUG must match the configured release App.'
bot="${RELEASE_APP_SLUG}[bot]"
commit=$(git rev-parse HEAD)
base=$(git rev-parse HEAD^)
branch="release/v$RELEASE_VERSION"
ref="refs/heads/$branch"

pulls=$(gh api --method GET "repos/$GITHUB_REPOSITORY/pulls" \
    -f state=open -f base=main -f head="${GITHUB_REPOSITORY%%/*}:$branch")
jq -e --arg bot "$bot" --arg repo "$GITHUB_REPOSITORY" '
    length <= 1 and all(.[]; .user.login == $bot and .user.type == "Bot" and .head.repo.full_name == $repo)
' <<< "$pulls" >/dev/null || fail "An existing pull request for $branch does not belong to the Release App."
pr=$(jq -r '.[0].number // empty' <<< "$pulls")
draft=$(jq -r '.[0].draft // false' <<< "$pulls")

gh auth setup-git
remote=$(git ls-remote --refs origin "$ref")
existing=
parents=
if [[ -n "$remote" ]]; then
    tracking_ref="refs/remotes/origin/$branch"
    git fetch --no-tags origin "+$ref:$tracking_ref" '+refs/heads/main:refs/remotes/origin/main'
    existing=$(git rev-parse "$tracking_ref")
    existing_base=$(git merge-base "$existing" refs/remotes/origin/main)
    git merge-base --is-ancestor "$existing_base" "$base" ||
        fail "Release branch $branch already includes newer main history. Start a new Release run."
    parents=$(git show --no-patch --format=%P "$existing")
    # A previous attempt may have pushed its release commit before opening a PR.
    if [[ -z "$pr" ]] && { [[ "$parents" != "$existing_base" ]] || ! prepared_release_commit "$existing" "$parents"; }; then
        fail "Existing branch $branch does not look like a prepared release."
    fi
fi

if [[ "$parents" == "$base" && "$(git rev-parse "$existing^{tree}")" == "$(git rev-parse "$commit^{tree}")" ]]; then
    commit=$existing
else
    git push --force-with-lease="$ref:$existing" origin "$commit:$ref"
fi

if [[ -z "$pr" ]]; then
    pr=$(gh pr create --draft \
        --title "release: v$RELEASE_VERSION" \
        --body "Automated release PR for v$RELEASE_VERSION. Merge to publish." \
        --base main --head "$branch")
    pr=${pr##*/}
    draft=true
fi
[[ "$pr" =~ ^[1-9][0-9]*$ ]] || fail 'Invalid release PR number.'

remote=$(git ls-remote --refs origin "$ref")
[[ "$remote" == "$commit"$'\t'"$ref" ]] || fail "Release branch $branch moved. Run Release again."
request="Release request $RELEASE_VERSION $commit"
comments=$(gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/issues/$pr/comments")
if ! jq -e --arg login "$bot" --arg body "$request" \
    'any(.[][]; .user.login == $login and .user.type == "Bot" and .body == $body)' <<< "$comments" >/dev/null; then
    gh pr comment "$pr" --body "$request"
fi
if [[ "$draft" == true ]]; then
    gh pr ready "$pr"
fi
