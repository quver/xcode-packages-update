# Contributing

## Reporting bugs and requesting features

Before opening a pull request, please [open an issue](../../issues/new/choose) to discuss the change. For bugs, include the Xcode version, action version, and a minimal example or log excerpt with credentials, private package details, and local paths removed.

## Development setup

```bash
npm ci
```

## Making changes

Source files:

- `src/main.ts` — reads inputs and orchestrates the run
- `src/post.ts` — cleanup, always runs after the action finishes
- `src/packages.ts` — core logic for parsing and comparing `Package.resolved`
- `src/main.entry.ts` — bundle entry point for the main step
- `src/post.entry.ts` — bundle entry point for the post step

After modifying source files, rebuild the dist:

```bash
npm run build
```

Commit both the source changes and the updated `dist/`.

## Tests

```bash
npm test
```

Tests live in `tests/`. Add a test for every new behaviour in `src/main.ts` and `src/packages.ts`.

## Commit messages

This project follows [Conventional Commits](https://www.conventionalcommits.org/):

| Prefix   | When to use                 |
| -------- | --------------------------- |
| `feat:`  | New feature or input/output |
| `fix:`   | Bug fix                     |
| `perf:`  | Performance improvement     |
| `deps:`  | Dependency update           |
| `build:` | Build system changes        |
| `docs:`  | Documentation only          |
| `test:`  | Tests only                  |
| `chore:` | Anything else               |

## Releasing

Run the **Release** workflow on `main` and provide an `A.B.C` version. It builds the release files and opens a pull request through the Release App. Merge the reviewed PR after the integration checks pass. The resulting push to `main` triggers **Publish**, which verifies that the commit is the result of merging an authorized Release App pull request. It checks the merged bundle, tags the exact merged commit, and publishes the GitHub Release.

Configure these repository settings before using the workflows:

- Protect `main` with the required `test`, `build`, `lint`, `integration (project)`, and `integration (workspace)` checks. As the sole maintainer, inspect changes to workflows, local actions, and `CODEOWNERS` before merging. Changes to CI definitions can affect the checks reported on the pull request.
- Create the `release` environment and restrict its deployment branches to `main`. Store `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` as environment secrets and remove any repository-level copies. Install the Release App on this repository with contents and pull requests write permissions. Set the repository variable `RELEASE_APP_SLUG` to the App slug without the `[bot]` suffix.
- Create the `coverage` environment and restrict its deployment branches to `main`. Store `CODECOV_TOKEN` there and remove the repository-level copy. On pushes to `main`, CI uploads Vitest coverage, JUnit results, and bundle sizes from the verified `dist` files.
