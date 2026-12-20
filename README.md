<div align="center">
  <img src="assets/logo.svg" width="80" alt="logo" />

# xcode-packages-update

[![Build](https://github.com/quver/xcode-packages-update/actions/workflows/test.yml/badge.svg)](https://github.com/quver/xcode-packages-update/actions/workflows/test.yml)
[![codecov](https://codecov.io/github/quver/xcode-packages-update/graph/badge.svg?token=90NQCWJ1ZQ)](https://codecov.io/github/quver/xcode-packages-update)
[![GitHub release](https://img.shields.io/github/v/release/quver/xcode-packages-update)](https://github.com/quver/xcode-packages-update/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![GitHub Marketplace](https://img.shields.io/badge/Marketplace-xcode--packages--update-blue?logo=github)](https://github.com/marketplace/actions/xcode-packages-update)

</div>

Update Swift Package Manager dependencies or validate the current pins with Xcode, check for newer stable Git tags, or inspect the current `Package.resolved` offline. All modes can generate an **HTML dependency report** and a **CycloneDX SBOM**.

## Features

- Resolves all SPM packages and detects additions, removals, and version updates
- Outputs a human-readable summary suitable for PR descriptions
- **HTML report** — full dependency table with version diffs, repo links, type badge, and change status
- **CycloneDX 1.6 SBOM** — machine-readable bill of materials with proper PURL identifiers
- **Automatic HTML classification** — labels packages used only by test targets in the selected Xcode projects as Development

## Usage

By default, `mode: update` runs Xcode on macOS and reports changes. The update examples use v5. For existing v4 workflows, see [the migration guide](#migrate-from-v4-to-v500).

The development version adds `check`, `report` and `validate`. Pin the action to a commit that includes the mode you need. The published v5 action always runs an update.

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

## Migrate from v4 to v5.0.0

After v5.0.0 is published, update the action reference from `quver/xcode-packages-update@v4` to `quver/xcode-packages-update@v5`.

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

| Input                         | Required                      | Default    | Description                                                                                                                                          |
| ----------------------------- | ----------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                        | No                            | `update`   | `update` resolves with Xcode. `validate` verifies the pins with Xcode. `check` looks for newer stable Git tags. `report` reads the lockfile offline. |
| `project_file`                | Yes (if no `workspace_file`)  | —          | Path to the `.xcodeproj` file. Mutually exclusive with `workspace_file`.                                                                             |
| `workspace_file`              | Yes (if no `project_file`)    | —          | Path to the `.xcworkspace` file. Mutually exclusive with `project_file`.                                                                             |
| `scheme`                      | Yes (if `workspace_file` set) | —          | Xcode scheme to use. Required with `workspace_file`. Must be a shared scheme.                                                                        |
| `temporary_packages_dir_path` | No                            | `.spm-tmp` | Base path inside the checkout for a fresh directory for cloned SwiftPM sources in update mode.                                                       |
| `html_report_path`            | No                            | —          | Output path for the HTML report, inside the checkout or `RUNNER_TEMP`.                                                                               |
| `sbom_path`                   | No                            | —          | Output path for the CycloneDX 1.6 SBOM, inside the checkout or `RUNNER_TEMP`.                                                                        |
| `development_packages`        | No                            | —          | Newline- or comma-separated list of package identities to treat as development-only. Overrides HTML classification and sets SBOM exclusions.         |

Project paths, lockfiles, shared schemes, and report destinations must use ordinary files or directories. Workspace scheme discovery covers referenced projects inside the checkout. Use separate report paths clear of Xcode configuration files, lockfiles and runner command files. The action creates report parent directories as needed.

## Outputs

| Output                | Description                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `dependenciesChanged` | `'true'` for added, removed or changed pins in update mode. Always `'false'` in check, report and validate modes.     |
| `updatesAvailable`    | `'true'`, `'false'` or `'unknown'` for newer stable tags (check mode only)                                            |
| `checkComplete`       | `'true'` if the action compared every pin with a stable tag, otherwise `'false'` (check mode only)                    |
| `summary`             | Changes in update mode, newer tags and skipped packages in check mode or a package count in report and validate modes |
| `html_report_path`    | Path to the generated HTML report (only set when `html_report_path` input is provided)                                |
| `sbom_path`           | Path to the generated CycloneDX SBOM (only set when `sbom_path` input is provided)                                    |

## HTML dependency report

When `html_report_path` is set, the action writes an HTML file with a full dependency table. Each row shows:

- **Package** — repository name, linked to the source URL
- **Version** — pinned version, shown as `old → new` for updated packages
- **Latest available** — highest stable tag found through Git (update and check modes)
- **Type** — `📦 App` or `🛠 Development` (see [Dev package classification](#dev-package-classification))
- **Change** — `✨ added`, `🗑 removed`, `⬆ updated`, or blank (update mode only)
- **Release check** — whether a newer tag is available or why a package was skipped (check mode only)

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
