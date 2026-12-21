import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { nativeArtifact, verifyNativeProposal } from '../src/native-proposal.js';

const { inputs, readGitHubFiles } = vi.hoisted(() => ({ inputs: new Map<string, string>(), readGitHubFiles: vi.fn() }));
vi.mock('@actions/core', () => ({ getInput: (name: string) => inputs.get(name) ?? '' }));
vi.mock('../src/github-files.js', () => ({ readGitHubFiles }));

const context = { repository: 'org/project', sha: 'a'.repeat(40), ref: 'refs/heads/main', runId: '12', attempt: '1' };
const credentials = { ...context, token: 'private' };
const project = 'TestApp/TestApp.xcodeproj';
const projectFile = project + '/project.pbxproj';
const lockfile = project + '/project.xcworkspace/xcshareddata/swiftpm/Package.resolved';
const root = path.join(import.meta.dirname, 'fixtures');
const base = fs.readFileSync(path.join(root, lockfile), 'utf8');
const changed = base.replace('1.0.0', '1.2.1');
const originalProject = fs.readFileSync(path.join(root, projectFile), 'utf8');
const updatedProject = originalProject.replace('minimumVersion = 1.0.0;', 'minimumVersion = 1.2.1;');
let temp: string;
let file: string;

beforeEach(() => {
    inputs.clear();
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-test-')));
    vi.stubEnv('RUNNER_TEMP', temp);
    file = path.join(temp, 'proposal.json');
    inputs.set('native_proposal_path', file);
    inputs.set('project_file', project);
    readGitHubFiles.mockReset();
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(temp, { recursive: true, force: true });
});

function create(
    metadata = new Map([[projectFile, originalProject]]),
    edits = new Map<string, string>(),
    resolved = changed,
    original = base
) {
    const absolute = (map: Map<string, string>) =>
        new Map(Array.from(map, ([name, text]) => [path.join(root, name), text]));
    const artifact = nativeArtifact(
        root,
        {
            metadata: absolute(metadata),
            projects: absolute(edits),
            original: Buffer.from(original),
            lock: Buffer.from(resolved)
        },
        context
    );
    expect(artifact.content).not.toContain('PBXProject');
    fs.writeFileSync(file, artifact.content);
    inputs.set('native_proposal_sha256', artifact.sha256);
    const saved = JSON.parse(artifact.content);
    readGitHubFiles.mockResolvedValue({
        baseTree: 'a'.repeat(40),
        files: new Map([[saved.lockfile, original], ...metadata])
    });
    return saved;
}
function replace(content: string) {
    fs.writeFileSync(file, content);
    inputs.set('native_proposal_sha256', createHash('sha256').update(content).digest('hex'));
}

test('replays approved project edits against the trusted SHA, including a requirement-only change', async () => {
    inputs.set('update_strategy', 'minimum');
    const edits = new Map([[projectFile, updatedProject]]);
    create(undefined, edits);
    const proposal = await verifyNativeProposal(credentials);
    expect(readGitHubFiles).toHaveBeenCalledWith(credentials, context.sha, [lockfile, projectFile]);
    expect(proposal.files).toEqual([
        { path: projectFile, content: updatedProject },
        { path: lockfile, content: changed }
    ]);
    expect(proposal.summary).toContain('swift-algorithms requirement: 1.0.0 → 1.2.1');
    create(undefined, edits, changed, changed);
    expect((await verifyNativeProposal(credentials)).files).toEqual([{ path: projectFile, content: updatedProject }]);
    create(new Map([[projectFile, updatedProject]]), undefined, changed, changed);
    expect((await verifyNativeProposal(credentials)).files).toEqual([]);
});

test('accepts a lockfile-only proposal under the checkout and describes additions and removals', async () => {
    vi.stubEnv('RUNNER_TEMP', undefined);
    vi.spyOn(process, 'cwd').mockReturnValue(temp);
    const replacement = changed.replace('swift-numerics', 'swift-next');
    create(undefined, undefined, replacement);
    const proposal = await verifyNativeProposal(credentials);
    expect(proposal.files).toEqual([{ path: lockfile, content: replacement }]);
    expect(proposal.summary).toContain('swift-next: added');
    expect(proposal.summary).toContain('swift-numerics: 1.0.2 → removed');
});

