import { createHash } from 'node:crypto';
import { isId, nativeRequest } from './github.js';
import { type Commit, checkedSha, readCommit } from './github-files.js';
import type { NativeContext, NativeProposal } from './native-proposal.js';

const TITLE = 'chore(deps): update Swift packages';
const CONFLICT = [409, 422];

interface Update extends NativeContext {
    base: string;
    branch: string;
    message: string;
}

interface Ref {
    ref: string;
    object: { type: string; sha: string };
}

interface PullRequest {
    number: number;
    body: string;
    state: string;
    head: { ref: string; sha: string; repo: { full_name: string } };
    base: { ref: string; sha: string; repo: { full_name: string } };
}

async function branchTip(update: Update, name: string) {
    const path = name.split('/').map(encodeURIComponent).join('/');
    const ref = await nativeRequest<Ref>(update, `git/ref/heads/${path}`, { allow: [404] });
    if (ref === undefined) return;
    if (ref?.ref !== 'refs/heads/' + name || ref.object?.type !== 'commit') {
        throw new Error('GitHub returned an unexpected branch reference.');
    }
    return checkedSha(ref.object.sha);
}

async function requireCurrentBase(update: Update) {
    if ((await branchTip(update, update.base)) !== update.sha)
        throw new Error('The base branch changed. Run the update again on the latest commit.');
}

function managedCommit(update: Update, commit: Commit) {
    if (
        commit.message !== update.message ||
        commit.verification?.verified !== true ||
        !/\[bot\]@users\.noreply\.github\.com$/.test(commit.author?.email) ||
        (commit.committer?.email !== 'noreply@github.com' && commit.committer?.email !== commit.author.email)
    ) {
        throw new Error('Refusing to modify a branch without a verified update bot commit.');
    }
    return commit;
}

async function managedHead(update: Update) {
    const sha = await branchTip(update, update.branch);
    if (sha) return managedCommit(update, await readCommit(update, sha));
}

async function updateBranch(update: Update, previous: Commit | undefined, tree: string) {
    const matches = (commit: Commit) =>
        commit.tree.sha === tree && commit.parents.some((parent) => parent.sha === update.sha);

    // Build exclusively on the verified base tree. Keep the old tip as a parent so this is a fast-forward.
    const parents = previous ? [previous.sha, update.sha] : [update.sha];
    const commit = await nativeRequest<Commit>(update, 'git/commits', {
        method: 'POST',
        body: { message: update.message, tree, parents }
    });
    if (
        !commit ||
        !matches(managedCommit(update, commit)) ||
        (previous && commit.author.email !== previous.author.email)
    ) {
        throw new Error('GitHub did not confirm the expected update commit and bot.');
    }
    // A verified candidate identifies the acting bot even on a retry. Keep it unreferenced
    // when the branch already has this tree, so no extra commit appears on the branch.
    if (previous && matches(previous)) return previous.sha;
    const sha = checkedSha(commit.sha);
    await requireCurrentBase(update);
    const ref = 'refs/heads/' + update.branch;
    const result = await nativeRequest<Ref>(update, previous ? 'git/' + ref : 'git/refs', {
        method: previous ? 'PATCH' : 'POST',
        body: previous ? { sha, force: false } : { ref, sha },
        allow: CONFLICT
    });
    if (result?.ref === ref && result.object?.sha === sha) return sha;
    // A concurrent run may already have published the exact same tree.
    const winner = await managedHead(update);
    if (winner && winner.author.email === commit.author.email && matches(winner)) return winner.sha;
    throw new Error('The update branch could not be advanced safely. Check for concurrent changes.');
}

function marker(update: Update) {
    return `<!-- ${update.branch} -->`;
}

function verifyPull(update: Update, pull: PullRequest, head: string): number {
    if (
        !isId(pull?.number) ||
        pull.state !== 'open' ||
        pull.head?.ref !== update.branch ||
        pull.head.sha !== head ||
        pull.head.repo?.full_name !== update.repository ||
        pull.base?.ref !== update.base ||
        pull.base.sha !== update.sha ||
        pull.base.repo?.full_name !== update.repository ||
        !pull.body?.startsWith(marker(update))
    ) {
        throw new Error('GitHub returned an unrelated or stale pull request.');
    }
    return pull.number;
}

async function findPull(update: Update, head: string) {
    const owner = update.repository.split('/')[0];
    const query = new URLSearchParams({
        state: 'open',
        base: update.base,
        head: owner + ':' + update.branch,
        per_page: '2'
    });
    const pulls = await nativeRequest<PullRequest[]>(update, `pulls?${query}`);
    if (!Array.isArray(pulls) || pulls.length > 1) throw new Error('Ambiguous native pull request lookup.');
    if (pulls.length) return verifyPull(update, pulls[0], head);
}

function description(update: Update, proposal: NativeProposal) {
    // Indent the summary as literal Markdown, including any embedded fences or @mentions.
    const text = proposal.lockfile + '\n\n' + proposal.summary;
    const details = text.replace(/\r\n?/g, '\n').replace(/^/gm, '    ');
    const body = `${marker(update)}\n## Swift package update\n\n${details}\n\nXcode validation passed on base ${update.sha}.`;
    if (body.length > 60_000) throw new Error('The update summary is too large for a pull request.');
    return body;
}

export async function publishNative(context: NativeContext, proposal: NativeProposal): Promise<number | undefined> {
    if (!proposal.files.length) return;
    const id = createHash('sha256').update(proposal.lockfile).digest('hex').slice(0, 16);
    const branch = 'xcode-packages-update/' + id;
    const base = context.ref.slice('refs/heads/'.length);
    if (branch === base) throw new Error('The update branch must be separate from the default branch.');
    const update = { ...context, branch, base, message: TITLE + '\n\n' + branch };
    const body = description(update, proposal);
    await requireCurrentBase(update);
    const previous = await managedHead(update);
    let number = previous && (await findPull(update, previous.sha));
    const result = await nativeRequest<{ sha: string }>(update, 'git/trees', {
        method: 'POST',
        body: {
            base_tree: proposal.baseTree,
            tree: proposal.files.map(({ path, content }) => ({ path, mode: '100644', type: 'blob', content }))
        }
    });
    const tree = checkedSha(result?.sha);
    if (tree === proposal.baseTree) return;
    const head = await updateBranch(update, previous, tree);
    await requireCurrentBase(update);
    if ((await branchTip(update, branch)) !== head)
        throw new Error('The update branch changed before publishing the pull request.');

    if (!number) {
        const created = await nativeRequest<PullRequest>(update, 'pulls', {
            method: 'POST',
            body: { title: TITLE, body, head: branch, base },
            allow: CONFLICT
        });
        if (created) return verifyPull(update, created, head);
        // Recover only an open PR for our head and base, never retry a failed create.
        number = await findPull(update, head);
        if (!number) throw new Error('GitHub could not create the native pull request.');
    }
    const updated = await nativeRequest<PullRequest>(update, `pulls/${number}`, { method: 'PATCH', body: { body } });
    if (!updated || verifyPull(update, updated, head) !== number)
        throw new Error('GitHub did not confirm the pull request update.');
    return number;
}
