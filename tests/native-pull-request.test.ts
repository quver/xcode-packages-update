import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { publishNative } from '../src/native-pull-request.js';

const context = {
    repository: 'my/repo',
    token: 'test-secret',
    sha: 'a'.repeat(40),
    ref: 'refs/heads/main',
    runId: '12',
    attempt: '1'
};
const lockfile = 'App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved';
const baseTree = 'b'.repeat(40);
const proposal = {
    baseTree,
    lockfile,
    files: [
        { path: lockfile, content: 'pins' },
        { path: 'App.xcodeproj/project.pbxproj', content: 'project' }
    ],
    summary: 'Example 1.0 → 1.2\r\nminimum 1.0 → 1.2\n~~~\n@team'
};
const branch = 'xcode-packages-update/' + createHash('sha256').update(lockfile).digest('hex').slice(0, 16);
const ref = 'refs/heads/' + branch;
const targetTree = 'c'.repeat(40);
const bot = { email: '12+github-actions[bot]@users.noreply.github.com' };
const repo = { full_name: context.repository };
const published = () => publishNative(context, proposal);

function commit(sha: string, tree: string, message: string, parents: string[]) {
    return {
        sha,
        tree: { sha: tree },
        parents: parents.map((sha) => ({ sha })),
        message,
        author: bot,
        committer: { email: 'noreply@github.com' },
        verification: { verified: true }
    };
}
function pull(body: string, sha: string) {
    return {
        number: 42,
        state: 'open',
        head: { repo, sha, ref: branch },
        base: { repo, ref: 'main', sha: context.sha },
        body
    };
}
const path = 'https://api.github.com/repos/my/repo/';
const lookup = 'pulls?state=open&base=main&head=my%3Axcode-packages-update%2F' + branch.split('/')[1] + '&per_page=2';
const response = (data: unknown, status = 200) => Response.json(data, { status });
const reference = (ref: string, sha: string, status = 200) =>
    response({ ref, object: { type: 'commit', sha } }, status);

function github() {
    let base = context.sha;
    let tip: string | undefined;
    let current: ReturnType<typeof pull> | undefined;
    const commits = new Map<string, ReturnType<typeof commit>>();
    const overrides = new Map<string, () => Response>();
    const calls: { route: string; body: unknown }[] = [];
    const requests = (route: string) => calls.filter((call) => call.route === route).map((call) => call.body);
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, options) => {
        const route = options?.method + ' ' + String(url).slice(path.length);
        const data = options?.body && JSON.parse(String(options.body));
        calls.push({ route, body: data });
        const handler = overrides.get(route);
        if (handler) return handler();
        switch (route) {
            case 'GET git/ref/heads/main':
                return reference(context.ref, base);
            case 'GET git/ref/heads/' + branch:
                return tip ? reference(ref, tip) : response({}, 404);
            case 'GET git/commits/' + tip:
                return response(commits.get(tip!));
            case 'POST git/trees':
                return response({ sha: targetTree }, 201);
            case 'POST git/commits': {
                const sha = String(commits.size + 1).repeat(40);
                commits.set(sha, commit(sha, data.tree, data.message, data.parents));
                return response(commits.get(sha), 201);
            }
            case 'POST git/refs':
                if (tip) return response({}, 422);
                tip = data.sha;
                return reference(data.ref, data.sha, 201);
            case 'PATCH git/' + ref:
                if (!commits.get(data.sha)?.parents.some((parent) => parent.sha === tip)) return response({}, 409);
                tip = data.sha;
                if (current) current.head.sha = data.sha;
                return reference(ref, data.sha);
            case 'GET ' + lookup:
                return response(current ? [current] : []);
            case 'POST pulls':
                if (current) return response({}, 422);
                current = pull(data.body, tip!);
                return response(current, 201);
            case 'PATCH pulls/42':
                current!.body = data.body;
                return response(current);
            default:
                throw new Error('Unexpected request: ' + route);
        }
    });
    vi.stubGlobal('fetch', fetch);
    return {
        fetch,
        calls,
        requests,
        overrides,
        commits,
        tip: () => tip,
        current: () => current,
        move: () => {
            base = 'f'.repeat(40);
        }
    };
}
let server: ReturnType<typeof github>;
beforeEach(() => {
    server = github();
});
afterEach(() => {
    for (const [url, options] of server.fetch.mock.calls) {
        expect(String(url).startsWith(path)).toBe(true);
        expect(options).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer test-secret' } });
        expect(options?.body ?? '').not.toContain('test-secret');
    }
    vi.unstubAllGlobals();
});