test('rejects stale inputs, invalid bytes or an artifact from another attempt before GitHub reads', async () => {
    const saved = create();
    await expect(verifyNativeProposal({ ...credentials, attempt: '2' })).rejects.toThrow(/workflow run/);
    inputs.set('update_strategy', 'major');
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/workflow run/);
    inputs.delete('update_strategy');
    fs.appendFileSync(file, ' ');
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/sha256/);
    replace('{');
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/Invalid native/);
    for (const override of [
        { version: 0 },
        { lockfile: 'other' },
        { scheme: 'other' },
        { metadata: null },
        { metadata: [1] },
        { metadata: ['../' + projectFile] },
        { metadata: ['bad\n'] },
        { metadata: ['.github/workflows/test.yml'] },
        { metadata: [projectFile, projectFile] },
        { resolved: 42 },
        { resolved: '{"pins":[],"pins":[]}' }
    ]) {
        replace(JSON.stringify({ ...saved, ...override }));
        await expect(verifyNativeProposal(credentials)).rejects.toThrow(/Native proposal/);
    }
    expect(readGitHubFiles).not.toHaveBeenCalled();
});
test('refuses oversized artifact exports', () => {
    expect(() => create(undefined, undefined, ' '.repeat(32 * 1024 * 1024))).toThrow(/size limit/);
});
test('checks base contents, policy and the exact Xcode result', async () => {
    const saved = create();
    readGitHubFiles.mockResolvedValueOnce({
        baseTree: context.sha,
        files: new Map([
            [projectFile, originalProject + ' '],
            [lockfile, base]
        ])
    });
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/committed base/);
    inputs.set('ignored_packages', 'swift-algorithms');
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/ignored_packages/);
    inputs.delete('ignored_packages');
    replace(JSON.stringify({ ...saved, resolved: changed.replace('1.2.1', '1.3.0') }));
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/validated by Xcode/);
    inputs.set('update_strategy', 'minimum');
    create(undefined, new Map([[projectFile, updatedProject + '\nmalicious']]));
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/validated by Xcode/);
    create(undefined, undefined, changed, '{"pins":[],"pins":[]}');
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/committed base/);
});
test('uses only projects in the committed workspace and requires the shared scheme', async () => {
    const workspace = 'TestWorkspce/TestWorkspace.xcworkspace';
    const member = 'TestWorkspce/TestWorkspce.xcodeproj';
    const file = workspace + '/contents.xcworkspacedata';
    const scheme = member + '/xcshareddata/xcschemes/TestWorkspce.xcscheme';
    const definition = member + '/project.pbxproj';
    const metadata = new Map(
        [file, scheme, definition].map((name) => [name, fs.readFileSync(path.join(root, name), 'utf8')])
    );
    inputs.delete('project_file');
    inputs.set('workspace_file', workspace);
    expect(() => create()).toThrow(/same shared/);
    inputs.set('scheme', 'TestWorkspce');
    const saved = create(metadata);
    expect((await verifyNativeProposal(credentials)).files).toEqual([{ path: saved.lockfile, content: changed }]);
    create(new Map([...metadata, [projectFile, originalProject]]));
    await expect(verifyNativeProposal(credentials)).rejects.toThrow(/outside/);
    for (const [missing, message] of [
        [scheme, /shared scheme/],
        [definition, /Missing committed Xcode/],
        [file, /verify all/]
    ] as const) {
        const incomplete = new Map(metadata);
        incomplete.delete(missing);
        create(incomplete);
        await expect(verifyNativeProposal(credentials)).rejects.toThrow(message);
    }
    for (const ref of ['absolute:/Other.xcodeproj', 'container:Package.swift']) {
        create(new Map(metadata).set(file, '<FileRef location="' + ref + '"/>'));
        await expect(verifyNativeProposal(credentials)).rejects.toThrow(/verify all/);
    }
});

test('keeps the byte-order mark and reports a same-version revision change', async () => {
    const original = '\uFEFF' + base;
    const revised = original.replace('b14b7f4c', 'a14b7f4c');
    create(undefined, undefined, revised, original);
    const result = await verifyNativeProposal(credentials);
    expect(result.summary).toContain('(revision changed)');
    expect(result.files).toEqual([{ path: lockfile, content: revised }]);
});
