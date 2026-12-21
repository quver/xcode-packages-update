<div align="center">
  <img src="assets/logo.svg" width="80" alt="logo" />

# xcode-packages-update

[![Build](https://github.com/quver/xcode-packages-update/actions/workflows/test.yml/badge.svg)](https://github.com/quver/xcode-packages-update/actions/workflows/test.yml)
[![codecov](https://codecov.io/github/quver/xcode-packages-update/graph/badge.svg?token=90NQCWJ1ZQ)](https://codecov.io/github/quver/xcode-packages-update)
[![GitHub release](https://img.shields.io/github/v/release/quver/xcode-packages-update)](https://github.com/quver/xcode-packages-update/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![GitHub Marketplace](https://img.shields.io/badge/Marketplace-xcode--packages--update-blue?logo=github)](https://github.com/marketplace/actions/xcode-packages-update)

</div>

Update Swift Package Manager dependencies or validate the current pins with Xcode, check for newer stable Git tags, or inspect the current `Package.resolved` offline. Use a separate publishing job to open native PRs, request Dependabot updates or submit committed Swift packages to GitHub's dependency graph. All local modes can generate an **HTML dependency report** and a **CycloneDX SBOM**.

## Features

- Resolves all SPM packages and detects additions, removals, and version updates
- Outputs a human-readable summary suitable for PR descriptions
- **HTML report** — full dependency table with version diffs, repo links, type badge, and change status
- **CycloneDX 1.6 SBOM** — machine-readable bill of materials with proper PURL identifiers
- **Automatic HTML classification** — labels packages used only by test targets in the selected Xcode projects as Development

## Usage

For v6 features, pin the action to a reviewed commit that includes them. The [v5 release](https://github.com/quver/xcode-packages-update/releases/tag/v5.0.0) always runs an update. See [Migrate from v5 to v6](#migrate-from-v5-to-v6) before changing an existing workflow.

| Mode               | Ubuntu | macOS          | Purpose                                                                                  |
| ------------------ | ------ | -------------- | ---------------------------------------------------------------------------------------- |
| `report`           | Yes    | Yes            | Read existing pins offline and optionally write HTML and an SBOM.                        |
| `check`            | Yes    | Yes            | Query Git tags and preview changes without modifying the project.                        |
| `validate`         | No     | Xcode required | Verify the existing pins in an isolated copy.                                            |
| `update` (default) | No     | Xcode required | Resolve packages and optionally edit version requirements.                               |
| `publish`          | Yes    | Yes            | Submit the committed graph, request Dependabot updates or publish an Xcode-validated PR. |

### Check for newer releases without Xcode

Use `mode: check` on Linux or macOS with Git and a valid `Package.resolved`. The action reads the existing pins, queries their Git repositories and leaves the lockfile unchanged. Run this mode on trusted checkouts because repository addresses come from the lockfile.

```yaml
with:
  mode: check
  project_file: 'MyApp.xcodeproj'
  html_report_path: '${{ runner.temp }}/spm-report/deps.html'
```

For a workspace, use `workspace_file` and `scheme` in place of `project_file`. Report paths are optional. The action compares each pinned `state.version` numerically with the highest stable tag in the form `1.2.3` or `v1.2.3`. A newer tag may fall outside the project's version requirements. Use `update` to resolve dependencies with Xcode.

| Result                                                          | `updatesAvailable` | `checkComplete` |
| --------------------------------------------------------------- | ------------------ | --------------- |
| Newer tag found for at least one package, all packages checked  | `true`             | `true`          |
| Newer tag found for at least one package, some packages skipped | `true`             | `false`         |
| No newer tags found, all packages checked                       | `false`            | `true`          |
| No newer tags found, some packages skipped                      | `unknown`          | `false`         |

The Markdown `summary` lists newer tags and explains skipped packages. Branches, revisions, prereleases, unsupported sources, missing stable tags and failed Git lookups can leave the check incomplete. The action runs up to 128 lookups with at most eight in parallel, a 15-second timeout per lookup and a 30-second overall lookup budget. Results that exceed the Git output limits are discarded. Summaries longer than 64 KiB include an omitted-entry count. The HTML report lists all packages and the SBOM retains the pinned versions.

Git tag lookups in both `check` and `update` inherit only `PATH`, `HOME`, `XDG_CONFIG_HOME` and `SSH_AUTH_SOCK`. On self-hosted runners, configure proxies and SSH through Git or SSH configuration files. Environment overrides such as `GIT_SSH_COMMAND` are ignored.

#### Preview requirement changes

In `check` mode, set `update_strategy` to preview changes to direct Swift package requirements in `project.pbxproj` and `project.xcproj`. Both the Markdown summary and HTML report show the current pin and the proposed change or a reason for skipping it. The preview leaves the project, lockfile and SBOM versions unchanged.

```yaml
with:
  mode: check
  update_strategy: patch
  project_file: 'MyApp.xcodeproj'
  html_report_path: '${{ runner.temp }}/spm-report/preview.html'
```

For a pin at `1.2.3`, an `upToNextMajorVersion` minimum of `1.0.0` and stable tags `1.2.4`, `1.3.0` and `2.0.0`, the strategies give these results.

| `update_strategy`    | Selection                                                              | Proposed minimum |
| -------------------- | ---------------------------------------------------------------------- | ---------------- |
| `lockfile` (default) | Keep the existing release check and leave project requirements alone   | Unchanged        |
| `minimum`            | Use the current pin as a provisional minimum within the existing range | `1.2.3`          |
| `patch`              | Highest newer tag with the same major and minor                        | `1.2.4`          |
| `minor`              | Highest newer tag with the same major                                  | `1.3.0`          |
| `major`              | Highest newer tag, including a new major                               | `2.0.0`          |

An explicit upper bound always applies. For `1.0.0..<1.3.0`, even `major` proposes `1.2.4..<1.3.0`. The requirement kind stays the same. `minimum` preserves exact versions. The other previews can change an exact version or move a flexible minimum into a new release line allowed by the strategy.

The action considers every declaration for a shared pin. It skips inconsistent pins, branches, revisions and prereleases. Incomplete project discovery or ambiguous pin matches disable proposals. Transitive versions stay under the resolver's control. Use Xcode to verify the final resolution before adopting a proposal.

The latest tag, `updatesAvailable`, `checkComplete` and `check_result` continue to describe the full release check. The strategy leaves Dependabot's own update policy in effect.

#### Update requirements with Xcode

On macOS, use `mode: update` with an explicit strategy to edit direct package requirements. The default `lockfile` strategy leaves project files alone. Raising a minimum can exclude older releases. Preview the same strategy with `mode: check` first.

```yaml
with:
  mode: update
  update_strategy: minimum
  project_file: MyApp.xcodeproj
```

- `minimum` lets Xcode resolve the original constraints first. Each flexible minimum rises to the resolved version, even if the package was already pinned there. Exact versions stay fixed.
- `patch`, `minor` and `major` select stable Git tags as in the preview. If an eligible repository cannot be checked, the update fails. Xcode must resolve the selected versions. For example, a `patch` request from `1.2.3` fails if Xcode selects `1.3.0`.
- All projects sharing a direct package must agree on one version. The action changes only the relevant version values in `project.pbxproj` and `project.xcproj`. It keeps explicit upper bounds, branches, revisions and ignored requirements intact. Downgrading an existing stable pin, including a transitive pin, fails the update.

The action requires a complete, unambiguous set of declarations, an existing lockfile and the same [project layout as validation](#validate-pinned-versions-with-xcode). It stages changes in `RUNNER_TEMP` and checks the resulting files with automatic resolution disabled. When pins stay equivalent, Xcode must validate the original lockfile byte for byte. Only then does the action apply the changes to the checkout.

A failed write triggers rollback. The post step retries an interrupted recovery. Run the action in a dedicated checkout. If it detects conflicting edits, the action preserves the other writer's content and reports a recovery directory. Its `files.json` lists paths in order, starting at index zero. Compare each `N.before` backup with the working copy before recovering manually. Only files selected for replacement have an `N.after` copy.

Use both `requirementsChanged` and `dependenciesChanged` to decide whether to commit changes. A higher minimum alone sets only `requirementsChanged` to `true`. The Markdown summary lists requirement and pin changes separately.

### Limit release checks and updates

Both rules are optional. Use package identities from `Package.resolved` for `ignored_packages` and copy complete repository locations from the same file into `allowed_sources`. Include transitive packages.

```yaml
with:
  mode: update
  project_file: MyApp.xcodeproj
  ignored_packages: swift-numerics
  allowed_sources: |
    https://github.com/apple/swift-algorithms
    https://github.com/apple/swift-numerics
    https://github.com/apple/swift-numerics.git
```

- `ignored_packages` accepts comma- or newline-separated identities, ignoring case. Adding, removing or changing an ignored pin, even just its revision, blocks the entire update. Ignored packages stay in the HTML report and SBOM.
- `allowed_sources` accepts one Git location per line. Each must match exactly, including protocol, host, port, path, case and any `.git` suffix. List both spellings if Xcode uses both. SSH usernames are supported. Omit credentials, queries and fragments. Every pin in the proposed lockfile must use a listed source, including ignored and transitive pins.
- In `check`, the action skips ignored and unlisted packages before querying Git or proposing changes. Skipped packages make the check incomplete. The same filters apply to release lookups in the update report.

With either rule set, `update` resolves a temporary copy in `RUNNER_TEMP` and rejects source changes for existing package identities. Xcode must validate the proposed lockfile unchanged before the action replaces the original. This requires an existing lockfile and the same [project layout as validation](#validate-pinned-versions-with-xcode).

These rules apply to the action's Git lookups and proposed updates. They do not restrict network access by Xcode, Git redirects or local Git configuration. Configure Dependabot separately in `.github/dependabot.yml`.

### Open a native Swift package PR

Use `update_provider: native` to publish an Xcode-validated update without a second updater. A pin change or a requirement change is sufficient. An empty diff skips the PR.

Choose a protected default branch on GitHub.com and a trusted push, schedule or manual run. Pin both invocations to the same reviewed commit. Let only the macOS job run project tools. Pass the digest directly as a job output and download the artifact from that same run and attempt. Never accept either value from a pull request or a workflow input.

```yaml
name: Update Swift packages
on:
  workflow_dispatch:

permissions: {}

jobs:
  update:
    runs-on: macos-latest
    permissions:
      contents: read
    outputs:
      digest: ${{ steps.packages.outputs.native_proposal_sha256 }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.sha }}
          persist-credentials: false
      - uses: quver/xcode-packages-update@REVIEWED_COMMIT_SHA
        id: packages
        with:
          mode: update
          project_file: MyApp.xcodeproj
          update_strategy: minimum
          native_proposal_path: ${{ runner.temp }}/proposal.json
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: swift-proposal-${{ github.run_attempt }}
          path: ${{ runner.temp }}/proposal.json
          if-no-files-found: error
          retention-days: 1

  publish:
    needs: update
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: swift-proposal-${{ github.run_attempt }}
          path: ${{ runner.temp }}/input
      - uses: quver/xcode-packages-update@REVIEWED_COMMIT_SHA
        with:
          mode: publish
          update_provider: native
          project_file: MyApp.xcodeproj
          update_strategy: minimum
          native_proposal_path: ${{ runner.temp }}/input/proposal.json
          native_proposal_sha256: ${{ needs.update.outputs.digest }}
          github_token: ${{ github.token }}
```

- This example opts into raising minimum versions. Omit `update_strategy` in both jobs for lockfile-only changes. Repeat any `allowed_sources` and `ignored_packages` in the publish job. For a workspace, use the same `workspace_file` and shared `scheme` in both jobs.
- Enable [GitHub Actions pull request creation](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository) for `GITHUB_TOKEN`. PR runs can require approval. For automatic downstream CI, use a GitHub App installation token scoped to the same permissions. The action expects [verified bot commits](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification#signature-verification-for-bots).
- Export requires an existing committed lockfile and the [isolated validation layout](#validate-pinned-versions-with-xcode). The artifact includes the resolved lockfile, metadata paths and checksums. Treat it as repository data. The digest protects transfer only when it comes directly from a trusted job.
- The publisher checks the workflow context and base files at the triggering SHA, reapplies the policy, reconstructs the permitted version edits and compares the result with the validated snapshot. It accepts a complete Git tree and up to 64 regular, non-executable files totaling 32 MiB. No checkout is required.
- The action reuses a branch per lockfile and updates the open PR without force pushing. On a changed base or a conflicting update, inspect the branch and rerun both jobs on the current default branch. Retrying an identical update may create an unreferenced Git object to verify the bot, without adding a commit to the branch.
- Add `dependency_submission: true` and the trusted `check_result` from a separate check in the same run to submit the committed snapshot before the PR. A native PR alone needs no check job.

### Ask Dependabot to update Swift packages

Use `mode: publish` in a separate trusted job after `check`. The [Dependabot updates API](https://docs.github.com/en/rest/dependabot/updates) requires a matching `swift` entry in your repository's `.github/dependabot.yml`. Dependabot checks **every directory in that entry** and chooses versions using its own rules. A newer Git tag can be outside the allowed range. A completed job can have zero pull requests.

Use a protected default branch on GitHub.com and a `schedule`, `push` or `workflow_dispatch` event. Replace both action references below with the same reviewed commit SHA containing these modes. Store a fine-grained token scoped to this repository with **Contents: write** as the protected environment secret `DEPENDABOT_UPDATES_TOKEN`, or supply a GitHub App installation token with that permission. Keep the write token out of the checkout and check job.

```yaml
name: Check Swift packages
on:
  workflow_dispatch:

permissions: {}

jobs:
  check:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      result: ${{ steps.packages.outputs.check_result }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.sha }}
          persist-credentials: false
      - uses: quver/xcode-packages-update@REVIEWED_COMMIT_SHA
        id: packages
        with:
          mode: check
          project_file: MyApp.xcodeproj

  publish:
    needs: check
    runs-on: ubuntu-latest
    environment: dependency-updates
    steps:
      - uses: quver/xcode-packages-update@REVIEWED_COMMIT_SHA
        id: updates
        with:
          mode: publish
          update_provider: dependabot
          check_result: ${{ needs.check.outputs.result }}
          github_token: ${{ secrets.DEPENDABOT_UPDATES_TOKEN }}
          dependabot_directory: /
          dependabot_wait_seconds: 120
```

The example is manual so it can coexist with an existing Dependabot schedule. If you add a schedule to this workflow, coordinate it with the entry's schedule. For a multi-ecosystem group, use GitHub's [group endpoint](https://docs.github.com/en/rest/dependabot/updates#trigger-dependabot-version-updates-for-a-multi-ecosystem-group) separately.

The publish job needs no checkout. It compares the repository, ref, SHA, run ID and attempt with the upstream result. These checks cannot authenticate user-supplied JSON or verify what the other job checked out. Pass the output directly from the trusted check job as shown. Rerun both jobs together.

Only `updatesAvailable=true` triggers a Dependabot request. A partial match still produces a warning. A result of `false` or `unknown` skips Dependabot. The action submits once and never opens a fallback PR. By default it returns the first response. A positive wait budget enables polling. A polling failure, timeout or job error fails the step after exporting the last known job details. Check the job log before retrying an ambiguous request.

### Submit committed Swift packages to the GitHub dependency graph

In the trusted `publish` job above, replace the action's `with` block with the following to submit a snapshot without requesting an update. Use a protected token with **Contents: write** for this repository. For a workspace, replace `project_file` with `workspace_file`. Publishing needs no scheme or checkout.

```yaml
with:
  mode: publish
  dependency_submission: true
  project_file: MyApp.xcodeproj
  check_result: ${{ needs.check.outputs.result }}
  github_token: ${{ secrets.DEPENDABOT_UPDATES_TOKEN }}
```

The action reads the selected `Package.resolved` from the [Contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content) at the verified workflow commit. It ignores local changes and version proposals. Use the same repository-relative project or workspace path in both jobs. Run one submission per project. The normalized lockfile path keeps each project's snapshots together across runs and separates projects in a monorepo.

[Manual snapshots take precedence](https://docs.github.com/en/rest/dependency-graph/dependency-submission) over GitHub's other dependency discovery methods. The action withholds the entire snapshot if it cannot identify every pin with an unambiguous, versioned Swift PURL. This includes branch and revision pins, local and registry packages, conflicting entries and malformed lockfiles. The lockfile must fit the 16 MiB read limit and the 150,000-token metadata parser limit. The snapshot leaves scope and direct or transitive relationships unspecified. GitHub can use the submitted versions for known vulnerability alerts.

Add `update_provider: dependabot` to request both operations. The snapshot runs first, even when `updatesAvailable` is `false` or `unknown`. The `checkComplete` flag describes Git tag lookups only. An unsuccessful submission fails the step before any update request. If a later Dependabot request fails, the accepted snapshot remains published.

### Report on existing packages offline

Use `mode: report` on Linux or macOS with a checked-out project or workspace. This mode requires a valid `Package.resolved` and leaves it untouched. The action reads local files only and runs neither Xcode nor Git.

```yaml
with:
  mode: report
  project_file: 'MyApp.xcodeproj'
  html_report_path: '${{ runner.temp }}/spm-report/deps.html'
  sbom_path: '${{ runner.temp }}/spm-report/sbom.json'
```

For a workspace, replace `project_file` with `workspace_file` and `scheme`. Both report paths are optional. The action returns `dependenciesChanged=false` and a package count in `summary` even if you omit both paths. The offline HTML report shows pinned versions and package types. It omits release lookups, change comparisons and the graph inferred from cloned dependencies.

### Validate pinned versions with Xcode

Use `mode: validate` on macOS to check whether Xcode can resolve the selected project or workspace using the existing `Package.resolved`. Xcode may download pinned packages. The action skips release lookups.

```yaml
with:
  mode: validate
  workspace_file: 'MyApp.xcworkspace'
  scheme: 'MyApp'
```

For a project, use `project_file` alone. The action runs `xcodebuild -resolvePackageDependencies -disableAutomaticPackageResolution` on a temporary copy outside the checkout. The step fails if resolution fails or either lockfile changes, even by a single byte. Success returns `dependenciesChanged=false`, a package count in `summary` and any requested reports.

Validation copies only the lockfile, workspace metadata, selected shared scheme and project definitions (`project.pbxproj` or `project.xcproj`). Keep workspace references relative to the checkout and limit them to Xcode projects. Local packages, nested projects and external `.xcconfig` files are unsupported. The isolated copy excludes project-local SwiftPM configuration such as mirrors. Use a runner with `RUNNER_TEMP` outside the checkout.

## Existing v5 workflows

These lockfile-only examples use `@v5` on macOS. For v6, see the [migration guide](#migrate-from-v5-to-v6) and [native PR workflow](#open-a-native-swift-package-pr).

### With an Xcode project

```yaml
- name: Resolve dependencies
  id: resolution
  uses: quver/xcode-packages-update@v5
  with:
    project_file: 'MyApp.xcodeproj'
    html_report_path: '${{ runner.temp }}/spm-report/deps.html'
    sbom_path: '${{ runner.temp }}/spm-report/sbom.json'

- name: Upload dependency report
  if: steps.resolution.outcome == 'success'
  uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
  with:
    name: spm-report
    if-no-files-found: error
    path: |
      ${{ steps.resolution.outputs.html_report_path }}
      ${{ steps.resolution.outputs.sbom_path }}
```

### With an Xcode workspace

```yaml
- name: Resolve dependencies
  id: resolution
  uses: quver/xcode-packages-update@v5
  with:
    workspace_file: 'MyApp.xcworkspace'
    scheme: 'MyApp'
    html_report_path: '${{ runner.temp }}/spm-report/deps.html'
    sbom_path: '${{ runner.temp }}/spm-report/sbom.json'
```

> **Note:** The scheme must be marked as shared in Xcode — _Product → Scheme → Manage Schemes → check "Shared"_.

### Open a pull request with updated `Package.resolved`

Run this step in a dependency update job operating on a trusted branch. Give the job `contents: write` and `pull-requests: write` and set `add-paths` to the lockfile for the selected project or workspace.

```yaml
- name: Open pull request
  if: steps.resolution.outputs.dependenciesChanged == 'true'
  uses: peter-evans/create-pull-request@3ffccacd46053766916f087ce41d627c0b8cf2d1 # v8.1.3
  with:
    add-paths: 'MyApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved'
    branch: deps/spm-updates
    commit-message: 'deps: update SPM packages'
    title: 'deps: update SPM packages'
    body: ${{ steps.resolution.outputs.summary }}
```

### Full example with Trivy vulnerability scan

```yaml
jobs:
  spm-update:
    runs-on: macos-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Resolve and report dependencies
        id: spm
        uses: quver/xcode-packages-update@v5
        with:
          project_file: 'MyApp.xcodeproj'
          html_report_path: '${{ runner.temp }}/spm-report/deps.html'
          sbom_path: '${{ runner.temp }}/spm-report/sbom.json'

      - name: Scan SBOM with Trivy
        uses: aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0
        with:
          scan-type: sbom
          scan-ref: ${{ steps.spm.outputs.sbom_path }}
          severity: CRITICAL,HIGH
          exit-code: '0'
          format: table

      - name: Upload artifacts
        if: ${{ !cancelled() && steps.spm.outcome == 'success' }}
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: spm-report
          if-no-files-found: error
          path: |
            ${{ steps.spm.outputs.html_report_path }}
            ${{ steps.spm.outputs.sbom_path }}
```

## Migrate from v5 to v6

Keep your macOS runner and existing project or workspace inputs for a lockfile-only update. Replace `REVIEWED_COMMIT_SHA` with the full commit SHA you reviewed. This example spells out the v6 defaults.

```yaml
jobs:
  update:
    runs-on: macos-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: quver/xcode-packages-update@REVIEWED_COMMIT_SHA
        id: packages
        with:
          mode: update
          update_strategy: lockfile
          project_file: MyApp.xcodeproj
```

- **Read-only workflows.** Choose `mode: report` to inventory existing pins or `mode: check` to look for releases. Both can run on Ubuntu. Treat `updatesAvailable: unknown` or `checkComplete: false` as an incomplete check. Use `mode: validate` on macOS to verify a PR's pins.
- **Project edits.** Start with a [preview](#preview-requirement-changes) before enabling a strategy such as `minimum` in `update`. A higher minimum can exclude older releases even when the pinned version stays the same. If you have your own PR step, include the edited project files and use `if: steps.packages.outputs.dependenciesChanged == 'true' || steps.packages.outputs.requirementsChanged == 'true'`.
- **Permissions.** Keep `contents: read` for checkout and run local modes without a write token. Publishing is off by default. Give only a separate trusted `publish` job a token with `contents: write`. Native PRs also require `pull-requests: write`.
- **Scheduling.** Choose one updater per project. If you switch to native PRs, remove the old PR step and disable overlapping Dependabot version updates for that project. If you keep Dependabot, manage its schedule and rules in `dependabot.yml`. Dependency submission can run alongside either provider.

**Rollback.** Restore the previous workflow, including its macOS runner, permissions and pinned action SHA. For v5.0.0, use `quver/xcode-packages-update@50ecd7eb0bbc6b7da282da1c02f57c85168af0fa`. Remove v6-only jobs and inputs first. Switching a read-only step directly to v5 would run an update. Revert any unwanted project and lockfile changes together in a separate commit.

## Migrate from v4 to v5.0.0

Update the action reference from `quver/xcode-packages-update@v4` to `quver/xcode-packages-update@v5`.

### Project and report paths

- Keep the selected Xcode project or workspace, its lockfile, and referenced projects used for shared scheme discovery inside the checkout. Point `project_file` or `workspace_file` at the actual directory when your checkout contains a symbolic link to it.
- Write HTML and SBOM reports inside the checkout or `RUNNER_TEMP`. Upload the exact paths returned by the action after the report step succeeds.
- Treat `temporary_packages_dir_path` as a base path. The action creates and cleans up a separate directory with a unique suffix for each invocation.
- Repair or regenerate an invalid historical `Package.resolved` with Xcode before upgrading. v5 stops before resolution if it cannot validate an existing lockfile.

### Dependency changes and SBOM

- Keep using `dependenciesChanged` to decide whether to open a dependency update PR. It also becomes `true` when the source kind, repository, branch, or commit changes at the same release version. GitHub repository URLs are equivalent with or without the trailing `.git` suffix.
- Use `summary` as Markdown for the PR body. Its package names and versions are rendered as inline code, and long summaries include an omitted-changes count. For structured pin data, read `Package.resolved` directly.
- List development-only packages in `development_packages` to keep them excluded in the SBOM. All other components default to `required`. Swift components with a PURL use the repository name and namespace in `name` and `group`. Update SBOM readers to accept omitted `group`, `version` and `purl` fields. The resolved commit and branch are recorded separately when available.
- The HTML graph works offline and shows inferred relationships from the selected projects and resolved checkouts. Automatic Development labels are limited to dependencies identified in test targets of those Xcode projects.

```yaml
- name: Resolve dependencies
  id: resolution
  uses: quver/xcode-packages-update@v5
  with:
    project_file: 'MyApp.xcodeproj'
    html_report_path: '${{ runner.temp }}/spm-report/deps.html'
    sbom_path: '${{ runner.temp }}/spm-report/sbom.json'
    development_packages: |
      swift-snapshot-testing

- name: Print dependency changes
  env:
    SUMMARY: ${{ steps.resolution.outputs.summary }}
  run: printf '%s\n' "$SUMMARY"
```

Maintainers of this repository should also follow the [Release and Codecov environment setup](CONTRIBUTING.md#releasing).

## Inputs

Choose exactly one project or workspace for local modes, native PRs and dependency submission. For Dependabot alone, omit both paths. Only native workspace publication requires a shared scheme in `publish`.

| Input                         | Required                       | Default        | Description                                                                                                                                                                        |
| ----------------------------- | ------------------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                        | No                             | `update`       | `update` resolves with Xcode. `validate` verifies the pins with Xcode. `check` looks for newer stable Git tags. `report` reads the lockfile offline. `publish` submits via GitHub. |
| `project_file`                | Local, unless `workspace_file` | —              | Path to the `.xcodeproj` file. Mutually exclusive with `workspace_file`.                                                                                                           |
| `workspace_file`              | Local, unless `project_file`   | —              | Path to the `.xcworkspace` file. Mutually exclusive with `project_file`.                                                                                                           |
| `scheme`                      | Local or native workspace      | —              | Shared Xcode scheme. Required for local modes and native PRs with `workspace_file`.                                                                                                |
| `update_strategy`             | No                             | `lockfile`     | Preview (`check`) or apply (`update`) requirement changes with `minimum`, `patch`, `minor` or `major`.                                                                             |
| `ignored_packages`            | No                             | —              | Package identities to skip in Git lookups and keep unchanged in updates.                                                                                                           |
| `allowed_sources`             | No                             | —              | Exact Git locations for tag lookups and resolved pins, one per line.                                                                                                               |
| `temporary_packages_dir_path` | No                             | `.spm-tmp`     | Base path inside the checkout for cloned SwiftPM sources. Isolated updates use `RUNNER_TEMP`.                                                                                      |
| `html_report_path`            | No                             | —              | Output path for the HTML report, inside the checkout or `RUNNER_TEMP`.                                                                                                             |
| `sbom_path`                   | No                             | —              | Output path for the CycloneDX 1.6 SBOM, inside the checkout or `RUNNER_TEMP`.                                                                                                      |
| `development_packages`        | No                             | —              | Newline- or comma-separated list of package identities to treat as development-only. Overrides HTML classification and sets SBOM exclusions.                                       |
| `dependency_submission`       | No                             | `false`        | Submit a complete snapshot of the committed lockfile in publish mode.                                                                                                              |
| `native_proposal_path`        | Native                         | —              | Output JSON file for update or downloaded input file for native publish.                                                                                                           |
| `native_proposal_sha256`      | Native publish                 | —              | Digest from the corresponding update job.                                                                                                                                          |
| `update_provider`             | No                             | —              | Select `dependabot` or `native` in publish mode.                                                                                                                                   |
| `check_result`                | Publish only                   | —              | Required for Dependabot or dependency submission. Pass the check output from this run and attempt.                                                                                 |
| `github_token`                | For a GitHub API call          | —              | Contents write for publication, plus pull requests write for native updates.                                                                                                       |
| `dependabot_directory`        | No                             | `/`            | Directory covered by the Swift entry.                                                                                                                                              |
| `dependabot_target_branch`    | No                             | Default branch | Match the entry's target branch.                                                                                                                                                   |
| `dependabot_wait_seconds`     | No                             | `0`            | Poll for up to 600 seconds. Zero returns the first response.                                                                                                                       |

Project paths, lockfiles, shared schemes, and report destinations must use ordinary files or directories. Workspace scheme discovery covers referenced projects inside the checkout. Use separate report paths clear of Xcode configuration files, lockfiles and runner command files. The action creates report parent directories as needed.

## Outputs

| Output                    | Description                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `requirementsChanged`     | In update mode, `'true'` if any project declaration changed, otherwise `'false'`.                          |
| `native_proposal_path`    | Path to the exported proposal, when requested.                                                             |
| `native_proposal_sha256`  | SHA-256 digest of the exported proposal.                                                                   |
| `native_pull_request`     | Number of the created or updated PR.                                                                       |
| `native_pull_request_url` | URL of the created or updated PR.                                                                          |
| `dependenciesChanged`     | `'true'` for added, removed or changed pins in update mode. Always `'false'` outside update mode.          |
| `updatesAvailable`        | `'true'`, `'false'` or `'unknown'` for newer stable tags (check and publish modes)                         |
| `checkComplete`           | `'true'` if the action compared every pin with a stable tag, otherwise `'false'` (check and publish modes) |
| `summary`                 | Changes, release check results, package count or publication summary depending on mode                     |
| `html_report_path`        | Path to the generated HTML report (only set when `html_report_path` input is provided)                     |
| `sbom_path`               | Path to the generated CycloneDX SBOM (only set when `sbom_path` input is provided)                         |

### Publication outputs

| Output                     | Description                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `check_result`             | JSON from `check` containing both release flags and the GitHub workflow context           |
| `dependency_snapshot_id`   | ID returned by GitHub after accepting a dependency snapshot                               |
| `dependabot_outcome`       | Initial submission response, either `started` (201), `existing` (202) or `finished` (200) |
| `dependabot_job_id`        | Job identifier                                                                            |
| `dependabot_job_url`       | GitHub job link                                                                           |
| `dependabot_status`        | Last observed job status                                                                  |
| `dependabot_pull_requests` | JSON array of PR numbers                                                                  |
| `dependabot_errors`        | JSON array of sanitized job error codes. Unrecognized codes become `unknown_error`.       |

Each operation sets its own outputs only when requested. A skipped Dependabot request leaves its job outputs unset.

## HTML dependency report

When `html_report_path` is set, the action writes an HTML file with a full dependency table. Each row shows:

- **Package** — repository name, linked to the source URL
- **Version** — pinned version, shown as `old → new` for updated packages
- **Latest available** — highest stable tag found through Git (update and check modes)
- **Type** — `📦 App` or `🛠 Development` (see [Dev package classification](#dev-package-classification))
- **Change** — `✨ added`, `🗑 removed`, `⬆ updated`, or blank (update mode only)
- **Release check** — whether a newer tag is available or why a package was skipped (check mode)

Rows are colour-coded: green for added, yellow for updated, red with strikethrough for removed.

Update mode can embed a dependency graph that works offline. It shows inferred relationships from the selected project or workspace and the resolved checkouts. Some relationships may be unavailable. Report links use HTTP(S) addresses with credentials and sensitive URL fields removed.

## CycloneDX SBOM

When `sbom_path` is set, the action writes a [CycloneDX 1.6](https://cyclonedx.org/specification/overview/) JSON SBOM. Each component includes:

- `name` and optional `group` — repository name and namespace for Swift components with a PURL. Other components use the package identity from `Package.resolved` as their name.
- `version` — released package version, when present
- `purl` — Swift Package URL when the repository can be represented, with a version when available
- `scope` — `required` by default, or `excluded` for explicitly configured development packages
- `externalReferences` — VCS URL with authentication details removed
- Resolved commit and branch metadata, when available

The SBOM inventories SwiftPM lockfile pins. It can be consumed by CycloneDX tools such as [Trivy](https://trivy.dev/docs/latest/coverage/language/swift/) and OWASP Dependency-Track.

## Dev package classification

The action reads remote Swift package requirements from both `project.pbxproj` and the newer JSON `project.xcproj` inside each selected `.xcodeproj`. It leaves both formats untouched. If project discovery is incomplete or a requirement cannot be read or matched to one pin, the HTML report flags the gap and still lists the resolved packages.

The HTML report can identify packages linked only to test targets in the selected Xcode projects. Classification in the HTML report is an estimate based on project metadata. The SBOM requires an explicit list for exclusions.

### Manual override

Set `development_packages` to choose which packages the report labels Development and which components the SBOM marks `excluded`:

```yaml
- uses: quver/xcode-packages-update@v5
  with:
    project_file: 'MyApp.xcodeproj'
    html_report_path: 'artifacts/deps.html'
    sbom_path: 'artifacts/sbom.json'
    development_packages: |
      swift-snapshot-testing
      pactswift
      swiftlintplugins
```

Identities are matched case-insensitively against the `identity` field in `Package.resolved`.

## Example summary output

```
- removed: ` old-package `: ` 2.0.0 `
- added:   ` swift-snapshot-testing `: ` 1.18.9 `
- updated: ` firebase `: ` 11.12.0 ` → ` 11.13.0 `
- updated: ` example `: ` main+0123456 ` → ` main+0123456 ` (source kind changed)
```

## Reporting issues and feature requests

Found a bug or have an idea for improvement? Please [open an issue](../../issues/new/choose). For a bug, include the Xcode and action versions and the smallest excerpt needed to explain the issue. Replace private package details, repository URLs and local paths, and remove credentials before posting.

## License

[MIT](LICENSE)
