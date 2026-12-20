# SwiftPM resolution on Ubuntu

This experiment asks whether standalone SwiftPM can propose the same pins as Xcode for the repository's two example projects. It uses disposable copies. The production action still updates with Xcode.

Run **SwiftPM on Ubuntu** from GitHub Actions, or open a PR changing this experiment, its workflow or its tests. The workflow retains artifacts for seven days and writes observations to the logs and each job summary.

## What runs

1. On Ubuntu 24.04, a Swift 6.1.3 image pinned by digest resolves a generated `Package.swift` twice in fresh directories per fixture. Each manifest derives the URL and lower bound of `swift-algorithms` from the selected project. SwiftPM picks the transitive `swift-numerics` version. The Ubuntu artifact includes the generated manifests and original lockfiles.
2. On each of Xcode 16.4, 26.6 and 27.2, the bundled action resolves a clean copy of each fixture independently. The probe compares the full pin set, including source, kind, version and full revision. It reports both `originHash` values without modifying them.
3. The probe replaces only the selected copy's lockfile with the Ubuntu bytes. It runs `mode: validate` twice and compares the lockfile byte for byte after each run. Raising the declared minimum above the pinned version must produce Xcode's stale-lockfile error. The second lockfile inside the workspace's nested project must stay unchanged.
4. A separate generated manifest adds `swift-system` only under `#if os(macOS)`. Standalone SwiftPM on Ubuntu must omit that dependency and standalone SwiftPM on each Mac must add it. Each host generates the manifest locally. No downloaded manifest is executed.

## Reading the result

- **Candidate matches** means all pins agree and both strict validations succeeded for that fixture and Xcode version. A different `originHash` alone does not disqualify an otherwise accepted candidate.
- **Incompatible, use Xcode** means there was a pin difference or Xcode rejected the unmodified Ubuntu file. This is a measured result. Even a successful experiment workflow does not authorize lockfile writes on Linux.
- Unexpected tool failures, a nonrepeatable result, a changed lockfile or a failed negative control fail the workflow.

Only the checked-in fixtures are supported. Each must select one complete project with a single stable `upToNextMajorVersion` declaration for the public Apple `swift-algorithms` repository over HTTPS. Local packages, incomplete workspaces, branch or revision requirements, ambiguous references, unexpected sources and prereleases stop the probe. Resolver processes receive a limited environment with no publication token.

Run the offline fixture and pin checks with `npm test -- tests/swiftpm-experiment.test.ts`.
