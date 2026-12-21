import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { readGitHubFiles } from '../src/github-files.js';

const credentials = { repository: 'my/repo', token: 'test-secret' };
const sha = 'a'.repeat(40);
const tree = { sha: 'b'.repeat(40) };
const entry = { path: 'App/project.pbxproj', sha: 'c'.repeat(40), type: 'blob', mode: '100644', size: 4 };
const fetch = vi.fn<typeof globalThis.fetch>();
const read = (paths = [entry.path]) => readGitHubFiles(credentials, sha, paths);

function listing(...entries: object[]) {
    fetch.mockResolvedValueOnce(Response.json({ ...tree, tree: entries, truncated: false }));
}

beforeEach(() => {
    vi.stubGlobal('fetch', fetch);
    fetch.mockResolvedValueOnce(Response.json({ sha, tree }));
});
afterEach(() => {
    vi.unstubAllGlobals();
    fetch.mockReset();
});

test('uses immutable blob IDs and preserves exact UTF-8 bytes including a BOM', async () => {
    listing(
        entry,
        { ...entry, path: 'other', size: 2, sha: 'd'.repeat(40) },
        { ...entry, path: 'ignored', type: 'commit' }
    );
    fetch.mockResolvedValueOnce(new Response('\uFEFFx')).mockResolvedValueOnce(new Response('ą'));
    expect(await read([entry.path, 'other'])).toEqual({
        baseTree: tree.sha,
        files: new Map([
            [entry.path, '\uFEFFx'],
            ['other', 'ą']
        ])
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        [
            'git/commits/' + sha,
            'git/trees/' + tree.sha + '?recursive=1',
            'git/blobs/' + entry.sha,
            'git/blobs/' + 'd'.repeat(40)
        ].map((path) => 'https://api.github.com/repos/my/repo/' + path)
    );
    expect(fetch.mock.calls[2][1]?.headers).toMatchObject({ Accept: 'application/vnd.github.raw+json' });
});

test('rejects invalid counts, repeated paths or abbreviated revisions before the first request', async () => {
    await expect(read([])).rejects.toThrow('distinct');
    await expect(read(Array.from({ length: 65 }, (_, i) => String(i)))).rejects.toThrow('distinct');
    await expect(read([entry.path, entry.path])).rejects.toThrow('distinct');
    await expect(readGitHubFiles(credentials, 'abc', [entry.path])).rejects.toThrow('SHA');
    expect(fetch).not.toHaveBeenCalled();
});

test('rejects a mismatched commit', async () => {
    fetch.mockReset().mockResolvedValueOnce(Response.json({ sha: tree.sha, tree }));
    await expect(read()).rejects.toThrow('different commit');
});

test.each([{ sha }, { truncated: true }, { tree: null }])('requires a complete base tree (%j)', async (change) => {
    fetch.mockResolvedValueOnce(Response.json({ ...tree, truncated: false, tree: [entry], ...change }));
    await expect(read()).rejects.toThrow('complete tree');
});

test.each([
    [{ mode: '120000' }, 'regular'],
    [{ mode: '100755' }, 'regular'],
    [{ type: 'tree' }, 'regular'],
    [{ path: 'absent' }, 'missing'],
    [{ sha: 123 }, 'SHA'],
    [{ size: 1.2 }, 'size limits'],
    [{ size: -1 }, 'size limits'],
    [{ size: 16 * 1024 * 1024 + 1 }, 'size limits']
] as const)('rejects %j before downloading content', async (change, message) => {
    listing({ ...entry, ...change });
    await expect(read()).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledTimes(2);
});

test('rejects repeated entries and an oversized total before reading blobs', async () => {
    listing(entry, entry);
    await expect(read()).rejects.toThrow('regular');
    fetch.mockResolvedValueOnce(Response.json({ sha, tree }));
    const names = ['a', 'b', 'c'];
    listing(...names.map((path) => ({ ...entry, path, size: 16 * 1024 * 1024 })));
    await expect(read(names)).rejects.toThrow('size limits');
    expect(fetch).toHaveBeenCalledTimes(4);
});

test.each([
    ['longer', 'readable response'],
    ['one', 'incomplete file'],
    [new Uint8Array([0xff, 0xff, 0xff, 0xff]), 'readable response']
] as const)('checks raw byte length and encoding (%s)', async (text, message) => {
    listing(entry);
    fetch.mockResolvedValueOnce(new Response(text));
    await expect(read()).rejects.toThrow(message);
});

test.each([403, 404, 429])('reports HTTP %i without response details', async (status) => {
    fetch.mockResolvedValueOnce(new Response('test-secret', { status }));
    const result = read();
    await expect(result).rejects.toThrow('HTTP ' + status);
    await expect(result).rejects.not.toThrow('test-secret');
    if (status === 403) await expect(result).rejects.toThrow('Allow GitHub Actions');
});
