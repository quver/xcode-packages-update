import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { submitDependencies } from '../src/dependency-submission.js';
import { version } from '../package.json';

const options = {
    repository: 'owner/repo',
    token: 'test-secret',
    sha: 'a'.repeat(40),
    ref: 'refs/heads/main',
    runId: '123',
    project: 'apps/Swift Demo App.xcodeproj',
    workspace: ''
};
const endpoint = 'https://api.github.com/repos/owner/repo';
const file = 'apps/Swift Demo App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved';
const pin = {
    identity: 'example',
    kind: 'remoteSourceControl',
    location: 'https://github.com/Team/Example.git',
    state: { version: '1.2.3', revision: 'b'.repeat(40) }
};
const lock = { version: 3, pins: [pin] };
const request = vi.fn<typeof fetch>();
function accept(content = JSON.stringify(lock)) {
    request
        .mockResolvedValueOnce(new Response(content))
        .mockResolvedValueOnce(Response.json({ id: 4321, result: 'SUCCESS' }, { status: 201 }));
}
function snapshot(index = 1) {
    return JSON.parse(String(request.mock.calls[index][1]?.body));
}

beforeEach(() => {
    vi.stubGlobal('fetch', request);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    request.mockReset();
});

describe('publishing a dependency snapshot', () => {
    test('fetches the committed lockfile by SHA and submits all pins without guessing scope or relationships', async () => {
        const secondPin = {
            ...pin,
            identity: 'other',
            location: 'git@github.com:Owner/Other.git',
            state: { version: '2.0.0-beta.3+build.1' }
        };
        accept(JSON.stringify({ version: 2, pins: [pin, secondPin] }));
        await expect(submitDependencies(options)).resolves.toBe(4321);
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[0][0]).toBe(`${endpoint}/contents/${file.replaceAll(' ', '%20')}?ref=${options.sha}`);
        expect(request.mock.calls[1][0]).toBe(`${endpoint}/dependency-graph/snapshots`);
        for (const [index, [, init]] of request.mock.calls.entries()) {
            expect(init).toMatchObject({
                method: index ? 'POST' : 'GET',
                signal: expect.any(AbortSignal),
                redirect: 'error',
                headers: {
                    Accept: index ? 'application/vnd.github+json' : 'application/vnd.github.raw+json',
                    Authorization: 'Bearer test-secret',
                    'X-GitHub-Api-Version': '2026-03-10'
                }
            });
        }
        expect(snapshot()).toEqual({
            version: 0,
            sha: options.sha,
            ref: options.ref,
            scanned: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
            detector: { name: 'xcode-packages-update', version, url: 'https://github.com/quver/xcode-packages-update' },
            job: { id: '123', correlator: `xcode-packages-update:${file}` },
            manifests: {
                [file]: {
                    name: file,
                    file: { source_location: file },
                    resolved: {
                        'github.com/team/example': { package_url: 'pkg:swift/github.com/Team/Example@1.2.3' },
                        'github.com/owner/other': {
                            package_url: 'pkg:swift/github.com/Owner/Other@2.0.0-beta.3%2Bbuild.1'
                        }
                    }
                }
            }
        });
    });

    test('uses the workspace lockfile and accepts versioned legacy pins', async () => {
        const workspace = 'ios/#My? App.xcworkspace';
        const source = workspace + '/xcshareddata/swiftpm/Package.resolved';
        accept(JSON.stringify({ version: 1, object: { pins: [{ repositoryURL: pin.location, state: pin.state }] } }));
        await submitDependencies({ ...options, project: '', workspace });
        expect(request.mock.calls[0][0]).toBe(
            `${endpoint}/contents/ios/%23My%3F%20App.xcworkspace/xcshareddata/swiftpm/Package.resolved?ref=${options.sha}`
        );
        expect(snapshot().manifests[source].file.source_location).toBe(source);
        expect(snapshot().manifests[source].resolved).toEqual({
            'github.com/team/example': { package_url: 'pkg:swift/github.com/Team/Example@1.2.3' }
        });
    });

    test('preserves case on hosts with case-sensitive repository paths', async () => {
        accept(JSON.stringify({ version: 3, pins: [{ ...pin, location: 'https://example.test/Team/Example.git' }] }));
        await submitDependencies(options);
        expect(snapshot().manifests[file].resolved).toEqual({
            'example.test/Team/Example': { package_url: 'pkg:swift/example.test/Team/Example@1.2.3' }
        });
    });

    test('keeps the correlator stable across runs and distinct for two projects with the same basename', async () => {
        for (let i = 0; i < 3; i++) accept();
        await submitDependencies(options);
        await submitDependencies({ ...options, project: 'other/Swift Demo App.xcodeproj' });
        await submitDependencies({
            ...options,
            project: './apps//Swift Demo App.xcodeproj',
            sha: 'c'.repeat(40),
            runId: '456'
        });
        expect(snapshot(1).job.correlator).not.toBe(snapshot(3).job.correlator);
        expect(snapshot(5).job).toEqual({ id: '456', correlator: snapshot(1).job.correlator });
    });

    test.each([
        { project: '' },
        { workspace: 'Other.xcworkspace' },
        { project: '../App.xcodeproj' },
        { project: 'lib/../App.xcodeproj' },
        { project: '/App.xcodeproj' },
        { project: 'C:/App.xcodeproj' },
        { project: 'lib\\App.xcodeproj' },
        { project: 'App\n.xcodeproj' },
        { project: '.git/App.xcodeproj' },
        { project: 'App.xcworkspace' },
        { project: '', workspace: 'App.xcodeproj' },
        { sha: 'main' },
        { sha: 'a'.repeat(39) },
        { sha: 'a'.repeat(40) + '&ref=main' },
        { token: 'bad\nheader' },
        { repository: 'owner/..' }
    ])('refuses invalid context or project paths before contacting GitHub (%#)', async (invalid) => {
        await expect(submitDependencies({ ...options, ...invalid })).rejects.toThrow();
        expect(request).not.toHaveBeenCalled();
    });

    test.each([
        { state: { branch: 'main', revision: pin.state.revision } },
        { state: { branch: 'main', version: pin.state.version } },
        { state: { version: 'main' } },
        { state: { version: '1.0.0-..' } },
        { state: null },
        { kind: 'registry' },
        { kind: 'localSourceControl' },
        { kind: null },
        { location: '/tmp/dependency' },
        { location: 'https://github.com/root' },
        { location: 'https://github.com/Owner/other?token=test-secret' },
        { location: 'https://test-secret@github.com/Owner/other' },
        { location: 'https://user:test-secret@github.com/Owner/other' },
        { location: 'https://github.com/Team/Example' },
        { location: 'https://github.com/team/example' },
        { identity: 'EXAMPLE' }
    ])('withholds the whole snapshot when the second pin is unavailable or ambiguous (%#)', async (invalid) => {
        const incomplete = { ...pin, identity: 'other', location: 'https://github.com/Owner/other', ...invalid };
        accept(JSON.stringify({ version: 3, pins: [pin, incomplete] }));
        const result = submitDependencies(options);
        await expect(result).rejects.toThrow(/PURL|Ambiguous|invalid format/);
        await expect(result).rejects.not.toThrow(options.token);
        expect(request).toHaveBeenCalledOnce();
    });

    test.each([
        'malformed test-secret',
        '{"pins":[],"pins":[]}',
        '{"pins":[{"identity":"a","identity":"b"}]}',
        '{"pins":[],}',
        '{"pins":[],"object":{"pins":[]}}'
    ])('fails closed for malformed JSON or duplicate keys (%#)', async (content) => {
        accept(content);
        await expect(submitDependencies(options)).rejects.toThrow(/invalid/);
        expect(request).toHaveBeenCalledOnce();
    });

    test.each([
        new Response(null),
        new Response(Uint8Array.of(0xff)),
        new Response(new Uint8Array(16 * 1024 * 1024 + 1))
    ])('rejects empty, invalid UTF-8 and oversized responses (%#)', async (response) => {
        request.mockResolvedValueOnce(response);
        await expect(submitDependencies(options)).rejects.toThrow('read the committed');
        expect(request).toHaveBeenCalledOnce();
    });

    test.each([404, 403, 429])('handles HTTP %i with no retry or leaked response text', async (status) => {
        if (status !== 404) request.mockResolvedValueOnce(Response.json(lock));
        request.mockResolvedValueOnce(new Response(options.token, { status }));
        const result = submitDependencies(options);
        await expect(result).rejects.toThrow('HTTP ' + status);
        await expect(result).rejects.not.toThrow(options.token);
        expect(request).toHaveBeenCalledTimes(status === 404 ? 1 : 2);
    });

    test('does not resubmit an interrupted POST or log network errors', async () => {
        request.mockResolvedValueOnce(Response.json(lock)).mockRejectedValueOnce(new Error(options.token));
        const result = submitDependencies(options);
        await expect(result).rejects.toThrow('submit the dependency snapshot');
        await expect(result).rejects.not.toThrow(options.token);
        expect(request).toHaveBeenCalledTimes(2);
    });

    test.each(['sensitive test-secret', 'null', '{"id":"4321","result":"SUCCESS"}', '{"id":123,"result":"FAILURE"}'])(
        'checks GitHub confirmation without exposing private response fields (%#)',
        async (body) => {
            request
                .mockResolvedValueOnce(Response.json(lock))
                .mockResolvedValueOnce(new Response(body, { status: 201 }));
            const result = submitDependencies(options);
            await expect(result).rejects.toThrow('dependency snapshot');
            await expect(result).rejects.not.toThrow(options.token);
            expect(request).toHaveBeenCalledTimes(2);
        }
    );
});
