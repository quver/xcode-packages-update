import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExecOptions } from '@actions/exec';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { run } from '../src/main.js';
import { lockfilePath } from '../src/project-paths.js';
import { readGitHubFiles } from '../src/github-files.js';
import { publishNative } from '../src/native-pull-request.js';

const { inputs, outputs, exec } = vi.hoisted(() => ({
    inputs: new Map<string, string>(),
    outputs: new Map<string, string>(),
    exec: vi.fn<(command: string, args: string[], options: ExecOptions) => Promise<number>>()
}));
vi.mock('@actions/core', () => ({
    getInput: (name: string) => inputs.get(name) ?? '',
    setOutput: (name: string, value: string) => outputs.set(name, value),
    saveState: vi.fn(),
    setSecret: vi.fn(),
    info: vi.fn()
}));
vi.mock('@actions/exec', () => ({ exec }));
vi.mock('../src/github-files.js', () => ({ readGitHubFiles: vi.fn() }));
vi.mock('../src/native-pull-request.js', () => ({ publishNative: vi.fn() }));

const project = 'TestApp.xcodeproj';
const definition = project + '/project.pbxproj';
const lockfile = lockfilePath(project, false);
const fixture = path.join(import.meta.dirname, 'fixtures', 'TestApp');
const source = fs.readFileSync(path.join(fixture, definition), 'utf8');
const pinned = fs.readFileSync(path.join(fixture, lockfile), 'utf8').replace('"1.0.0"', '"1.2.1"');
const edited = source.replace('minimumVersion = 1.0.0;', 'minimumVersion = 1.2.1;');
const sha = 'a'.repeat(40);
const repository = { full_name: 'owner/app', default_branch: 'main' };
let temp: string;
let artifact: string;

beforeEach(async () => {
    inputs.clear();
    outputs.clear();
    vi.resetAllMocks();
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-flow-')));
    const checkout = path.join(temp, 'checkout');
    const event = path.join(temp, 'event.json');
    artifact = path.join(temp, 'proposal.json');
    fs.cpSync(fixture, checkout, { recursive: true });
    fs.writeFileSync(path.join(checkout, lockfile), pinned);
    fs.writeFileSync(event, JSON.stringify({ repository }));
    const platform = vi.spyOn(os, 'platform').mockReturnValue('darwin');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(checkout);
    vi.stubEnv('RUNNER_TEMP', temp);
    vi.stubEnv('GITHUB_EVENT_PATH', event);
    vi.stubEnv('GITHUB_SERVER_URL', 'https://github.com');
    vi.stubEnv('GITHUB_EVENT_NAME', 'schedule');
    vi.stubEnv('GITHUB_REF_PROTECTED', 'true');
    vi.stubEnv('GITHUB_REPOSITORY', repository.full_name);
    vi.stubEnv('GITHUB_SHA', sha);
    vi.stubEnv('GITHUB_REF', 'refs/heads/main');
    vi.stubEnv('GITHUB_RUN_ID', '42');
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '1');
    inputs.set('project_file', project);
    inputs.set('update_strategy', 'minimum');
    inputs.set('native_proposal_path', artifact);
    exec.mockImplementationOnce(async (_command, _args, { cwd }) => {
        fs.writeFileSync(path.join(cwd!, lockfile), pinned);
        return 0;
    }).mockImplementationOnce(async (_command, args, { cwd }) => {
        expect(args).toContain('-disableAutomaticPackageResolution');
        expect(fs.readFileSync(path.join(cwd!, definition), 'utf8')).toBe(edited);
        return 0;
    });
    await run();
    expect(outputs.get('dependenciesChanged')).toBe('false');
    expect(outputs.get('requirementsChanged')).toBe('true');

    // Publish in a fresh job without a checkout. Only the artifact and digest cross jobs.
    platform.mockReturnValue('linux');
    cwd.mockReturnValue(fs.mkdtempSync(path.join(temp, 'empty-')));
    inputs.set('mode', 'publish');
    inputs.set('update_provider', 'native');
    inputs.set('github_token', 'test-token');
    inputs.set('native_proposal_sha256', outputs.get('native_proposal_sha256')!);
    outputs.clear();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(temp, { recursive: true, force: true });
});

test('publishes only the validated minimum from the macOS update on Linux', async () => {
    vi.mocked(readGitHubFiles).mockResolvedValue({
        baseTree: 'b'.repeat(40),
        files: new Map([
            [lockfile, pinned],
            [definition, source]
        ])
    });
    vi.mocked(publishNative).mockResolvedValue(17);
    await run();
    expect(readGitHubFiles).toHaveBeenCalledExactlyOnceWith(expect.anything(), sha, [lockfile, definition]);
    expect(publishNative).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ files: [{ path: definition, content: edited }] })
    );
    expect(outputs.get('native_pull_request')).toBe('17');
    expect(exec).toHaveBeenCalledTimes(2);
});

test.each(['tampered artifact', 'pull request'])('rejects a %s before GitHub access', async (reason) => {
    if (reason === 'pull request') vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request');
    else fs.appendFileSync(artifact, ' ');
    await expect(run()).rejects.toThrow(
        reason === 'pull request' ? /protected default branch/ : /native_proposal_sha256/
    );
    expect(readGitHubFiles).not.toHaveBeenCalled();
    expect(publishNative).not.toHaveBeenCalled();
});