test('publishes the verified file set in one commit with Xcode results, pins and requirements', async () => {
    expect(await published()).toBe(42);
    expect(server.requests('POST git/trees')).toEqual([
        { base_tree: baseTree, tree: proposal.files.map((file) => ({ ...file, type: 'blob', mode: '100644' })) }
    ]);
    expect(server.requests('POST git/commits')).toEqual([
        {
            tree: targetTree,
            message: expect.stringContaining(branch),
            parents: [context.sha]
        }
    ]);
    expect(server.requests('POST git/refs')).toEqual([{ ref, sha: server.tip() }]);
    expect(server.requests('POST pulls')).toEqual([
        {
            head: branch,
            base: 'main',
            title: expect.any(String),
            body: expect.stringContaining('Xcode validation passed')
        }
    ]);
    expect(server.current()?.body).toContain('    Example 1.0 → 1.2\n    minimum 1.0 → 1.2\n    ~~~\n    @team');
});

test('a change only to a declared minimum is sufficient', async () => {
    expect(await publishNative(context, { ...proposal, files: [proposal.files[1]] })).toBe(42);
    expect(server.requests('POST git/trees')).toEqual([
        { base_tree: baseTree, tree: [expect.objectContaining(proposal.files[1])] }
    ]);
});

test('skips empty updates and unchanged trees', async () => {
    expect(await publishNative(context, { ...proposal, files: [] })).toBeUndefined();
    expect(server.calls).toHaveLength(0);
    server.overrides.set('POST git/trees', () => response({ sha: baseTree }, 201));
    expect(await published()).toBeUndefined();
    expect(server.commits.size).toBe(0);
});

test('retries reuse the signed commit and update the same description without comments', async () => {
    await published();
    const head = server.tip();
    expect(await publishNative(context, { ...proposal, summary: 'latest' })).toBe(42);
    expect(server.tip()).toBe(head);
    expect(server.requests('PATCH git/' + ref)).toHaveLength(0);
    expect(server.requests('POST pulls')).toHaveLength(1);
    expect(server.requests('PATCH pulls/42')).toHaveLength(1);
    expect(server.current()?.body).toContain('latest');
});

test('a changed proposal fast-forwards a managed branch on top of the original base tree', async () => {
    await published();
    const previous = server.tip();
    const tree = 'd'.repeat(40);
    server.overrides.set('POST git/trees', () => response({ sha: tree }, 201));
    expect(await published()).toBe(42);
    expect(server.requests('POST git/commits')[1]).toMatchObject({ tree, parents: [previous, context.sha] });
    expect(server.requests('PATCH git/' + ref)).toEqual([{ sha: server.tip(), force: false }]);
    expect(server.requests('POST pulls')).toHaveLength(1);
});

test('two concurrent publications converge on one branch and one PR', async () => {
    expect(await Promise.all([published(), published()])).toEqual([42, 42]);
    expect(server.requests('POST git/refs')).toHaveLength(2);
    expect(server.requests('POST pulls')).toHaveLength(2);
    expect(server.requests('PATCH pulls/42')).toHaveLength(1);
    expect(server.current()?.head.sha).toBe(server.tip());
});

test('resumes when branch creation succeeded but the PR request was interrupted', async () => {
    server.overrides.set('POST pulls', () => {
        throw new Error('test-secret');
    });
    await expect(published()).rejects.toThrow('readable response');
    expect(server.requests('POST pulls')).toHaveLength(1);
    const head = server.tip();
    expect(head).toBeDefined();
    server.overrides.clear();
    expect(await published()).toBe(42);
    expect(server.tip()).toBe(head);
    expect(server.requests('PATCH git/' + ref)).toHaveLength(0);
    expect(server.requests('POST git/refs')).toHaveLength(1);
});

test.each([
    { message: 'Manual fix' },
    { verification: { verified: false } },
    { committer: { email: 'other@example.com' } },
    { author: { email: 'other@example.com' } }
])('rejects a foreign branch head (%j)', async (change) => {
    await published();
    Object.assign(server.commits.get(server.tip()!)!, change);
    await expect(published()).rejects.toThrow('verified update bot commit');
    expect(server.requests('PATCH git/' + ref)).toHaveLength(0);
    expect(server.requests('POST git/trees')).toHaveLength(1);
});

