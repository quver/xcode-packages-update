import { type GitHubCredentials, nativeRequest, validateCredentials } from './github.js';
import { MAX_LOCKFILE_BYTES } from './packages.js';

export function checkedSha(value: unknown): string {
    if (typeof value !== 'string' || !/^[\da-f]{40}$/.test(value)) throw new Error('Expected a full GitHub SHA.');
    return value;
}

export interface Commit {
    sha: string;
    tree: { sha: string };
    parents: { sha: string }[];
    message: string;
    verification: { verified: boolean };
    author: { email: string };
    committer: { email: string };
}

export async function readCommit(credentials: GitHubCredentials, sha: string) {
    const commit = await nativeRequest<Commit>(credentials, 'git/commits/' + checkedSha(sha));
    if (commit?.sha !== sha) throw new Error('GitHub returned a different commit.');
    checkedSha(commit.tree?.sha);
    return commit;
}

interface TreeEntry {
    path: string;
    type: string;
    mode: string;
    sha: string;
    size: number;
}

/** Inspect Git modes before reading blobs. The Contents API can follow symlinks. */
export async function readGitHubFiles(credentials: GitHubCredentials, sha: string, paths: string[]) {
    validateCredentials(credentials);
    const requested = new Set(paths);
    if (!paths.length || paths.length > 64 || requested.size !== paths.length) {
        throw new Error('Expected 1 to 64 distinct committed files.');
    }
    const { tree } = await readCommit(credentials, sha);
    const listing = await nativeRequest<{ sha: string; tree: TreeEntry[]; truncated: boolean }>(
        credentials,
        'git/trees/' + tree.sha + '?recursive=1'
    );
    if (listing?.sha !== tree.sha || listing.truncated !== false || !Array.isArray(listing.tree)) {
        throw new Error('GitHub did not return the complete tree for the base commit.');
    }
    const entries = listing.tree.filter((entry) => requested.has(entry?.path));
    let budget = 32 * 1024 * 1024;
    for (const entry of entries) {
        checkedSha(entry.sha);
        if (!requested.delete(entry.path) || entry.type !== 'blob' || entry.mode !== '100644') {
            throw new Error('Only regular, non-executable files may be updated.');
        }
        if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > Math.min(budget, MAX_LOCKFILE_BYTES)) {
            throw new Error('Committed files exceed the native update size limits.');
        }
        budget -= entry.size;
    }
    if (requested.size) throw new Error('A required file is missing at the base commit.');
    const result = new Map<string, string>();
    for (const { path, sha, size } of entries) {
        const content = await nativeRequest<string>(credentials, 'git/blobs/' + sha, { rawBytes: size });
        if (content === undefined || Buffer.byteLength(content) !== size) {
            throw new Error('GitHub returned incomplete file contents.');
        }
        result.set(path, content);
    }
    return { baseTree: tree.sha, files: result };
}
