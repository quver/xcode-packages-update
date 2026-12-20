#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd "$(dirname "$0")/../scripts" && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GITHUB_REPOSITORY=example/action GITHUB_OUTPUT="$fixture/outputs"
export RELEASE_APP_SLUG=release-app ACTUAL_APP_SLUG=release-app RELEASE_BOT='release-app[bot]'
export RELEASE_VERSION=5.0.0 GH_FIXTURE="$fixture/api"
export PATH="$fixture/bin:$PATH"
mkdir "$fixture/bin" "$GH_FIXTURE"

cat > "$fixture/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail

case "$1 $2" in
    'auth setup-git') ;;
    'api --method')
        [[ ! -f "$GH_FIXTURE/pr" ]] && echo '[]' || cat "$GH_FIXTURE/pr"
        ;;
    'api --paginate')
        endpoint=${!#}
        case "$endpoint" in
            */commits/*/pulls) entry=${endpoint%/pulls}; entry=${entry##*/} ;;
            */issues/*/comments) entry=${endpoint%/comments}; entry="comments-${entry##*/}" ;;
            *) exit 2 ;;
        esac
        [[ ! -f "$GH_FIXTURE/$entry" ]] && echo '[[]]' || cat "$GH_FIXTURE/$entry"
        ;;
    'pr create')
        [[ ${GH_FAILURE:-} != create && ! -f "$GH_FIXTURE/pr" ]] || exit 1
        jq -cn --arg bot "$RELEASE_BOT" --arg repo "$GITHUB_REPOSITORY" '
          [{number: 1, draft: true, user: {type: "Bot", login: $bot}, head: {repo: {full_name: $repo}}}]
        ' > "$GH_FIXTURE/pr"
        echo 'https://github.com/example/action/pull/1'
        ;;
    'pr comment')
        [[ ${GH_FAILURE:-} != comment && ! -f "$GH_FIXTURE/comments-$3" ]] || exit 1
        jq -cn --arg bot "$RELEASE_BOT" --arg body "$5" \
            '[[{user:{login:$bot,type:"Bot"},$body}]]' > "$GH_FIXTURE/comments-$3"
        ;;
    'pr ready')
        jq -e '.[0].draft' "$GH_FIXTURE/pr" >/dev/null
        updated=$(jq '.[0].draft = false' "$GH_FIXTURE/pr")
        printf '%s\n' "$updated" > "$GH_FIXTURE/pr"
        ;;
    *) exit 2 ;;
esac
STUB
chmod +x "$fixture/bin/gh"

expect_failure() {
    if "$@"; then
        echo "Expected failure: $*" >&2
        exit 1
    fi
}

expect_error() {
    local message=$1 result
    shift
    if result=$("$@" 2>&1) || [[ "$result" != *"$message"* ]]; then
        printf 'Expected failure containing "%s". Got:\n%s\n' "$message" "$result" >&2
        exit 1
    fi
}

merge_response() {
    local sha=$1 head=$2 version=$3 pr=$4
    jq -cn --arg sha "$sha" --arg head "$head" --arg version "$version" --argjson number "$pr" \
        --arg repo "$GITHUB_REPOSITORY" --arg bot "$RELEASE_BOT" '
        [[{state:"closed", merged_at:"date", merge_commit_sha:$sha, $number,
          base:{ref:"main", repo:{full_name:$repo}},
          head:{ref:("release/v" + $version), sha:$head, repo:{full_name:$repo}},
          user:{type:"Bot", login:$bot}}]]
        ' > "$GH_FIXTURE/$sha"
}

git init -q --bare --initial-branch=main "$fixture/origin.git"
git init -q --initial-branch=main "$fixture/worktree"
cd "$fixture/worktree"
git config user.name 'Release Fixture'
git config user.email 'fixture@example.com'
git remote add origin "$fixture/origin.git"
echo '{"version":"4.0.10"}' > package.json
git add package.json
git commit -qm base
base=$(git rev-parse HEAD)
git push -q origin main

