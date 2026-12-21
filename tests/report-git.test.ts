import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { PackageInfo } from '../src/packages.js';
import type { PackageRequirement } from '../src/project-declarations.js';
import { checkReleases } from '../src/requirement-preview.js';
import { checkPackageUpdates, getLatestVersions } from '../src/report-git.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

class GitProcess extends EventEmitter {
    pid: number | undefined = 12345;
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly kill = vi.fn();
}

const repository = (name: string) => `https://packages.example/community/${name}.git`;
const tagLine = (tag: string) => `${'a'.repeat(40)}\trefs/tags/${tag}`;
const remote = (name: string) => ({ url: repository(name) });
const pin = (name: string, version = '1.0.2'): PackageInfo => ({ ...remote(name), version, state: { version } });

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    spawn.mockReset();
});

describe('latest tag lookups', () => {
    test('selects the highest stable tag from split output and skips unsupported repository transports', async () => {
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const versions = getLatestVersions(
            new Map([
                ['local', { url: 'file:///packages/local' }],
                ['remote', remote('remote')]
            ])
        );
        expect(spawn).toHaveBeenCalledOnce();
        expect(spawn).toHaveBeenCalledWith(
            'git',
            ['ls-remote', '--tags', '--refs', '--', repository('remote')],
            expect.objectContaining({
                detached: true,
                env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'http:https:ssh:git' })
            })
        );

        git.stdout.write(tagLine('v2.0'));
        git.stdout.write(`.0\ninvalid ref\n${tagLine('v3.0.0-rc.1')}\n`);
        git.stdout.write(tagLine('v1.5.0'));
        git.emit('close', 0);
        await expect(versions).resolves.toEqual(new Map([['remote', '2.0.0']]));
    });

    test('applies policy before budgeting supplementary report lookups', async () => {
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const packages = new Map(Array.from({ length: 130 }, (_, i) => [String(i), remote(String(i))]));
        const policy = { ignored: new Set(['128']), allowed: new Set([repository('128'), repository('129')]) };
        const versions = getLatestVersions(packages, policy);
        expect(spawn).toHaveBeenCalledOnce();
        expect(spawn.mock.calls[0][1].at(-1)).toBe(repository('129'));
        git.stdout.write(tagLine('v2.0.0'));
        git.emit('close', 0);
        await expect(versions).resolves.toEqual(new Map([['129', '2.0.0']]));
    });

    test('terminates the Git process group at the deadline and waits for close', async () => {
        vi.useFakeTimers();
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const settled = vi.fn();
        const checking = checkPackageUpdates(new Map([['slow', pin('slow')]]));
        checking.then(settled);
        git.stdout.write(tagLine('9.9.9') + '\n');

        await vi.advanceTimersByTimeAsync(15_000);
        expect(kill).toHaveBeenCalledWith(-git.pid!, 'SIGKILL');
        expect(git.stdout.destroyed).toBe(true);
        expect(git.stderr.destroyed).toBe(true);
        expect(settled).not.toHaveBeenCalled();

        git.emit('close', null);
        const result = await checking;
        expect(result.updatesAvailable).toBe('unknown');
        expect(result.checkComplete).toBe(false);
        expect(result.packages.get('slow')).toEqual({ status: 'skipped', reason: 'Git lookup timed out' });
    });

    test('counts both streams towards the output budget and drops partial results', async () => {
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const versions = getLatestVersions(new Map([['remote', remote('remote')]]));
        git.stdout.write(`${tagLine('v1.0.0')}\n`);
        git.stderr.write(Buffer.alloc(1024 * 1024));
        git.emit('close', 0);
        expect(kill).toHaveBeenCalledWith(-git.pid!, 'SIGKILL');
        await expect(versions).resolves.toEqual(new Map());
    });

    test('ignores a failed Git process even if it returned some refs', async () => {
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const versions = getLatestVersions(new Map([['remote', remote('remote')]]));
        git.stdout.write(`${tagLine('v1.0.0')}\n`);
        git.emit('close', 1);
        await expect(versions).resolves.toEqual(new Map());
    });

    test('handles a Git launch error without terminating an unrelated process', async () => {
        vi.useFakeTimers();
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const git = new GitProcess();
        git.pid = undefined;
        spawn.mockReturnValueOnce(git);
        const versions = getLatestVersions(new Map([['remote', remote('remote')]]));
        git.emit('error', new Error('Git unavailable'));
        await vi.advanceTimersByTimeAsync(15_000);
        git.emit('close', -2);

        await expect(versions).resolves.toEqual(new Map());
        expect(kill).not.toHaveBeenCalled();
        expect(git.kill).not.toHaveBeenCalled();
        expect(git.stdout.destroyed).toBe(true);
    });

    test('stops the child directly if the detached process group has already disappeared', async () => {
        vi.useFakeTimers();
        vi.spyOn(process, 'kill').mockImplementation(() => {
            throw Object.assign(new Error('Process group has exited'), { code: 'ESRCH' });
        });
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const versions = getLatestVersions(new Map([['remote', remote('remote')]]));

        await vi.advanceTimersByTimeAsync(15_000);
        expect(git.kill).toHaveBeenCalledWith('SIGKILL');
        git.emit('close', null);
        await expect(versions).resolves.toEqual(new Map());
    });

    test.each([
        ['a complete overlong line', `${'x'.repeat(1025)}\n`],
        ['an incomplete overlong line', 'x'.repeat(1025)],
        ['a stdout chunk beyond the total byte limit', 'x'.repeat(1024 * 1024 + 1)]
    ])('drops partial results for %s', async (_label, output) => {
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const versions = getLatestVersions(new Map([['remote', remote('remote')]]));
        git.stdout.write(`${tagLine('1.0.0')}\n`);
        git.stdout.write(output);
        git.emit('close', 0);

        await expect(versions).resolves.toEqual(new Map());
        expect(kill).toHaveBeenCalledWith(-git.pid!, 'SIGKILL');
    });

    test('counts the final unterminated ref against the ref budget', async () => {
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const versions = getLatestVersions(new Map([['remote', remote('remote')]]));
        git.stdout.write(`${`${tagLine('1.0.0')}\n`.repeat(10_000)}${tagLine('2.0.0')}`);
        git.emit('close', 0);

        await expect(versions).resolves.toEqual(new Map());
        expect(kill).not.toHaveBeenCalled();
    });

    test('limits concurrent Git processes and the total number of repositories', async () => {
        const packages = new Map<string, PackageInfo>(
            Array.from({ length: 130 }, (_, index) => [String(index), pin(String(index))])
        );
        packages.set('registry', { ...pin('registry'), kind: 'registry' });
        const running: GitProcess[] = [];
        spawn.mockImplementation(() => {
            const git = new GitProcess();
            running.push(git);
            return git;
        });

        const checking = checkPackageUpdates(packages);
        for (let completed = 0; completed < 128; completed += 8) {
            expect(running).toHaveLength(completed + 8);
            for (const git of running.slice(completed)) git.emit('close', 0);
            await Promise.resolve();
        }

        const result = await checking;
        expect(result.packages.get('128')).toEqual({ status: 'skipped', reason: 'Repository lookup limit exceeded' });
        expect(result.packages.get('registry')).toEqual({ status: 'skipped', reason: 'Unsupported source' });
        expect(spawn).toHaveBeenCalledTimes(128);
    });

    test('stops scheduling repositories when the shared deadline expires', async () => {
        vi.useFakeTimers();
        const now = vi.spyOn(performance, 'now').mockReturnValue(0);
        const running = Array.from({ length: 8 }, () => new GitProcess());
        for (const git of running) spawn.mockReturnValueOnce(git);
        const packages = new Map(Array.from({ length: 9 }, (_, index) => [String(index), pin(String(index))]));
        const checking = checkPackageUpdates(packages);
        now.mockReturnValue(30_000);
        for (const git of running) git.emit('close', 0);

        const result = await checking;
        expect(result.packages.get('8')).toEqual({ status: 'skipped', reason: 'Lookup deadline exceeded' });
        expect(spawn).toHaveBeenCalledTimes(8);
    });
});

