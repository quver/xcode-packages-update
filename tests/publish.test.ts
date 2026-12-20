import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { run } from '../src/main.js';
import { checkResult } from '../src/publish.js';
import { type DependabotResult, triggerDependabotUpdate } from '../src/dependabot.js';

const { inputs, outputs, warn, secret } = vi.hoisted(() => ({
    inputs: new Map<string, string>(),
    outputs: new Map<string, string>(),
    warn: vi.fn(),
    secret: vi.fn()
}));
vi.mock('@actions/core', () => ({
    getInput: (name: string) => inputs.get(name) ?? '',
    setOutput: (name: string, value: string) => outputs.set(name, value),
    info: vi.fn(),
    warning: warn,
    setSecret: secret
}));
vi.mock('../src/dependabot.js', () => ({ triggerDependabotUpdate: vi.fn() }));

const repository = 'owner/repo';
const job: DependabotResult = {
    outcome: 'finished',
    jobId: 12,
    url: 'https://github.com/owner/repo/network/updates/12',
    status: 'completed',
    pullRequests: [],
    errors: []
};
const trigger = vi.mocked(triggerDependabotUpdate);
function event(data: unknown) {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(data));
}

beforeEach(() => {
    inputs.clear();
    outputs.clear();
    vi.stubEnv('GITHUB_SERVER_URL', 'https://github.com');
    vi.stubEnv('GITHUB_REPOSITORY', repository);
    vi.stubEnv('GITHUB_SHA', 'a'.repeat(40));
    vi.stubEnv('GITHUB_RUN_ID', '123');
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '1');
    vi.stubEnv('GITHUB_REF', 'refs/heads/main');
    vi.stubEnv('GITHUB_REF_PROTECTED', 'true');
    vi.stubEnv('GITHUB_EVENT_NAME', 'schedule');
    vi.stubEnv('GITHUB_EVENT_PATH', 'event.json');
    event({ repository: { default_branch: 'main', full_name: repository } });
    inputs.set('mode', 'publish');
    inputs.set('update_provider', 'dependabot');
    inputs.set('check_result', checkResult({ updatesAvailable: 'true', checkComplete: true }));
    inputs.set('github_token', 'test-secret');
    trigger.mockResolvedValue(job);
});

afterEach(() => {
    expect(JSON.stringify([...outputs])).not.toContain('test-secret');
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.unstubAllEnvs();
});

