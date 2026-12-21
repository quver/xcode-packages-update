import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { run } from '../src/main.js';
import { verifyNativeProposal } from '../src/native-proposal.js';
import { publishNative } from '../src/native-pull-request.js';
import { checkResult, publish } from '../src/publish.js';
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
vi.mock('../src/dependabot.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/dependabot.js')>()),
    triggerDependabotUpdate: vi.fn()
}));

vi.mock('../src/native-proposal.js', () => ({ verifyNativeProposal: vi.fn() }));
vi.mock('../src/native-pull-request.js', () => ({ publishNative: vi.fn() }));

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
    vi.unstubAllGlobals();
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
        ['update_provider', 'invalid'],
        ['update_provider', 'native'],
        ['native_proposal_path', 'proposal'],
        ['native_proposal_sha256', 'digest'],
        ['update_provider', ''],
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

describe('dependency submission', () => {
    const request = vi.fn<typeof fetch>();
    beforeEach(() => {
        vi.stubGlobal('fetch', request);
        request
            .mockResolvedValueOnce(
                Response.json({
                    version: 3,
                    pins: [
                        {
                            identity: 'example',
                            kind: 'remoteSourceControl',
                            location: 'https://github.com/owner/example',
                            state: { version: '1.0.0' }
                        }
                    ]
                })
            )
            .mockResolvedValueOnce(Response.json({ id: 42, result: 'SUCCESS' }, { status: 201 }));
        inputs.set('dependency_submission', 'true');
        inputs.set('project_file', 'MyApp.xcodeproj');
    });

    test('submits independently of Dependabot and ignores untrusted lockfile and target details from check_result', async () => {
        inputs.delete('update_provider');
        const result = JSON.parse(inputs.get('check_result')!);
        inputs.set('check_result', JSON.stringify({ ...result, project_file: 'Other.xcodeproj', pins: [] }));
        await run();
        expect(trigger).not.toHaveBeenCalled();
        expect(secret).toHaveBeenCalledWith('test-secret');
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[0][0]).toContain('/contents/MyApp.xcodeproj/');
        expect(request.mock.calls[1][1]?.body).toContain('pkg:swift/github.com/owner/example@1.0.0');
        expect(Object.fromEntries(outputs)).toMatchObject({
            dependency_snapshot_id: '42',
            summary: 'Submitted dependency snapshot 42.',
            dependenciesChanged: 'false'
        });
    });

    test.each([
        ['true', true, true],
        ['false', true, false],
        ['unknown', false, false],
        ['true', false, true]
    ] as const)(
        'submits the complete committed lockfile with updatesAvailable=%s and checkComplete=%s',
        async (updatesAvailable, checkComplete, updates) => {
            inputs.set('check_result', checkResult({ updatesAvailable, checkComplete }));
            inputs.delete('project_file');
            inputs.set('workspace_file', 'MyApp.xcworkspace');
            await run();
            expect(request.mock.calls[0][0]).toContain(
                '/contents/MyApp.xcworkspace/xcshareddata/swiftpm/Package.resolved'
            );
            expect(outputs.get('dependency_snapshot_id')).toBe('42');
            expect(outputs.get('summary')).toContain('Submitted dependency snapshot 42.');
            expect(outputs.get('summary')).toContain(updates ? 'Dependabot job 12' : 'Skipped Dependabot');
            expect(warn).toHaveBeenCalledTimes(checkComplete ? 0 : 1);
            expect(trigger).toHaveBeenCalledTimes(updates ? 1 : 0);
        }
    );

    test('leaves submission off by default even if the workflow specifies a project', async () => {
        inputs.set('dependency_submission', 'false');
        await run();
        expect(trigger).toHaveBeenCalledOnce();
        expect(request).not.toHaveBeenCalled();
        expect(outputs.has('dependency_snapshot_id')).toBe(false);
    });

    test.each([
        ['update_provider', 'invalid'],
        ['update_provider', 'native'],
        ['native_proposal_path', 'proposal'],
        ['native_proposal_sha256', 'digest'],
        ['github_token', ''],
        ['project_file', ''],
        ['dependabot_directory', '../other'],
        ['dependabot_wait_seconds', '-5'],
        ['dependency_submission', 'yes']
    ])('validates %s before either write', async (key, value) => {
        inputs.set(key, value);
        await expect(run()).rejects.toThrow();
        expect(trigger).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
    });

    test('keeps the accepted snapshot ID when a later update request fails', async () => {
        trigger.mockRejectedValueOnce(new Error('Dependabot request failed'));
        await expect(run()).rejects.toThrow('Dependabot request failed');
        expect(outputs.get('dependency_snapshot_id')).toBe('42');
        expect(request).toHaveBeenCalledTimes(2);
    });

    test('stops before the update request if a combined submission fails', async () => {
        request.mockReset().mockResolvedValueOnce(Response.json({ pins: [{ identity: 'branch' }] }));
        await expect(run()).rejects.toThrow('versioned Swift PURL');
        expect(request).toHaveBeenCalledOnce();
        expect(trigger).not.toHaveBeenCalled();
        expect(outputs.has('dependency_snapshot_id')).toBe(false);
    });

    test('verifies the upstream SHA before even reading a remote lockfile', async () => {
        vi.stubEnv('GITHUB_SHA', 'b'.repeat(40));
        await expect(run()).rejects.toThrow('does not match');
        expect(request).not.toHaveBeenCalled();
        expect(trigger).not.toHaveBeenCalled();
    });

    test('does not allow submission in local modes', async () => {
        inputs.clear();
        inputs.set('mode', 'update');
        inputs.set('dependency_submission', 'true');
        await expect(run()).rejects.toThrow('only allowed in publish');
        expect(request).not.toHaveBeenCalled();
    });
});

