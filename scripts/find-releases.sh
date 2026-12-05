#!/usr/bin/env bash
set -euo pipefail

fail() {
    echo "::error::$1" >&2
    exit 1
}

# An updated release head is equivalent to an authorized head only if each new
# commit is a clean merge of history already on main before the release merged.
authorized_head() {
    local head=$1 authorized=$2 main_parent=$3 pr_number=$4 parents previous base extra tree
    if grep -Fxq "$head" <<< "$authorized"; then
        return 0
    fi
    [[ -n "$authorized" ]] || return 1
    if ! git cat-file -e "$head^{commit}" 2>/dev/null; then
        git fetch --no-tags origin "refs/pull/$pr_number/head" || return 1
    fi
    while ! grep -Fxq "$head" <<< "$authorized"; do
        parents=$(git show --no-patch --format=%P "$head") || return 1
        read -r previous base extra <<< "$parents"
        [[ -n "$base" && -z "$extra" ]] || return 1
        git merge-base --is-ancestor "$base" "$main_parent" || return 1
        tree=$(git merge-tree --write-tree "$previous" "$base") || return 1
        [[ "$(git rev-parse "$head^{tree}")" == "$tree" ]] || return 1
        head=$previous
    done
}

if [[ "$GITHUB_EVENT_NAME" == workflow_dispatch ]]; then
    [[ "$RECOVERY_SHA" =~ ^[0-9a-f]{40}$ ]] || fail 'Enter the full merge SHA of the release PR.'
    git merge-base --is-ancestor "$RECOVERY_SHA" "$GITHUB_SHA" || fail 'The requested commit is not on main.'
    commits=$RECOVERY_SHA
else
    [[ "$PUSH_BEFORE" =~ ^[0-9a-f]{40}$ ]] || fail 'Invalid push base SHA.'
    if [[ "$PUSH_BEFORE" == 0000000000000000000000000000000000000000 ]]; then
        commits=$(git rev-list --first-parent --reverse "$GITHUB_SHA")
    else
        git merge-base --is-ancestor "$PUSH_BEFORE" "$GITHUB_SHA" ||
            fail 'Cannot verify a rewritten push to main. Run Publish with the release merge SHA.'
        commits=$(git rev-list --first-parent --reverse "$PUSH_BEFORE..$GITHUB_SHA")
    fi
fi

releases=()
while IFS= read -r sha; do
    [[ -n "$sha" ]] || continue
    # This REST API version includes merge_commit_sha in the pull request response.
    pr=$(gh api --paginate --slurp -H 'X-GitHub-Api-Version: 2022-11-28' \
        "repos/$GITHUB_REPOSITORY/commits/$sha/pulls" | \
        jq -c --arg sha "$sha" --arg repo "$GITHUB_REPOSITORY" --arg bot "$RELEASE_BOT" '
          first(.[][] | select(
            .state == "closed" and .merged_at != null and .merge_commit_sha == $sha and
            .base.ref == "main" and .base.repo.full_name == $repo and
            .head.repo.full_name == $repo and ((.head.ref // "") | startswith("release/v")) and
            .user.type == "Bot" and .user.login == $bot
          )) // empty')
    [[ -n "$pr" ]] || continue

    branch=$(jq -er '.head.ref' <<< "$pr")
    head=$(jq -er '.head.sha' <<< "$pr")
    pr_number=$(jq -er '.number' <<< "$pr")
    version=${branch#release/v}
    [[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail 'Invalid release branch version.'
    [[ "$head" =~ ^[0-9a-f]{40}$ && "$pr_number" =~ ^[1-9][0-9]*$ ]] || fail 'Invalid release PR metadata.'
    authorized=$(gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/issues/$pr_number/comments" | \
        jq -r --arg bot "$RELEASE_BOT" --arg prefix "Release request $version " '
          .[][] | select(.user.login == $bot and .user.type == "Bot")
          | .body | select(startswith($prefix)) | ltrimstr($prefix) | select(test("^[0-9a-f]{40}$"))')
    verified=false
    if authorized_head "$head" "$authorized" "$sha^" "$pr_number"; then
        verified=true
    elif [[ "$GITHUB_EVENT_NAME" == workflow_dispatch ]]; then
        fail "Release PR #$pr_number does not match an authorized release head."
    fi
    releases+=("$(jq -cn --arg sha "$sha" --arg version "$version" --argjson authorized "$verified" '{$sha, $version, $authorized}')")
done <<< "$commits"

if ((${#releases[@]} == 0)); then
    [[ "$GITHUB_EVENT_NAME" != workflow_dispatch ]] || fail 'No authorized release PR was merged at the requested SHA.'
    echo 'No Release App pull request was merged in this push.'
    exit 0
fi
matrix=$(printf '%s\n' "${releases[@]}" | jq -cs '{include: .}')
printf 'matrix=%s\n' "$matrix" >> "$GITHUB_OUTPUT"