describe('publishing a release check', () => {
    test('requests the Swift entry once without a checkout and accepts completion without PRs', async () => {
        await run();
        expect(trigger).toHaveBeenCalledExactlyOnceWith({
            repository,
            token: 'test-secret',
            directory: '/',
            targetBranch: undefined,
            waitSeconds: 0
        });
        expect(secret).toHaveBeenCalledWith('test-secret');
        expect(warn).not.toHaveBeenCalled();
        expect(Object.fromEntries(outputs)).toMatchObject({
            dependenciesChanged: 'false',
            checkComplete: 'true',
            updatesAvailable: 'true',
            dependabot_job_id: '12',
            dependabot_job_url: job.url,
            dependabot_status: 'completed',
            dependabot_outcome: 'finished',
            dependabot_pull_requests: '[]',
            dependabot_errors: '[]'
        });
    });

    test('reports partial coverage and links pull requests while keeping the target under workflow control', async () => {
        inputs.set('dependabot_directory', '/app');
        inputs.set('dependabot_target_branch', 'release');
        inputs.set('dependabot_wait_seconds', '60');
        const result = JSON.parse(checkResult({ updatesAvailable: 'true', checkComplete: false }));
        inputs.set('check_result', JSON.stringify({ ...result, directory: '/other', targetBranch: 'other' }));
        trigger.mockResolvedValue({ ...job, pullRequests: [11, 13] });
        await run();
        expect(trigger).toHaveBeenCalledExactlyOnceWith({
            repository,
            token: 'test-secret',
            directory: '/app',
            targetBranch: 'release',
            waitSeconds: 60
        });
        expect(outputs.get('summary')).toContain('https://github.com/owner/repo/pull/13');
        expect(outputs.get('dependabot_pull_requests')).toBe('[11,13]');
        expect(outputs.get('checkComplete')).toBe('false');
        expect(warn).toHaveBeenCalledOnce();
    });

    test.each([
        ['false', true, 'No newer'],
        ['unknown', false, 'unknown']
    ] as const)('skips %s results even without a token', async (updatesAvailable, checkComplete, text) => {
        inputs.delete('github_token');
        inputs.set('check_result', checkResult({ updatesAvailable, checkComplete }));
        await run();
        expect(trigger).not.toHaveBeenCalled();
        expect(outputs.get('summary')).toContain(text);
        expect(warn).toHaveBeenCalledTimes(checkComplete ? 0 : 1);
    });
    test.each([
        ['GITHUB_EVENT_NAME', 'pull_request'],
        ['GITHUB_EVENT_NAME', 'pull_request_target'],
        ['GITHUB_EVENT_NAME', 'workflow_run'],
        ['GITHUB_EVENT_NAME', undefined],
        ['GITHUB_REF', 'refs/tags/main'],
        ['GITHUB_REF', 'refs/heads/feature'],
        ['GITHUB_REF', undefined],
        ['GITHUB_REF_PROTECTED', 'false'],
        ['GITHUB_SERVER_URL', 'https://other.invalid'],
        ['GITHUB_REPOSITORY', ''],
        ['GITHUB_SHA', ''],
        ['GITHUB_RUN_ID', ''],
        ['GITHUB_RUN_ATTEMPT', '']
    ])('refuses unsafe context %s=%s', async (key, value) => {
        vi.stubEnv(key, value);
        await expect(run()).rejects.toThrow('default branch');
        expect(trigger).not.toHaveBeenCalled();
    });

    test.each(['repository', 'ref', 'sha', 'runId', 'attempt'])(
        'rejects a mismatched %s in the check result',
        async (key) => {
            const result = JSON.parse(inputs.get('check_result')!);
            inputs.set('check_result', JSON.stringify({ ...result, [key]: 'other' }));
            await expect(run()).rejects.toThrow('does not match');
            expect(trigger).not.toHaveBeenCalled();
        }
    );

    test.each([null, {}, { repository: { default_branch: 'main', full_name: 'other/repo' } }])(
        'requires repository details in the event',
        async (data) => {
            event(data);
            await expect(run()).rejects.toThrow('default branch');
            expect(trigger).not.toHaveBeenCalled();
        }
    );

    test.each([
        ['update_provider', 'native'],
        ['github_token', ''],
        ['dependabot_wait_seconds', '601'],
        ['dependabot_wait_seconds', '5.2'],
        ['check_result', '{'],
        ['check_result', 'null'],
        ['mode', 'update'],
        ['mode', 'check'],
        ['mode', 'validate'],
        ['mode', 'report']
    ])('rejects invalid publication inputs %s=%s before any other work', async (key, value) => {
        inputs.set(key, value);
        await expect(run()).rejects.toThrow(/publish|check_result|dependabot_wait_seconds/i);
        expect(trigger).not.toHaveBeenCalled();
    });
    test.each([
        ['unknown', true],
        ['false', false],
        ['true', 'false'],
        [true, true]
    ])('checks availability %s and completeness %s', async (updatesAvailable, checkComplete) => {
        const result = JSON.parse(inputs.get('check_result')!);
        inputs.set('check_result', JSON.stringify({ ...result, updatesAvailable, checkComplete }));
        await expect(run()).rejects.toThrow('Invalid release check flags');
        expect(trigger).not.toHaveBeenCalled();
    });
    test.each([{ status: 'failed' as const }, { errors: ['update_failed'] }, { pollingError: 'Timed out' }])(
        'preserves the job when reporting a failure',
        async (details) => {
            trigger.mockResolvedValue({ ...job, ...details });
            await expect(run()).rejects.toThrow(/Timed out|Dependabot reported/);
            expect(trigger).toHaveBeenCalledOnce();
            expect(outputs.get('dependabot_job_url')).toBe(job.url);
        }
    );
});