git switch -q --detach
echo '{"version":"5.0.0"}' > package.json
git commit -qam 'release: v5.0.0'
authorized=$(git rev-parse HEAD)
expect_error 'RELEASE_APP_SLUG must match' env ACTUAL_APP_SLUG=other-app bash "$scripts/open-release-pr.sh"
git push -q origin "$base:refs/heads/release/v5.0.0"
expect_error 'does not look like a prepared release' bash "$scripts/open-release-pr.sh"
git push -q origin :refs/heads/release/v5.0.0
printf '[{"number":1,"user":{"login":"maintainer","type":"User"}}]\n' > "$GH_FIXTURE/pr"
expect_error 'does not belong to the Release App' bash "$scripts/open-release-pr.sh"
rm "$GH_FIXTURE/pr"
expect_failure env GH_FAILURE=create bash "$scripts/open-release-pr.sh"
GIT_COMMITTER_DATE=2020-01-01T00:00:00Z git commit -q --amend --no-edit
retry=$(git rev-parse HEAD)
[[ "$retry" != "$authorized" ]]
expect_failure env GH_FAILURE=comment bash "$scripts/open-release-pr.sh"
bash "$scripts/open-release-pr.sh"
bash "$scripts/open-release-pr.sh"
[[ "$(git ls-remote origin refs/heads/release/v5.0.0 | cut -f 1)" == "$authorized" ]]
jq -e --arg body "Release request 5.0.0 $authorized" '.[0][0].body == $body' "$GH_FIXTURE/comments-1" >/dev/null

git switch -q main
echo update > changelog
git add changelog
git commit -qm 'docs: update main'
git push -q origin main
git switch -q -c release-fixture "$authorized"
git merge -q --no-edit main
updated_head=$(git rev-parse HEAD)
git push -q origin "$updated_head:refs/heads/release/v5.0.0"
git switch -q --detach "$retry"
expect_error 'already includes newer main history' bash "$scripts/open-release-pr.sh"
[[ "$(git ls-remote origin refs/heads/release/v5.0.0 | cut -f 1)" == "$updated_head" ]]

git switch -q main
git merge -q --no-ff --no-edit release-fixture
merge=$(git rev-parse HEAD)
merge_response "$merge" "$updated_head" 5.0.0 1

git switch -q -c release-fixture-next
echo '{"version":"5.0.1"}' > package.json
git commit -qam 'release: v5.0.1'
next_head=$(git rev-parse HEAD)
git switch -q main
git merge -q --no-ff --no-edit release-fixture-next
next_merge=$(git rev-parse HEAD)
merge_response "$next_merge" "$next_head" 5.0.1 2
gh pr comment 2 --body "Release request 5.0.1 $next_head"

git commit -q --allow-empty -m 'docs: ordinary commit after releases'
export GITHUB_SHA
GITHUB_SHA=$(git rev-parse HEAD)
: > "$GITHUB_OUTPUT"
GITHUB_EVENT_NAME=push PUSH_BEFORE="$base" bash "$scripts/find-releases.sh"
jq -e --arg sha "$merge" --arg next "$next_merge" '
    .include == [{$sha, version:"5.0.0", authorized:true}, {sha:$next, version:"5.0.1", authorized:true}]
' < <(cut -d '=' -f 2- "$GITHUB_OUTPUT") >/dev/null

: > "$GITHUB_OUTPUT"
GITHUB_EVENT_NAME=push PUSH_BEFORE=0000000000000000000000000000000000000000 bash "$scripts/find-releases.sh"
jq -e --arg sha "$merge" --arg next "$next_merge" '
    [.include[].sha] == [$sha, $next]
' < <(cut -d '=' -f 2- "$GITHUB_OUTPUT") >/dev/null

: > "$GITHUB_OUTPUT"
GITHUB_EVENT_NAME=workflow_dispatch RECOVERY_SHA="$merge" bash "$scripts/find-releases.sh"
jq -e --arg sha "$merge" '.include == [{$sha, version:"5.0.0", authorized:true}]' \
    < <(cut -d '=' -f 2- "$GITHUB_OUTPUT") >/dev/null
expect_error 'full merge SHA' env GITHUB_EVENT_NAME=workflow_dispatch RECOVERY_SHA=main bash "$scripts/find-releases.sh"
expect_error 'requested commit is not on main' env GITHUB_EVENT_NAME=workflow_dispatch RECOVERY_SHA="$retry" \
    bash "$scripts/find-releases.sh"
expect_error 'No authorized release PR' env GITHUB_EVENT_NAME=workflow_dispatch RECOVERY_SHA="$GITHUB_SHA" \
    bash "$scripts/find-releases.sh"
expect_error 'Invalid push base SHA' env GITHUB_EVENT_NAME=push PUSH_BEFORE=main bash "$scripts/find-releases.sh"
expect_error 'rewritten push to main' env GITHUB_EVENT_NAME=push PUSH_BEFORE="$retry" bash "$scripts/find-releases.sh"

: > "$GITHUB_OUTPUT"
GITHUB_EVENT_NAME=push PUSH_BEFORE="$next_merge" bash "$scripts/find-releases.sh"
[[ ! -s "$GITHUB_OUTPUT" ]]

