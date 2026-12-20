import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { triggerDependabotUpdate } from '../src/dependabot.js';

const endpoint = 'https://api.github.com/repos/octo-org/app/dependabot/updates';
const options = { repository: 'octo-org/app', token: 'test-secret', directory: '/' };
const job = {
    job_id: 9001,
    package_ecosystem: 'swift',
    directories: ['/'],
    target_branch: 'main',
    multi_ecosystem_group: null,
    html_url: 'https://github.com/octo-org/app/network/updates/9001',
    status: 'queued',
    pull_requests: [],
    errors: []
};
const request = vi.fn<typeof fetch>();

function respond(status: number, overrides: Record<string, unknown> = {}) {
    request.mockResolvedValueOnce(Response.json({ ...job, ...overrides }, { status }));
}

beforeEach(() => {
    vi.stubGlobal('fetch', request);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    request.mockReset();
});

describe('Dependabot update jobs', () => {
    test('submits one Swift entry without redirecting the token or polling by default', async () => {
        respond(201);
        await expect(triggerDependabotUpdate(options)).resolves.toEqual({
            outcome: 'started',
            jobId: 9001,
            url: job.html_url,
            status: 'queued',
            pullRequests: [],
            errors: []
        });
        expect(request).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledWith(endpoint, {
            method: 'POST',
            redirect: 'error',
            signal: expect.any(AbortSignal),
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: 'Bearer test-secret',
                'Content-Type': 'application/json',
                'User-Agent': 'xcode-packages-update',
                'X-GitHub-Api-Version': '2026-03-10'
            },
            body: JSON.stringify({ package_ecosystem: 'swift', directory: '/' })
        });
    });

    test('polls an existing job and preserves its outcome, PRs and safe error codes', async () => {
        vi.useFakeTimers();
        const branch = { target_branch: 'release/v1', directories: ['/app', '/tools'] };
        respond(202, branch);
        respond(200, { ...branch, status: 'in_progress' });
        respond(200, {
            ...branch,
            status: 'completed_with_errors',
            pull_requests: [24, 126],
            errors: [
                { type: 'dependency_file_not_found', message: options.token },
                { type: options.token, message: '::warning::unsafe' }
            ]
        });
        const pending = triggerDependabotUpdate({
            ...options,
            directory: '/app',
            targetBranch: 'release/v1',
            waitSeconds: 30
        });
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(pending).resolves.toEqual({
            outcome: 'existing',
            jobId: 9001,
            url: job.html_url,
            status: 'completed_with_errors',
            pullRequests: [24, 126],
            errors: ['dependency_file_not_found', 'unknown_error']
        });
        expect(request).toHaveBeenCalledTimes(3);
        expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
            package_ecosystem: 'swift',
            directory: '/app',
            target_branch: 'release/v1'
        });
        for (const [url, init] of request.mock.calls.slice(1)) {
            expect(url).toBe(`${endpoint}/9001`);
            expect(init).toMatchObject({ method: 'GET', redirect: 'error', body: undefined });
        }
    });

    test.each(['completed', 'failed', 'cancelled'])('returns a %s job even without PRs', async (status) => {
        respond(200, { status });
        await expect(triggerDependabotUpdate({ ...options, waitSeconds: 600 })).resolves.toMatchObject({
            outcome: 'finished',
            status,
            pullRequests: []
        });
        expect(request).toHaveBeenCalledOnce();
    });

    test.each([
        [403, 'Contents write'],
        [422, 'multi-ecosystem-groups'],
        [429, 'rate limit'],
        [503, 'HTTP 503']
    ] as const)('reports HTTP %i without exposing the response body or retrying', async (status, reason) => {
        request.mockResolvedValueOnce(new Response(options.token, { status }));
        const result = triggerDependabotUpdate(options);
        await expect(result).rejects.toThrow(reason);
        await expect(result).rejects.not.toThrow(options.token);
        expect(request).toHaveBeenCalledOnce();
    });

    test('does not retry after an interrupted POST or include network error details', async () => {
        request.mockRejectedValueOnce(new Error(options.token));
        await expect(triggerDependabotUpdate(options)).rejects.toThrow(
            /^Dependabot request failed to return a readable response\. Check the update log before retrying\.$/
        );
        expect(request).toHaveBeenCalledOnce();
    });

    test('bounds a stalled POST without resubmitting', async () => {
        const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
        request.mockRejectedValueOnce(new Error(options.token));
        await expect(triggerDependabotUpdate(options)).rejects.toThrow('timed out');
        expect(timeout).toHaveBeenCalledWith(15_000);
        expect(request).toHaveBeenCalledOnce();
    });

    test('does not send a GET when the runner wakes up past the deadline', async () => {
        vi.useFakeTimers();
        vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(3_000);
        respond(201);
        const pending = triggerDependabotUpdate({ ...options, waitSeconds: 2 });
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pending).resolves.toMatchObject({
            jobId: 9001,
            pollingError: expect.stringContaining('Timed out')
        });
        expect(request).toHaveBeenCalledOnce();
    });

    test('stops polling within the selected budget and keeps the last known state', async () => {
        vi.useFakeTimers();
        const timeout = vi.spyOn(AbortSignal, 'timeout');
        respond(201);
        respond(200, { status: 'in_progress', pull_requests: [27] });
        const pending = triggerDependabotUpdate({ ...options, waitSeconds: 2 });
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pending).resolves.toMatchObject({
            jobId: 9001,
            url: job.html_url,
            outcome: 'started',
            status: 'in_progress',
            pullRequests: [27],
            pollingError: expect.stringContaining('Timed out')
        });
        expect(timeout).toHaveBeenLastCalledWith(1_000);
        expect(request).toHaveBeenCalledTimes(2);
    });

    test.each([
        [200, { job_id: 42 }, 'invalid Dependabot job'],
        [201, {}, 'HTTP 201'],
        [429, {}, 'rate limit']
    ] as const)('keeps the original job after a bad poll (HTTP %i)', async (status, data, message) => {
        vi.useFakeTimers();
        respond(201);
        respond(status, data);
        const pending = triggerDependabotUpdate({ ...options, waitSeconds: 30 });
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(pending).resolves.toMatchObject({
            jobId: 9001,
            status: 'queued',
            pollingError: expect.stringContaining(message)
        });
        expect(request).toHaveBeenCalledTimes(2);
    });

    test.each([
        { job_id: 0 },
        { job_id: 1.5 },
        { job_id: '9001' },
        { status: options.token },
        { package_ecosystem: 'npm' },
        { multi_ecosystem_group: 'frontend' },
        { target_branch: 'other' },
        { html_url: null },
        { html_url: `${job.html_url}?${options.token}` },
        { html_url: 'https://evil.example/network/updates/9001' },
        { pull_requests: [Number.MAX_SAFE_INTEGER + 1] },
        { pull_requests: null },
        { errors: 'untrusted' }
    ])('rejects malformed or unrelated job fields (%#)', async (overrides) => {
        respond(201, overrides);
        await expect(triggerDependabotUpdate({ ...options, targetBranch: 'main' })).rejects.toThrow(
            'invalid Dependabot job'
        );
        expect(request).toHaveBeenCalledOnce();
    });

    test('discards raw JSON parsing errors from a malformed success response', async () => {
        request.mockResolvedValueOnce(new Response(options.token, { status: 201 }));
        await expect(triggerDependabotUpdate(options)).rejects.toThrow('failed to return a readable response');
        expect(request).toHaveBeenCalledOnce();
    });

    test('rejects a null job', async () => {
        request.mockResolvedValueOnce(Response.json(null, { status: 201 }));
        await expect(triggerDependabotUpdate(options)).rejects.toThrow('invalid Dependabot job');
    });

    test.each([
        { repository: 'owner/..' },
        { repository: 'org/foo?path' },
        { repository: 'other.example/user/repo' },
        { token: '' },
        { token: 'bad\nheader' },
        { directory: 'invalid' },
        { directory: '/a/../outside' },
        { targetBranch: '' },
        { targetBranch: 'invalid branch' },
        { waitSeconds: -1 },
        { waitSeconds: 0.1 },
        { waitSeconds: 601 }
    ])('rejects invalid options before any network call (%#)', async (overrides) => {
        await expect(triggerDependabotUpdate({ ...options, ...overrides })).rejects.toThrow();
        expect(request).not.toHaveBeenCalled();
    });
});