describe('native updates', () => {
    const proposal = { baseTree: 'b'.repeat(40), lockfile: 'Package.resolved', files: [], summary: '' };
    beforeEach(() => {
        inputs.set('update_provider', 'native');
        inputs.set('native_proposal_path', 'proposal.json');
        inputs.set('native_proposal_sha256', 'digest');
        inputs.delete('check_result');
        vi.mocked(verifyNativeProposal).mockResolvedValue(proposal);
        vi.mocked(publishNative).mockResolvedValue(17);
    });

    test('publishes the validated proposal independently of check and Dependabot', async () => {
        await run();
        const expected = {
            repository,
            token: 'test-secret',
            sha: 'a'.repeat(40),
            ref: 'refs/heads/main',
            runId: '123',
            attempt: '1'
        };
        expect(verifyNativeProposal).toHaveBeenCalledExactlyOnceWith(expected);
        expect(publishNative).toHaveBeenCalledExactlyOnceWith(expected, proposal);
        expect(secret).toHaveBeenCalledWith('test-secret');
        expect(trigger).not.toHaveBeenCalled();
        expect(outputs.has('updatesAvailable')).toBe(false);
        expect(Object.fromEntries(outputs)).toMatchObject({
            native_pull_request: '17',
            native_pull_request_url: 'https://github.com/owner/repo/pull/17',
            summary: 'Swift package update [#17](https://github.com/owner/repo/pull/17).'
        });
    });

    test('reports an empty diff without a pull request', async () => {
        vi.mocked(publishNative).mockResolvedValueOnce(undefined);
        await run();
        expect(outputs.get('summary')).toBe('No changes to publish.');
        expect(outputs.has('native_pull_request')).toBe(false);
    });

    test('rejects inappropriate inputs and untrusted runs before opening proposals', async () => {
        inputs.set('update_provider', 'dependabot');
        inputs.delete('native_proposal_path');
        inputs.delete('native_proposal_sha256');
        inputs.set('update_strategy', 'patch');
        await expect(publish()).rejects.toThrow('Only native publishing');
        inputs.set('update_provider', 'native');
        inputs.set('native_proposal_path', 'proposal.json');
        await expect(publish()).rejects.toThrow('native_proposal_sha256');
        inputs.set('native_proposal_sha256', 'digest');
        vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request_target');
        await expect(publish()).rejects.toThrow('default branch');
        expect(verifyNativeProposal).not.toHaveBeenCalled();
    });

    test('requires a valid workflow event', async () => {
        vi.spyOn(fs, 'readFileSync').mockReturnValue('{');
        await expect(run()).rejects.toThrow('GitHub event');
        expect(verifyNativeProposal).not.toHaveBeenCalled();
    });

    test('validates both upstream results before any combined graph and PR writes', async () => {
        const fetch = vi.fn<typeof globalThis.fetch>();
        vi.stubGlobal('fetch', fetch);
        inputs.set('dependency_submission', 'true');
        inputs.set('project_file', 'MyApp.xcodeproj');
        await expect(run()).rejects.toThrow('check_result');
        inputs.set('check_result', checkResult({ updatesAvailable: 'false', checkComplete: true }));
        vi.mocked(verifyNativeProposal).mockRejectedValueOnce(new Error('Invalid proposal'));
        await expect(run()).rejects.toThrow('Invalid proposal');
        expect(fetch).not.toHaveBeenCalled();
        expect(publishNative).not.toHaveBeenCalled();
        fetch
            .mockResolvedValueOnce(Response.json({ version: 3, pins: [] }))
            .mockResolvedValueOnce(Response.json({ id: 42, result: 'SUCCESS' }, { status: 201 }));
        await run();
        expect(outputs.get('dependency_snapshot_id')).toBe('42');
        expect(outputs.get('native_pull_request')).toBe('17');
        expect(trigger).not.toHaveBeenCalled();
    });
});
