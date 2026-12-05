import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { getLatestVersions } from '../src/report-git.js';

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

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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

    test('terminates the Git process group at the deadline and waits for close', async () => {
        vi.useFakeTimers();
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const settled = vi.fn();
        const versions = getLatestVersions(new Map([['remote', remote('remote')]])).then(settled);

        await vi.advanceTimersByTimeAsync(15_000);
        expect(kill).toHaveBeenCalledWith(-git.pid!, 'SIGKILL');
        expect(git.stdout.destroyed).toBe(true);
        expect(git.stderr.destroyed).toBe(true);
        expect(settled).not.toHaveBeenCalled();

        git.emit('close', null);
        await versions;
        expect(settled).toHaveBeenCalledWith(new Map());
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
        const packages = new Map(Array.from({ length: 130 }, (_, index) => [String(index), remote(String(index))]));
        const running: GitProcess[] = [];
        spawn.mockImplementation(() => {
            const git = new GitProcess();
            running.push(git);
            return git;
        });

        const versions = getLatestVersions(packages);
        for (let completed = 0; completed < 128; completed += 8) {
            expect(running).toHaveLength(completed + 8);
            for (const git of running.slice(completed)) git.emit('close', 0);
            await Promise.resolve();
        }

        await expect(versions).resolves.toEqual(new Map());
        expect(spawn).toHaveBeenCalledTimes(128);
    });

    test('stops scheduling repositories when the shared deadline expires', async () => {
        vi.useFakeTimers();
        const now = vi.spyOn(performance, 'now').mockReturnValue(0);
        const running = Array.from({ length: 8 }, () => new GitProcess());
        for (const git of running) spawn.mockReturnValueOnce(git);
        const packages = new Map(Array.from({ length: 9 }, (_, index) => [String(index), remote(String(index))]));
        const versions = getLatestVersions(packages);
        now.mockReturnValue(30_000);
        for (const git of running) git.emit('close', 0);

        await expect(versions).resolves.toEqual(new Map());
        expect(spawn).toHaveBeenCalledTimes(8);
    });
});
