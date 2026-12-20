#!/usr/bin/env bash
set -euo pipefail

fail() {
    echo "::error::$1" >&2
    exit 1
}

number='(0|[1-9][0-9]*)'
version_pattern="${number}[.]${number}[.]$number"
[[ "$VERSION" =~ ^$version_pattern$ ]] || fail 'Invalid release version.'
[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]] || fail 'Invalid release SHA.'
version_ref="refs/tags/v$VERSION"
expected="$RELEASE_SHA"$'\t'"$version_ref"

publish_version() {
    local existing
    existing=$(git ls-remote --refs origin "$version_ref")
    if [[ -z "$existing" ]]; then
        git push origin "$RELEASE_SHA:$version_ref"
    elif [[ "$existing" != "$expected" ]]; then
        fail 'This release version already points to a different commit.'
    fi
}

promote_aliases() {
    local major=${VERSION%%.*} minor=${VERSION%.*}
    local attempt refs versions ref newest current
    local -a leases updates
    for attempt in 1 2 3; do
        # Re-read tags on every attempt. A newer release may have taken an alias.
        refs=$(git ls-remote --refs --tags origin "refs/tags/v$major" "refs/tags/v$major.*")
        grep -Fxq "$expected" <<< "$refs" || fail 'The version tag does not match the release SHA.'
        versions=$(awk -v pattern="^refs/tags/v$version_pattern$" '$2 ~ pattern {print $2}' <<< "$refs" | sort -Vr)
        leases=()
        updates=()
        for ref in "refs/tags/v$major" "refs/tags/v$minor"; do
            newest=$(awk -v prefix="$ref." 'index($0, prefix) == 1 {print; exit}' <<< "$versions")
            [[ "$newest" == "$version_ref" ]] || continue

            current=$(awk -v ref="$ref" '$2 == ref {print $1}' <<< "$refs")
            if [[ "$current" != "$RELEASE_SHA" ]]; then
                leases+=("--force-with-lease=$ref:$current")
                updates+=("$RELEASE_SHA:$ref")
            fi
        done
        if ((${#updates[@]} == 0)); then
            return 0
        fi
        if git push --atomic "${leases[@]}" origin "${updates[@]}"; then
            return 0
        fi
        echo "Failed promotion attempt $attempt"
    done
    return 1
}

case "${1:-}" in
    publish) publish_version ;;
    promote) promote_aliases ;;
    *) fail 'Expected publish or promote.' ;;
esac