merge_response "$merge" "$retry" 5.0.0 1
GITHUB_EVENT_NAME=push PUSH_BEFORE="$base" bash "$scripts/find-releases.sh"
jq -e '[.include[].authorized] == [false, true]' < <(cut -d '=' -f 2- "$GITHUB_OUTPUT") >/dev/null
expect_error 'does not match an authorized release head' env GITHUB_EVENT_NAME=workflow_dispatch RECOVERY_SHA="$merge" \
    bash "$scripts/find-releases.sh"

merge_response "$merge" "$updated_head" 05.0.0 1
expect_error 'Invalid release branch version' env GITHUB_EVENT_NAME=workflow_dispatch RECOVERY_SHA="$merge" \
    bash "$scripts/find-releases.sh"
merge_response "$merge" "$updated_head" 5.0.0 0
expect_error 'Invalid release PR metadata' env GITHUB_EVENT_NAME=workflow_dispatch RECOVERY_SHA="$merge" \
    bash "$scripts/find-releases.sh"

git switch -q --detach "$merge^1"
git merge --squash --quiet "$updated_head"
git commit -qm 'release: v5.0.0 (squash fixture)'
squashed=$(git rev-parse HEAD)
git push -q origin "$squashed:refs/heads/publish-fixture"
merge_response "$squashed" "$updated_head" 5.0.0 3
cp "$GH_FIXTURE/comments-1" "$GH_FIXTURE/comments-3"
git clone -q --no-local --no-tags --single-branch --branch publish-fixture "$fixture/origin.git" "$fixture/publish"
(
    cd "$fixture/publish"
    expect_failure git cat-file -e "$updated_head^{commit}" 2>/dev/null
    export GITHUB_EVENT_NAME=workflow_dispatch GITHUB_SHA="$squashed" RECOVERY_SHA="$squashed"
    expect_error 'does not match an authorized release head' bash "$scripts/find-releases.sh"
    git -C "$fixture/worktree" push -q origin "$updated_head:refs/pull/3/head"
    : > "$GITHUB_OUTPUT"
    bash "$scripts/find-releases.sh"
    jq -e --arg sha "$squashed" '.include == [{$sha, version:"5.0.0", authorized:true}]' \
        < <(cut -d '=' -f 2- "$GITHUB_OUTPUT") >/dev/null
)

expect_tag() {
    local actual
    actual=$(git -C "$fixture/origin.git" rev-parse --verify "refs/tags/$1")
    if [[ "$actual" != "$2" ]]; then
        echo "Expected $1 to point to $2, got $actual" >&2
        exit 1
    fi
}

tags="$scripts/release-tags.sh"
export VERSION=5.2.0 RELEASE_SHA="$next_merge"
expect_error 'Invalid release version' env VERSION=5.02.0 bash "$tags" publish
expect_error 'Invalid release SHA' env RELEASE_SHA=HEAD bash "$tags" publish
bash "$tags" publish
bash "$tags" publish
expect_error 'already points to a different commit' env RELEASE_SHA="$merge" bash "$tags" publish
expect_error 'does not match the release SHA' env RELEASE_SHA="$merge" bash "$tags" promote
expect_tag v5.2.0 "$next_merge"
bash "$tags" promote
bash "$tags" promote
expect_tag v5 "$next_merge"
expect_tag v5.2 "$next_merge"

# A newer patch in an older minor line only moves that minor's alias.
git push -q origin "$base:refs/tags/v5.1.9" "$base:refs/tags/v5.1" "$base:refs/tags/v5.1.11-rc"
export VERSION=5.1.10 RELEASE_SHA="$merge"
bash "$tags" publish
expect_tag v5.1 "$base"
bash "$tags" promote
expect_tag v5.1.10 "$merge"
expect_tag v5.1 "$merge"
expect_tag v5 "$next_merge"

# Publish v5.3.0 after the first ls-remote but before the push advertises refs.
# The stale lease on v5 must reject both updates, including v5.2.
export VERSION=5.2.1 RELEASE_SHA="$squashed"
bash "$tags" publish
cat > "$fixture/bin/race-receive-pack" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if git -C "$1" show-ref --verify --quiet refs/tags/v5.3.0; then
    git -C "$1" rev-parse refs/tags/v5.2 > "$GH_FIXTURE/before-retry"
else
    git -C "$1" update-ref refs/tags/v5.3.0 "$RACING_SHA"
    git -C "$1" update-ref refs/tags/v5 "$RACING_SHA"
fi
exec git receive-pack "$@"
STUB
chmod +x "$fixture/bin/race-receive-pack"
git config remote.origin.receivepack race-receive-pack
RACING_SHA="$base" bash "$tags" promote
[[ "$(cat "$GH_FIXTURE/before-retry")" == "$next_merge" ]]
expect_tag v5.2 "$squashed"
expect_tag v5 "$base"
expect_tag v5.3.0 "$base"

echo 'Release workflow checks passed.'
