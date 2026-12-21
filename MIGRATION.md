# Migrate xcode-packages-update between versions

Upgrade your GitHub Actions workflow and keep your existing Swift package update PRs working. For a released version, stop at **v5.0.0**. The [v6 preview](#v5-to-v6) uses a specific commit.

Find `quver/xcode-packages-update@` in `.github/workflows/`. Start at your current version and apply each row up to your target. **You can change `uses` once** and skip running the intermediate versions.

| From                | To                      | What to check                                             |
| ------------------- | ----------------------- | --------------------------------------------------------- |
| `1.0.0` or `v1.0.1` | [v1.0.2](#within-v1)    | Project path and temporary files                          |
| v1                  | [v2.0.1](#v1-to-v2)     | Keep the project or switch to a workspace                 |
| v2                  | [v3.0.0](#v2-to-v3)     | Optional HTML and SBOM files                              |
| v3.0                | [v3.1.5](#v30-to-v31)   | Network access for the HTML report                        |
| v3                  | [v4.0.10](#v3-to-v4)    | Temporary directory and first resolution                  |
| v4                  | [v5.0.0](#v4-to-v5)     | Path validation, lockfile, PR conditions and SBOM readers |
| v5                  | [v6 preview](#v5-to-v6) | Keep lockfile updates or opt into new modes               |

For patch upgrades within v2.0, v3.1 or v4.0, change only the version after `@`. If you pin by commit, use the full SHA of the target release.

## Before you start

1. Save your current workflow and action reference so you can [roll back](#roll-back). Test on a branch with the PR and publishing steps disabled.
2. Keep the macOS runner with Xcode and the checkout step. Keep the action step's `id` so later steps can still read its outputs.
3. Check [`temporary_packages_dir_path`](README.md#temporary_packages_dir_path). **Versions 1 through 4 delete the directory and all its contents.** Reserve `.spm-tmp` for the action or use a dedicated subdirectory inside the checkout.
4. Identify the `Package.resolved` file for your [project](README.md#with-an-xcode-project) or [workspace](README.md#with-an-xcode-workspace). Versions 1 through 3 require this file to exist before the action runs.

| Selected input                               | Lockfile to review and include in your PR                                   |
| -------------------------------------------- | --------------------------------------------------------------------------- |
| [`project_file`](README.md#project_file)     | `MyApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved` |
| [`workspace_file`](README.md#workspace_file) | `MyApp.xcworkspace/xcshareddata/swiftpm/Package.resolved`                   |

Replace `MyApp` in the examples with your own paths and shared scheme name.

## Within v1

The original tag is `1.0.0` without a `v`. To stay on v1, use `quver/xcode-packages-update@v1.0.2`.

- Starting with v1.0.1, the action passes [`project_file`](README.md#project_file) directly to Xcode and moves the previous lockfile aside before resolution. Check that the selected project is the one you want to update.
- Starting with v1.0.2, the action removes the temporary package directory before the next step. Remove any later steps that read clones from that directory.

## v1 to v2

For a project, change only `uses` to `quver/xcode-packages-update@v2.0.1`.

**Optional workspace switch**

1. Mark the [scheme as shared in Xcode](README.md#with-an-xcode-workspace) and commit the `.xcscheme` file. v2 and v3 find schemes in the workspace or a project referenced with `container:`. For `group:` references, share the scheme at workspace level or upgrade to v4.
2. Resolve packages in the workspace and commit the [workspace lockfile](#before-you-start). Update path filters, artifact uploads and the PR step's `add-paths` to use that file.
3. Replace [`project_file`](README.md#project_file) with [`workspace_file`](README.md#workspace_file) and [`scheme`](README.md#scheme). Verify that Xcode resolves the same scheme on a fresh checkout.

```yaml
- uses: quver/xcode-packages-update@v2.0.1
  id: packages
  with:
    workspace_file: MyApp.xcworkspace
    scheme: MyApp
```

## v2 to v3

Change `uses` to `quver/xcode-packages-update@v3.0.0`. Keep the existing project or workspace inputs and PR condition.

**Optional reports.** Set [`html_report_path`](README.md#html_report_path) or [`sbom_path`](README.md#sbom_path). Each requested report returns a path in the output of the same name. To override automatic classification, set [`development_packages`](README.md#development_packages) to the exact package identities from the lockfile. In v3, case matters.

```yaml
- uses: quver/xcode-packages-update@v3.0.0
  id: packages
  with:
    project_file: MyApp.xcodeproj
    html_report_path: reports/dependencies.html
    sbom_path: reports/sbom.json
    development_packages: swift-snapshot-testing
```

This step still updates packages. For an inventory that leaves the lockfile untouched, see [offline reports in v6](README.md#report-on-existing-packages-offline).

## v3.0 to v3.1

Change `uses` to `quver/xcode-packages-update@v3.1.5`. The inputs and outputs stay the same.

If you generate HTML, check whether the runner can query package repositories with `git ls-remote` for the latest stable tags. In v3.1 and v4 the browser loads Mermaid from jsDelivr to display the graph. The [v5 graph](README.md#html-dependency-report) works offline.

## v3 to v4

1. Switch to a [dedicated temporary directory](#before-you-start) before changing `uses` to `quver/xcode-packages-update@v4.0.10`. v4 rejects the checkout root and paths outside it.
2. Remove any step that creates an empty lockfile. If the file is missing, v4 reports the first resolved pins as additions.
3. Check your [PR condition](README.md#open-a-pull-request-with-updated-packageresolved) with a legacy lockfile or branch pin. v4 reads `object.pins` in SwiftPM format 1 and detects changes to the displayed short revision of a branch pin.

If you override [development package classification](README.md#manual-override), v4 matches identities without regard to case.

## v4 to v5

Keep your existing inputs and outputs. Check the paths and files below before changing `uses` to `quver/xcode-packages-update@v5.0.0`.

### Project and report paths

- Use real paths inside the checkout for the project, workspace, referenced projects, shared scheme and lockfile. Replace symbolic links in these paths. Pass the scheme name without a path or `.xcscheme` extension.
- Regenerate a malformed `Package.resolved` with Xcode. v5 validates an existing file before resolution. A missing file still permits a first resolution.
- Write the two reports to separate files in the checkout or `RUNNER_TEMP`. Keep both paths separate from the lockfile and runner command files. [Upload the returned paths after a successful step](README.md#with-an-xcode-project).
- Remove steps that expect a fixed directory of clones. v5 adds a unique suffix to [`temporary_packages_dir_path`](README.md#temporary_packages_dir_path) on each run.

### Dependency changes and SBOM

- Keep [`dependenciesChanged`](README.md#dependenciesChanged) as the condition for a lockfile PR. A change to the source kind, repository, branch or full revision can now trigger a PR at the same version. GitHub URLs with and without a trailing `.git` compare equal.
- Use [`summary`](README.md#summary) in the PR body. v5 formats package names and versions as inline code and counts omitted changes in long summaries. Read `Package.resolved` for structured data.
- Set [`development_packages`](README.md#development_packages) to mark development components as `scope: excluded` in the [CycloneDX SBOM](README.md#cyclonedx-sbom). All other components have scope `required`. Automatic [HTML classification](README.md#dev-package-classification) now covers only packages linked exclusively to test targets in the selected projects.
- Update SBOM readers to accept Swift PURL repository names and namespaces in `name` and `group`. Allow missing `group`, `version` and `purl` fields. Read branch and commit metadata separately.

### Test a v5 workflow

Save this example as `.github/workflows/test-spm-migration.yml`. Replace `MyApp.xcodeproj` in both steps that use it. For a workspace, use the [two workspace inputs](#v1-to-v2) and the [workspace lockfile path](#before-you-start).

Push the workflow to a trusted branch named `test-spm-migration`. The [branch filter](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#running-your-workflow-only-when-a-push-to-specific-branches-occurs) limits the test to that branch. The job saves the resulting lockfile for review without opening a PR.

```yaml
name: Test Swift package migration
on:
  push:
    branches: [test-spm-migration]

permissions:
  contents: read

jobs:
  update:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: quver/xcode-packages-update@50ecd7eb0bbc6b7da282da1c02f57c85168af0fa # v5.0.0
        id: packages
        with:
          project_file: MyApp.xcodeproj

      - name: Review changes
        env:
          CHANGED: ${{ steps.packages.outputs.dependenciesChanged }}
          SUMMARY: ${{ steps.packages.outputs.summary }}
        run: |
          printf 'Changed: %s\n%s\n' "$CHANGED" "$SUMMARY"
          git status --short

      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: resolved-packages
          path: MyApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved
          if-no-files-found: error
```

## v5 to v6

**v6 is unreleased.** For a lockfile-only update, change only the action reference to the [preview commit](https://github.com/quver/xcode-packages-update/commit/7f113514ba9fc10c9c5325574a49a4c27e5f2f4b) after reviewing it. Keep macOS, the existing inputs and your PR step. Use dedicated report paths that contain neither `Package.resolved` nor Xcode configuration filenames.

To try the preview in the [v5 test workflow](#test-a-v5-workflow), replace the package update step below the checkout. This example spells out the defaults for [`mode`](README.md#mode) and [`update_strategy`](README.md#update_strategy).

```yaml
- uses: quver/xcode-packages-update@7f113514ba9fc10c9c5325574a49a4c27e5f2f4b # v6 preview
  id: packages
  with:
    project_file: MyApp.xcodeproj
    mode: update
    update_strategy: lockfile
```

### Optional read-only jobs

Use [report](README.md#report-on-existing-packages-offline) for an offline inventory or [check](README.md#check-for-newer-releases-without-xcode) for newer tags. Both can run on Ubuntu. If [`updatesAvailable`](README.md#updatesAvailable) is `unknown` or [`checkComplete`](README.md#checkComplete) is `false`, the check is incomplete. [Validation](README.md#validate-pinned-versions-with-xcode) and updates still require macOS with Xcode.

### Optional project changes

Before enabling [package filters](README.md#limit-release-checks-and-updates), [requirement edits](README.md#update-requirements-with-xcode) or a [native PR proposal](README.md#open-a-native-swift-package-pr), [validate the existing lockfile](README.md#validate-pinned-versions-with-xcode). These options require the same project layout as validation and use `RUNNER_TEMP` for clones.

[Preview the strategy](README.md#preview-requirement-changes) before editing requirements. Raising a minimum can exclude older releases even when no pin changes. Include changed `project.pbxproj` or `project.xcproj` files alongside the lockfile in your PR.

If you keep your own PR step, check both [`dependenciesChanged`](README.md#dependenciesChanged) and [`requirementsChanged`](README.md#requirementsChanged). Replace its `if` condition with the following line. Use the update step's `id` in place of `packages`.

```yaml
if: steps.packages.outputs.dependenciesChanged == 'true' || steps.packages.outputs.requirementsChanged == 'true'
```

### Optional publishing

Keep `contents: read` for checkout. Give only a separate trusted publishing job `contents: write`. [Native PRs](README.md#open-a-native-swift-package-pr) also require `pull-requests: write`.

Choose one updater per project. When switching to native PRs, remove the previous PR step and disable overlapping Dependabot version updates. If you keep [Dependabot](README.md#ask-dependabot-to-update-swift-packages), manage its schedule in `dependabot.yml`. [Dependency submission](README.md#submit-committed-swift-packages-to-the-github-dependency-graph) works with either updater.

## Verify the migration

1. If you used the [test workflow](#test-a-v5-workflow), download `resolved-packages` from the run and compare `Package.resolved` with the [original file](#before-you-start). Confirm that the summary matches the pin changes. For a lockfile-only update, check that project files stayed unchanged.
2. If you generate reports, check the HTML labels and SBOM scopes against your expected development packages.
3. Commit any reviewed changes on the test branch and run again. With no further changes, the PR condition should be false. If you enabled requirement edits, also test a change to the minimum alone.
4. Remove the test workflow before merging. Restore the chosen PR or publishing step and confirm that only one updater opens PRs for the project.

## Roll back

Restore the previous workflow as a whole, including the runner, action reference, inputs, permissions and PR steps. Restore the original lockfile before returning to v1 through v3.

**Remove v6-only jobs before switching back to v5.** v5 always runs an update. Changing only `uses` in a read-only job can modify the checkout. Use the [v5 example](#test-a-v5-workflow) to recover the exact v5.0.0 reference.

If an update already merged, revert any unwanted project and lockfile changes together. Restoring the workflow alone leaves those changes in place.