test('refuses to write when the base changed before the run or while preparing the commit', async () => {
    server.overrides.set('POST git/trees', () => {
        server.move();
        return response({ sha: targetTree }, 201);
    });
    await expect(published()).rejects.toThrow('base branch changed');
    await expect(published()).rejects.toThrow('base branch changed');
    expect(server.requests('POST git/trees')).toHaveLength(1);
    expect(server.tip()).toBeUndefined();
});

test('refuses conflicting branches, huge summaries, ambiguous ref responses and invalid commits', async () => {
    await expect(publishNative({ ...context, ref }, proposal)).rejects.toThrow('default branch');
    await expect(publishNative(context, { ...proposal, summary: 'x'.repeat(60000) })).rejects.toThrow('too large');
    server.overrides.set('GET git/ref/heads/main', () => reference(ref, context.sha));
    await expect(published()).rejects.toThrow('unexpected branch');
    server.overrides.clear();
    server.overrides.set('POST git/commits', () => response(null, 201));
    await expect(published()).rejects.toThrow('expected update commit');
});

test('rejects unrelated concurrent changes and a branch moving before PR creation', async () => {
    server.overrides.set('POST git/refs', () => response({}, 409));
    await expect(published()).rejects.toThrow('advanced safely');
    server.overrides.set('POST git/refs', () => reference(ref, '2'.repeat(40), 201));
    await expect(published()).rejects.toThrow('changed before publishing');
    expect(server.current()).toBeUndefined();
});

test('does not retry a rejected PR when no matching open request exists', async () => {
    server.overrides.set('POST pulls', () => response({}, 422));
    await expect(published()).rejects.toThrow('could not create');
    expect(server.requests('POST pulls')).toHaveLength(1);
});

test('rejects ambiguous or unrelated pull requests before changing the branch', async () => {
    await published();
    server.overrides.set('GET ' + lookup, () => response([{}, {}]));
    await expect(published()).rejects.toThrow('Ambiguous');
    server.overrides.clear();
    server.current()!.body = 'someone else';
    await expect(published()).rejects.toThrow('unrelated');
    expect(server.requests('POST git/trees')).toHaveLength(1);
});

test('refuses an unconfirmed PR update', async () => {
    await published();
    server.overrides.set('PATCH pulls/42', () => response({ ...server.current(), number: 43 }));
    await expect(published()).rejects.toThrow('did not confirm');
});

test.each([targetTree, 'd'.repeat(40)])(
    'refuses to take over another verified bot’s branch even with tree %s',
    async (tree) => {
        await published();
        const previous = server.commits.get(server.tip()!)!;
        previous.author = { email: '123+other[bot]@users.noreply.github.com' };
        previous.committer = previous.author;
        server.overrides.set('POST git/trees', () => response({ sha: tree }, 201));
        await expect(published()).rejects.toThrow('expected update commit and bot');
        expect(server.requests('PATCH pulls/42')).toHaveLength(0);
        expect(server.requests('PATCH git/' + ref)).toHaveLength(0);
    }
);

test.each(['POST pulls', 'PATCH pulls/42'])('rejects a stale base SHA in the %s response', async (route) => {
    if (route.startsWith('PATCH')) await published();
    server.overrides.set(route, () => {
        const result = pull('<!-- ' + branch + ' -->', server.tip()!);
        result.base.sha = 'f'.repeat(40);
        return response(result, route.startsWith('POST') ? 201 : 200);
    });
    await expect(published()).rejects.toThrow('stale pull request');
    expect(server.requests(route)).toHaveLength(1);
});

test('refuses an identically generated branch won by a different signed bot', async () => {
    server.overrides.set('POST git/refs', () => {
        const winner = {
            ...server.commits.get('1'.repeat(40))!,
            sha: '2'.repeat(40),
            author: { email: '234+other[bot]@users.noreply.github.com' }
        };
        server.overrides.set('GET git/ref/heads/' + branch, () => reference(ref, winner.sha));
        server.overrides.set('GET git/commits/' + winner.sha, () => response(winner));
        return response({}, 422);
    });
    await expect(published()).rejects.toThrow('advanced safely');
    expect(server.requests('POST pulls')).toHaveLength(0);
    expect(server.requests('PATCH pulls/42')).toHaveLength(0);
});