describe('checking for newer stable releases', () => {
    function returnTags(...tags: string[]): void {
        spawn.mockImplementationOnce(() => {
            const git = new GitProcess();
            queueMicrotask(() => {
                for (const tag of tags) git.stdout.write(tagLine(tag) + '\n');
                git.emit('close', 0);
            });
            return git;
        });
    }

    const field = (value: string) => ({ value, start: 0, end: value.length });
    const exact: PackageRequirement = { kind: 'exactVersion', version: field('1.2.3') };
    const nextMinor: PackageRequirement = { kind: 'upToNextMinorVersion', minimum: field('1.2.0') };
    const range: PackageRequirement = { kind: 'versionRange', minimum: field('1.0.0'), maximum: field('1.3.0') };

    test.each([
        ['patch', exact, 'exactVersion 1.2.3 → 1.2.4'],
        ['minor', exact, 'exactVersion 1.2.3 → 1.3.0'],
        ['major', exact, 'exactVersion 1.2.3 → 2.0.0'],
        ['minimum', exact, 'Unchanged'],
        ['minimum', nextMinor, 'Provisional minimum 1.2.3'],
        ['patch', nextMinor, 'upToNextMinorVersion 1.2.0 → 1.2.4'],
        ['minor', nextMinor, 'upToNextMinorVersion 1.2.0 → 1.3.0'],
        ['major', range, 'versionRange 1.0.0..<1.3.0 → 1.2.4..<1.3.0']
    ] as const)('uses %s with %j to preview %s', async (strategy, rule, expected) => {
        returnTags('2.0.0', '1.2.4', '1.3.0', '1.2.9-alpha');
        const result = await checkReleases(
            new Map([['app', pin('app', '1.2.3')]]),
            strategy,
            new Map([['app', [rule]]])
        );
        expect(result.preview?.entries?.get('app')).toContain(expected);
        expect(result.latest.get('app')).toBe('2.0.0');
    });

    test.each([
        [{ kind: 'branch', value: field('main') }, 'Branch or revision'],
        [{ kind: 'revision', value: field('abc123') }, 'Branch or revision'],
        [{ kind: 'exactVersion', version: field('1.2.2') }, 'outside'],
        [{ kind: 'upToNextMinorVersion', minimum: field('1.0.0') }, 'outside'],
        [{ kind: 'upToNextMajorVersion', minimum: field('1.3.0') }, 'outside'],
        [{ kind: 'upToNextMajorVersion', minimum: field('0.9.9') }, 'outside'],
        [{ kind: 'upToNextMajorVersion', minimum: field('1.0.0-rc.1') }, 'Unstable'],
        [{ ...range, maximum: field('1.2.3') }, 'outside'],
        [{ ...range, maximum: field('2.0.0-beta') }, 'Unstable']
    ] as const)('skips incompatible declarations %j for a shared pin', async (rule, reason) => {
        returnTags('1.2.4');
        const result = await checkReleases(
            new Map([['app', pin('app', '1.2.3')]]),
            'major',
            new Map([['app', [nextMinor, rule]]])
        );
        expect(result.preview?.entries?.get('app')).toContain(reason);
        expect(result.updatesAvailable).toBe('true');
    });

    test('explains unavailable proposals and leaves transitive dependencies to the resolver', async () => {
        const pins = new Map<string, PackageInfo>([
            ['older', pin('older', '1.2.3')],
            ['failed', pin('failed', '1.2.3')],
            ['pre', pin('pre', '1.2.4-alpha')],
            ['local', { ...pin('local', '1.2.3'), kind: 'localSourceControl' }],
            ['branch', { ...pin('branch'), state: { branch: '1.2.3' } }],
            ['revision', { ...pin('revision'), state: { revision: '0123456' } }],
            ['transitive', pin('transitive', '1.2.3')]
        ]);
        const requirements = new Map(
            [...pins.keys()].filter((name) => name !== 'transitive').map((name) => [name, [nextMinor]])
        );
        returnTags('1.2.2', '1.2.3', '1.4.0');
        spawn.mockImplementationOnce(() => {
            throw new Error('confidential');
        });
        returnTags('1.2.4');
        const result = await checkReleases(pins, 'patch', requirements);
        expect(result.updatesAvailable).toBe('true');
        expect(result.checkComplete).toBe(false);
        expect(result.preview?.entries).toEqual(
            new Map([
                ['older', 'Skipped: No newer stable tag within the strategy and bounds'],
                ['failed', 'Skipped: Git lookup failed'],
                ['pre', 'Skipped: No stable pinned version'],
                ['local', 'Skipped: Unsupported source'],
                ['branch', 'Skipped: No stable pinned version'],
                ['revision', 'Skipped: No stable pinned version']
            ])
        );
        expect(spawn).toHaveBeenCalledTimes(3);
    });

    test('keeps publication tokens and runner command files out of the Git environment', async () => {
        vi.stubEnv('INPUT_GITHUB_TOKEN', 'publication-token');
        vi.stubEnv('GITHUB_TOKEN', 'repo-token');
        vi.stubEnv('GH_TOKEN', 'cli-token');
        vi.stubEnv('GITHUB_OUTPUT', 'command-file');
        returnTags('1.0.0');
        await checkPackageUpdates(new Map([['private', pin('private')]]));
        expect(spawn).toHaveBeenCalledOnce();
        const env = spawn.mock.calls[0][2].env;
        for (const key of ['INPUT_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_OUTPUT']) {
            expect(env).not.toHaveProperty(key);
        }
    });

    test('compares installed versions numerically and ignores pre-release tags', async () => {
        returnTags('v1.0.10', '1.0.9', '2.0.0-beta.3');
        returnTags('1.1.0');
        const result = await checkPackageUpdates(
            new Map([
                ['first', pin('first')],
                ['second', pin('second', '1.1.0')]
            ])
        );

        expect(result).toEqual({
            updatesAvailable: 'true',
            newerCount: 1,
            checkComplete: true,
            latest: new Map([
                ['first', '1.0.10'],
                ['second', '1.1.0']
            ]),
            packages: new Map([
                ['first', { status: 'newer', current: '1.0.2', latest: '1.0.10' }],
                ['second', { status: 'current', current: '1.1.0', latest: '1.1.0' }]
            ])
        });
    });

    test('indicates no updates only when all checks completed without a newer tag', async () => {
        returnTags('1.0.1', '3.0.0-rc.1');
        const result = await checkPackageUpdates(new Map([['ahead', pin('ahead')]]));
        expect(result.updatesAvailable).toBe('false');
        expect(result.checkComplete).toBe(true);
        expect(result.packages.get('ahead')).toEqual({ status: 'current', current: '1.0.2', latest: '1.0.1' });
    });

    test('reports an update even if other lookups fail or return only prereleases', async () => {
        spawn.mockImplementationOnce(() => {
            throw new Error('secret remote details');
        });
        returnTags('v9.0.0-rc.1');
        returnTags('v2.0.0');
        const result = await checkPackageUpdates(
            new Map([
                ['failed', pin('failed')],
                ['preview', pin('preview')],
                ['new', pin('new')]
            ])
        );
        expect(result.updatesAvailable).toBe('true');
        expect(result.checkComplete).toBe(false);
        expect(result.latest).toEqual(new Map([['new', '2.0.0']]));
        expect(result.packages.get('failed')).toEqual({ status: 'skipped', reason: 'Git lookup failed' });
        expect(result.packages.get('preview')).toEqual({ status: 'skipped', reason: 'No stable version tags' });
    });

    test('does not contact Git for unsupported sources or compare labels as versions', async () => {
        const result = await checkPackageUpdates(
            new Map<string, PackageInfo>([
                ['branch', { ...pin('branch'), state: { branch: '1.0.2' } }],
                ['revision', { ...pin('revision'), state: { revision: '1.0.2' } }],
                ['pre', pin('pre', '2.0.0-beta')],
                ['local', { ...pin('local'), url: '/tmp/local' }],
                ['registry', { ...pin('registry'), kind: 'registry' }]
            ])
        );
        expect(spawn).not.toHaveBeenCalled();
        expect(result.updatesAvailable).toBe('unknown');
        expect(result.checkComplete).toBe(false);
        expect(result.latest.size).toBe(0);
        const unversioned = { status: 'skipped', reason: 'No stable pinned version' };
        const unsupported = { status: 'skipped', reason: 'Unsupported source' };
        expect([...result.packages]).toEqual([
            ['branch', unversioned],
            ['revision', unversioned],
            ['pre', unversioned],
            ['local', unsupported],
            ['registry', unsupported]
        ]);
    });

    test('treats a valid empty pin list as a complete check without network calls', async () => {
        await expect(checkPackageUpdates(new Map())).resolves.toEqual({
            updatesAvailable: 'false',
            newerCount: 0,
            checkComplete: true,
            latest: new Map(),
            packages: new Map()
        });
        expect(spawn).not.toHaveBeenCalled();
    });
});
