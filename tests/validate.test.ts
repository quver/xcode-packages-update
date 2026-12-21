import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ExecOptions } from '@actions/exec';
import { run } from '../src/main.js';
import { comparePackages } from '../src/packages.js';
import { assertUpdatePolicy } from '../src/update-policy.js';
import { run as post } from '../src/post.js';

const { exec, latest, info, inputs, outputs, state, tags } = vi.hoisted(() => ({
    exec: vi.fn<(command: string, args: string[], options: ExecOptions) => Promise<number>>(),
    latest: vi.fn(),
    tags: vi.fn(),
    info: vi.fn(),
    inputs: new Map<string, string>(),
    outputs: new Map<string, string>(),
    state: new Map<string, string>()
}));
vi.mock('@actions/core', () => ({
    getInput: (name: string) => inputs.get(name) ?? '',
    getState: (name: string) => state.get(name) ?? '',
    saveState: (name: string, value: string) => state.set(name, value),
    setOutput: (name: string, value: string) => outputs.set(name, value),
    info
}));
vi.mock('@actions/exec', () => ({ exec }));
vi.mock('../src/report-git.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/report-git.js')>()),
    getLatestVersions: latest,
    checkPackageUpdates: tags
}));

const project = 'TestApp/TestApp.xcodeproj';
const workspace = 'TestWorkspce/TestWorkspace.xcworkspace';
const projectInWorkspace = 'TestWorkspce/TestWorkspce.xcodeproj';
const scheme = 'xcshareddata/xcschemes/TestWorkspce.xcscheme';
const pins = 'xcshareddata/swiftpm/Package.resolved';
const projectLock = path.join(project, 'project.xcworkspace', pins);
let temp: string;
let checkout: string;
let runner: string;
let lockfile: string;

beforeEach(() => {
    inputs.clear();
    outputs.clear();
    state.clear();
    vi.resetAllMocks();
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-validate-test-')));
    checkout = path.join(temp, 'checkout');
    runner = path.join(temp, 'runner');
    fs.mkdirSync(runner);
    for (const fixture of ['TestApp', 'TestWorkspce']) {
        fs.cpSync(path.join(import.meta.dirname, 'fixtures', fixture), path.join(checkout, fixture), {
            recursive: true
        });
    }
    vi.spyOn(process, 'cwd').mockReturnValue(checkout);
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    vi.stubEnv('RUNNER_TEMP', runner);
    vi.stubEnv('GITHUB_TOKEN', 'not-for-xcode');
    vi.stubEnv('DEVELOPER_DIR', '/Applications/Xcode.app/Contents/Developer');
    vi.stubEnv('LC_ALL', undefined);
    inputs.set('mode', 'validate');
    inputs.set('project_file', project);
    lockfile = path.join(checkout, projectLock);
    exec.mockResolvedValue(0);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(temp, { recursive: true, force: true });
});

function useWorkspace(): void {
    inputs.delete('project_file');
    inputs.set('workspace_file', workspace);
    inputs.set('scheme', 'TestWorkspce');
    lockfile = path.join(checkout, workspace, pins);
}

test('resolves an isolated project with strict Xcode flags and publishes reports without release lookups', async () => {
    const original = fs.readFileSync(lockfile);
    fs.mkdirSync(path.join(checkout, '.git'));
    fs.writeFileSync(path.join(checkout, '.git/config'), 'credential');
    fs.writeFileSync(path.join(checkout, project, '.env'), 'private');
    inputs.set('html_report_path', 'report.html');
    inputs.set('sbom_path', 'sbom.json');
    inputs.set('development_packages', 'swift-numerics');
    exec.mockImplementation(async (command, args, { cwd, env, listeners }) => {
        expect(command).toBe('xcodebuild');
        expect(cwd).toMatch(`${runner}/xcode-packages-validate-`);
        expect(env).toMatchObject({ DEVELOPER_DIR: process.env.DEVELOPER_DIR });
        expect(env).not.toHaveProperty('GITHUB_TOKEN');
        expect(args).toEqual([
            '-project',
            path.join(cwd!, project),
            '-resolvePackageDependencies',
            '-disableAutomaticPackageResolution',
            '-disablePackageRepositoryCache',
            '-clonedSourcePackagesDirPath',
            path.join(cwd!, '../clones')
        ]);
        expect(fs.readFileSync(path.join(cwd!, projectLock))).toEqual(original);
        expect(fs.readFileSync(path.join(cwd!, project, 'project.pbxproj'))).toEqual(
            fs.readFileSync(path.join(checkout, project, 'project.pbxproj'))
        );
        expect(fs.readdirSync(cwd!)).toEqual(['TestApp']);
        expect(fs.readdirSync(path.join(cwd!, project)).sort()).toEqual(['project.pbxproj', 'project.xcworkspace']);
        fs.writeFileSync(path.join(cwd!, project, 'project.pbxproj'), 'isolated');
        listeners!.stdout!(Buffer.from('resolved'));
        return 0;
    });
    await run();
    expect(info).toHaveBeenCalledWith('[xcodebuild] resolved');
    expect(exec).toHaveBeenCalledOnce();
    expect(latest).not.toHaveBeenCalled();
    expect(state.has('snapshot_directory')).toBe(false);
    expect(outputs.get('dependenciesChanged')).toBe('false');
    expect(outputs.get('summary')).toContain('Xcode validated Package.resolved (2 packages)');
    expect(outputs.get('sbom_path')).toBe('sbom.json');
    expect(outputs.get('html_report_path')).toBe('report.html');
    const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
    expect(html).toContain('Xcode validated Package.resolved');
    expect(html).not.toMatch(/Offline report|Latest available|<th>Change<|Dependency graph/);
    const sbom = JSON.parse(fs.readFileSync(path.join(checkout, 'sbom.json'), 'utf8'));
    expect(sbom.components).toContainEqual(expect.objectContaining({ name: 'swift-numerics', scope: 'excluded' }));
    expect(fs.readdirSync(runner)).toEqual([]);
    await post();
    expect(fs.readFileSync(lockfile)).toEqual(original);
    expect(fs.readFileSync(path.join(checkout, project, 'project.pbxproj'), 'utf8')).not.toBe('isolated');
});

test.each(['project', 'workspace'])('preserves workspace paths and the shared %s scheme', async (location) => {
    useWorkspace();
    const owner = location === 'project' ? projectInWorkspace : workspace;
    if (location === 'workspace') {
        fs.mkdirSync(path.join(checkout, workspace, path.dirname(scheme)));
        fs.renameSync(path.join(checkout, projectInWorkspace, scheme), path.join(checkout, workspace, scheme));
    }
    const original = fs.readFileSync(lockfile);
    exec.mockImplementation(async (_command, args, { cwd }) => {
        expect(args.slice(0, 4)).toEqual(['-workspace', path.join(cwd!, workspace), '-scheme', 'TestWorkspce']);
        for (const file of [
            path.join(workspace, 'contents.xcworkspacedata'),
            path.join(owner, scheme),
            path.join(projectInWorkspace, 'project.pbxproj'),
            path.join(workspace, pins)
        ]) {
            expect(fs.readFileSync(path.join(cwd!, file))).toEqual(fs.readFileSync(path.join(checkout, file)));
        }
        expect(fs.existsSync(path.join(cwd!, projectInWorkspace, 'project.xcworkspace', pins))).toBe(false);
        return 0;
    });
    await run();
    await post();
    expect(exec).toHaveBeenCalledOnce();
    expect(fs.readFileSync(lockfile)).toEqual(original);
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('rejects Xcode failure without publishing reports or modifying the checkout', async () => {
    const original = fs.readFileSync(lockfile);
    inputs.set('sbom_path', 'sbom.json');
    exec.mockImplementation(async (_command, _args, { listeners }) => {
        listeners!.stderr!(Buffer.from('pinned version below the minimum'));
        throw new Error('xcodebuild failed');
    });
    await expect(run()).rejects.toThrow('xcodebuild failed');
    expect(info).toHaveBeenCalledWith('[xcodebuild] pinned version below the minimum');
    expect(outputs.size).toBe(0);
    expect(fs.existsSync(path.join(checkout, 'sbom.json'))).toBe(false);
    expect(fs.readdirSync(runner)).toEqual([]);
    await post();
    expect(fs.readFileSync(lockfile)).toEqual(original);
});

test.each(['BOM', 'missing', 'linked'])('rejects an altered copy even on Xcode success (%s)', async (change) => {
    const original = fs.readFileSync(lockfile);
    exec.mockImplementation(async (_command, _args, { cwd }) => {
        const copy = path.join(cwd!, projectLock);
        fs.unlinkSync(copy);
        if (change === 'BOM') fs.writeFileSync(copy, Buffer.concat([Buffer.from('\uFEFF'), original]));
        if (change === 'linked') fs.symlinkSync(lockfile, copy);
        return 0;
    });
    await expect(run()).rejects.toThrow(/changed the isolated|does not exist|symbolic links/);
    expect(outputs.size).toBe(0);
    await post();
    expect(fs.readFileSync(lockfile)).toEqual(original);
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('detects an external change without overwriting it in post', async () => {
    exec.mockImplementation(async () => {
        fs.writeFileSync(lockfile, 'concurrent write');
        return 0;
    });
    await expect(run()).rejects.toThrow('original Package.resolved changed');
    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe('concurrent write');
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('post retries cleanup if the main step cannot remove its temporary directory', async () => {
    vi.stubEnv('RUNNER_TEMP', undefined);
    vi.spyOn(os, 'tmpdir').mockReturnValue(runner);
    vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
        throw new Error('busy');
    });
    await expect(run()).rejects.toThrow('busy');
    expect(fs.readdirSync(runner)).toHaveLength(1);
    await post();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test.each(['', 'update', 'validate'])('rejects %s on Linux before touching the checkout', async (mode) => {
    inputs.set('mode', mode);
    vi.mocked(os.platform).mockReturnValue('linux');
    const original = fs.readFileSync(lockfile);
    await expect(run()).rejects.toThrow(`mode ${mode || 'update'} requires macOS and Xcode.`);
    expect(exec).not.toHaveBeenCalled();
    expect(state.size).toBe(0);
    expect(fs.readFileSync(lockfile)).toEqual(original);
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('rejects a runner temporary path inside the checkout, including through an alias', async () => {
    const link = path.join(runner, 'alias');
    fs.symlinkSync(path.join(checkout, project), link);
    vi.stubEnv('RUNNER_TEMP', link);
    await expect(run()).rejects.toThrow('outside the checkout');
    expect(state.size).toBe(0);
});

test.each(['missing', 'invalid', 'linked', 'local'])(
    'rejects %s Package.resolved before Xcode runs',
    async (problem) => {
        fs.unlinkSync(lockfile);
        if (problem === 'invalid') fs.writeFileSync(lockfile, '{}');
        if (problem === 'linked') fs.symlinkSync(path.join(checkout, workspace, pins), lockfile);
        if (problem === 'local')
            fs.writeFileSync(lockfile, '{"pins":[{"identity":"local","location":"file:///local"}]}');
        await expect(run()).rejects.toThrow(/does not exist|invalid format|symbolic links|local packages/);
        expect(exec).not.toHaveBeenCalled();
        expect(fs.readdirSync(runner)).toEqual([]);
    }
);

test.each(['absolute:/Foo.xcodeproj', 'group:../missing.xcodeproj', 'group:Package.swift'])(
    'fails closed for unsupported workspace reference %s',
    async (ref) => {
        useWorkspace();
        fs.mkdirSync(path.join(checkout, workspace, path.dirname(scheme)));
        fs.writeFileSync(path.join(checkout, workspace, scheme), '');
        fs.writeFileSync(
            path.join(checkout, workspace, 'contents.xcworkspacedata'),
            `<Workspace><FileRef location="group:TestWorkspce.xcodeproj"/><FileRef location="${ref}"/></Workspace>`
        );
        await expect(run()).rejects.toThrow('relative references');
        expect(exec).not.toHaveBeenCalled();
        expect(fs.readdirSync(runner)).toEqual([]);
    }
);

test.each(['XCLocalSwiftPackageReference', 'baseConfigurationReference', 'wrapper.pb-project'])(
    'rejects project metadata requiring additional files (%s)',
    async (property) => {
        fs.appendFileSync(path.join(checkout, project, 'project.pbxproj'), property);
        await expect(run()).rejects.toThrow('does not support');
        expect(exec).not.toHaveBeenCalled();
        expect(fs.readdirSync(runner)).toEqual([]);
    }
);

test('never follows linked project metadata', async () => {
    const file = path.join(checkout, project, 'project.pbxproj');
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(checkout, projectInWorkspace, 'project.pbxproj'), file);
    await expect(run()).rejects.toThrow('symbolic links');
    expect(exec).not.toHaveBeenCalled();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('rejects selection inside .git', async () => {
    fs.renameSync(path.join(checkout, 'TestApp'), path.join(checkout, '.git'));
    inputs.set('project_file', '.git/TestApp.xcodeproj');
    await expect(run()).rejects.toThrow('in .git');
    expect(exec).not.toHaveBeenCalled();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('copies project.xcproj intact including trailing commas', async () => {
    const file = path.join(project, 'project.xcproj');
    const content = '{"packages":[{"kind":"remote","repository":"https://github.com/apple/swift-algorithms",},],}';
    fs.unlinkSync(path.join(checkout, project, 'project.pbxproj'));
    fs.writeFileSync(path.join(checkout, file), content);
    exec.mockImplementation(async (_command, _args, { cwd }) => {
        expect(fs.readFileSync(path.join(cwd!, file), 'utf8')).toBe(content);
        return 0;
    });
    await run();
    expect(exec).toHaveBeenCalledOnce();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test.each(['missing', 'ambiguous', 'local', 'linked'])('rejects %s project definitions', async (problem) => {
    const json = path.join(checkout, project, 'project.xcproj');
    if (problem !== 'ambiguous') fs.unlinkSync(path.join(checkout, project, 'project.pbxproj'));
    if (problem === 'ambiguous') fs.writeFileSync(json, '{}');
    if (problem === 'local') fs.writeFileSync(json, '{"packages":[{"kind": "local","path":"../Lib"}]}');
    if (problem === 'linked') fs.symlinkSync(lockfile, json);
    await expect(run()).rejects.toThrow(/exactly one|local packages|symbolic links/);
    expect(exec).not.toHaveBeenCalled();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('rejects a project path with an unsupported extension', async () => {
    fs.renameSync(path.join(checkout, project), path.join(checkout, 'App.bundle'));
    inputs.set('project_file', 'App.bundle');
    await expect(run()).rejects.toThrow('requires a .xcodeproj');
    expect(exec).not.toHaveBeenCalled();
    expect(state.size).toBe(0);
});

test.each(['absolute:/App.xcodeproj', 'container:/App.xcodeproj', 'container:../Other.xcodeproj'])(
    'rejects a shared scheme pointing outside the selected projects (%s)',
    async (location) => {
        useWorkspace();
        fs.writeFileSync(
            path.join(checkout, projectInWorkspace, scheme),
            `<BuildableReference ReferencedContainer="${location}"/>`
        );
        await expect(run()).rejects.toThrow('shared scheme must use relative references');
        expect(exec).not.toHaveBeenCalled();
        expect(fs.readdirSync(runner)).toEqual([]);
    }
);

test('accepts a sibling project referenced by a relative path from a nested workspace', async () => {
    useWorkspace();
    const nested = 'TestWorkspce/Group/Workspace.xcworkspace';
    fs.mkdirSync(path.dirname(path.join(checkout, nested)));
    fs.renameSync(path.join(checkout, workspace), path.join(checkout, nested));
    fs.writeFileSync(
        path.join(checkout, nested, 'contents.xcworkspacedata'),
        '<Workspace><FileRef location="container:../TestWorkspce.xcodeproj"/></Workspace>'
    );
    inputs.set('workspace_file', nested);
    exec.mockImplementation(async (_command, args) => {
        expect(fs.readFileSync(path.resolve(args[1], '../../TestWorkspce.xcodeproj/project.pbxproj'))).toEqual(
            fs.readFileSync(path.join(checkout, projectInWorkspace, 'project.pbxproj'))
        );
        return 0;
    });
    await run();
    expect(exec).toHaveBeenCalledOnce();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('limits the combined size of Xcode metadata before running Xcode', async () => {
    useWorkspace();
    fs.truncateSync(path.join(checkout, projectInWorkspace, 'project.pbxproj'), 16 * 1024 * 1024);
    await expect(run()).rejects.toThrow('size limit');
    expect(exec).not.toHaveBeenCalled();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('accepts a project with an apostrophe in a double-quoted scheme reference', async () => {
    useWorkspace();
    const renamed = "TestWorkspce/O'Brien.xcodeproj";
    fs.renameSync(path.join(checkout, projectInWorkspace), path.join(checkout, renamed));
    fs.writeFileSync(
        path.join(checkout, workspace, 'contents.xcworkspacedata'),
        `<Workspace><FileRef location="container:O&apos;Brien.xcodeproj"/></Workspace>`
    );
    fs.writeFileSync(
        path.join(checkout, renamed, scheme),
        `<BuildableReference ReferencedContainer="container&#58;O'Brien.xcodeproj"/>`
    );
    await run();
    expect(exec).toHaveBeenCalledOnce();
    expect(fs.readdirSync(runner)).toEqual([]);
});

const sources = 'https://github.com/apple/swift-algorithms\nhttps://github.com/apple/swift-numerics';

function propose(content: string): void {
    inputs.set('mode', 'update');
    const original = fs.readFileSync(lockfile);
    exec.mockImplementationOnce(async (_command, args, { cwd, env }) => {
        expect(args).not.toContain('-disableAutomaticPackageResolution');
        expect(env).not.toHaveProperty('GITHUB_TOKEN');
        expect(fs.readFileSync(lockfile)).toEqual(original);
        const copy = path.join(cwd!, path.relative(checkout, lockfile));
        expect(fs.existsSync(copy)).toBe(false);
        fs.writeFileSync(copy, content);
        return 0;
    });
}

test('accepts a strictly validated update while keeping the ignored transitive pin in reports', async () => {
    useWorkspace();
    const original = fs.readFileSync(lockfile, 'utf8');
    const changed = original.replace('"1.0.0"', '"1.0.1"');
    inputs.set('ignored_packages', 'SWIFT-numerics');
    inputs.set('allowed_sources', sources);
    inputs.set('sbom_path', 'sbom.json');
    inputs.set('html_report_path', 'report.html');
    latest.mockResolvedValue(new Map());
    propose(changed);
    exec.mockImplementationOnce(async (_command, args, { cwd }) => {
        expect(args).toContain('-disableAutomaticPackageResolution');
        expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
        expect(fs.readFileSync(path.join(cwd!, workspace, pins), 'utf8')).toBe(changed);
        return 0;
    });
    await run();
    expect(exec).toHaveBeenCalledTimes(2);
    expect(outputs.get('dependenciesChanged')).toBe('true');
    expect(latest.mock.calls[0][1].ignored).toEqual(new Set(['swift-numerics']));
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(changed);
    expect(fs.readFileSync(path.join(checkout, 'sbom.json'), 'utf8')).toContain('swift-numerics');
    await post();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test.each(['version', 'revision', 'removal', 'addition', 'branch'])(
    'blocks %s of an ignored transitive pin before publishing',
    async (change) => {
        const original = fs.readFileSync(lockfile, 'utf8');
        const lock = JSON.parse(original);
        const pin = lock.pins[1];
        if (change === 'version') pin.state.version = '1.0.3';
        if (change === 'revision') pin.state.revision = pin.state.revision.slice(0, 39) + 'f';
        if (change === 'branch') pin.state.branch = 'main';
        if (change === 'removal') lock.pins.pop();
        if (change === 'addition') lock.pins.push({ ...pin, identity: 'other' });
        inputs.set('ignored_packages', 'swift-numerics,other');
        inputs.set('html_report_path', 'report.html');
        propose(JSON.stringify(lock));
        await expect(run()).rejects.toThrow('changed despite ignored_packages');
        expect(exec).toHaveBeenCalledOnce();
        expect(latest).not.toHaveBeenCalled();
        expect(outputs.size).toBe(0);
        expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
        expect(fs.readdirSync(runner)).toEqual([]);
    }
);

test('permits a source switch only without an update policy', () => {
    const before = new Map([['lib', { url: 'https://example.test/lib', version: '1.0.0' }]]);
    const after = new Map([['lib', { url: 'https://example.test/other/lib', version: '1.0.0' }]]);
    const diff = comparePackages(before, after);
    expect(() => assertUpdatePolicy(undefined, diff)).not.toThrow();
    expect(() => assertUpdatePolicy({ ignored: new Set(['other']) }, diff)).toThrow('lib changed source');
});

test.each([
    ['host', 'swift-numerics has a repository outside allowed_sources.'],
    ['kind', 'swift-numerics has a repository outside allowed_sources.'],
    ['substitution', 'swift-numerics changed source.'],
    ['unchanged', 'swift-algorithms has a repository outside allowed_sources.'],
    ['added', 'a package has a repository outside allowed_sources.']
])('checks every resolved source, including %s at the same version', async (change, message) => {
    const original = fs.readFileSync(lockfile, 'utf8');
    const lock = JSON.parse(original);
    const pin = lock.pins[1];
    const other = 'https://github.com/other/swift-numerics';
    inputs.set('allowed_sources', sources + '\n' + other);
    if (change === 'host') pin.location = 'https://secret@github.com.evil/apple/swift-numerics';
    if (change === 'kind') pin.kind = 'registry';
    if (change === 'substitution') pin.location = other;
    if (change === 'unchanged') inputs.set('allowed_sources', other);
    if (change === 'added')
        lock.pins.push({ ...pin, identity: 'secret@private', location: 'https://secret@other.test/lib' });
    propose(JSON.stringify(lock));
    await expect(run()).rejects.toEqual(new Error('Update blocked: ' + message));
    expect(exec).toHaveBeenCalledOnce();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
});

test('checks the exact URL retained when Xcode drops the GitHub .git suffix', async () => {
    const proposed = fs.readFileSync(lockfile, 'utf8');
    const original = proposed.replace('apple/swift-numerics"', 'apple/swift-numerics.git"');
    fs.writeFileSync(lockfile, original);
    inputs.set('allowed_sources', sources);
    propose(proposed);
    await expect(run()).rejects.toThrow('swift-numerics has a repository outside allowed_sources');
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
});

test('preserves the original lockfile bytes for equivalent pins', async () => {
    const original = fs.readFileSync(lockfile, 'utf8');
    inputs.set('allowed_sources', sources);
    propose(original.replace('apple/swift-numerics"', 'apple/swift-numerics.git"'));
    inputs.set('html_report_path', 'report.html');
    latest.mockResolvedValue(new Map());
    exec.mockImplementationOnce(async (_command, _args, { cwd }) => {
        expect(fs.readFileSync(path.join(cwd!, projectLock), 'utf8')).toBe(original);
        return 0;
    });
    await run();
    expect(outputs.get('dependenciesChanged')).toBe('false');
    expect(latest.mock.calls[0][0].get('swift-numerics').url).toBe('https://github.com/apple/swift-numerics');
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
});

test.each(['checkout', 'metadata', 'copy', 'validation'])(
    'preserves external edits and rolls back a failed policy update (%s)',
    async (problem) => {
        const original = fs.readFileSync(lockfile, 'utf8');
        const source = path.join(project, 'project.pbxproj');
        inputs.set('allowed_sources', sources);
        propose(original.replace('"1.0.0"', '"1.0.1"'));
        exec.mockImplementationOnce(async (_command, _args, { cwd }) => {
            if (problem === 'checkout') fs.writeFileSync(lockfile, 'concurrent');
            if (problem === 'metadata') fs.writeFileSync(path.join(checkout, source), 'concurrent');
            if (problem === 'copy') fs.writeFileSync(path.join(cwd!, source), 'isolated');
            if (problem === 'validation') fs.writeFileSync(path.join(cwd!, projectLock), 'invalid');
            return 0;
        });
        await expect(run()).rejects.toThrow(/changed/);
        await post();
        await post();
        expect(fs.readFileSync(lockfile, 'utf8')).toBe(problem === 'checkout' ? 'concurrent' : original);
        if (problem === 'metadata') expect(fs.readFileSync(path.join(checkout, source), 'utf8')).toBe('concurrent');
        expect(fs.readdirSync(runner)).toEqual([]);
    }
);

test('raises only the minimum to the existing pin, retains the original lockfile bytes and repeats cleanly', async () => {
    inputs.set('update_strategy', 'minimum');
    const file = path.join(project, 'project.pbxproj');
    const original = fs.readFileSync(path.join(checkout, file), 'utf8');
    const bumped = original.replace('minimumVersion = 1.0.0;', 'minimumVersion = 1.2.1;');
    const existing = fs.readFileSync(lockfile, 'utf8').replace('"1.0.0"', '"1.2.1"');
    fs.writeFileSync(lockfile, existing);
    for (const changed of [true, false]) {
        propose(existing.replace('b4ebf534', 'abc00000'));
        exec.mockImplementationOnce(async (_command, args, { cwd }) => {
            expect(args).toContain('-disableAutomaticPackageResolution');
            expect(fs.readFileSync(path.join(cwd!, file), 'utf8')).toBe(bumped);
            expect(fs.readFileSync(path.join(cwd!, projectLock), 'utf8')).toBe(existing);
            expect(fs.readFileSync(path.join(checkout, file), 'utf8')).toBe(changed ? original : bumped);
            return 0;
        });
        await run();
        expect(outputs.get('dependenciesChanged')).toBe('false');
        expect(outputs.get('requirementsChanged')).toBe(String(changed));
        expect(outputs.get('summary')).toBe(
            changed ? '- requirement: ` swift-algorithms `: ` 1.0.0 ` → ` 1.2.1 `' : ''
        );
        expect(tags).not.toHaveBeenCalled();
        await post();
        await post();
        expect(fs.readFileSync(path.join(checkout, file), 'utf8')).toBe(bumped);
        expect(fs.readFileSync(lockfile, 'utf8')).toBe(existing);
        expect(fs.readdirSync(runner)).toEqual([]);
    }
});

test.each([
    ['patch', '1.0.1'],
    ['minor', '1.3.0'],
    ['major', '2.0.0']
])('stages the %s candidate before resolution and verifies the result', async (strategy, candidate) => {
    const source = path.join(project, 'project.pbxproj');
    const original = fs.readFileSync(path.join(checkout, source), 'utf8');
    const lock = fs.readFileSync(lockfile, 'utf8');
    const next = lock.replace('"1.0.0"', JSON.stringify(candidate));
    inputs.set('mode', 'update');
    inputs.set('update_strategy', strategy);
    tags.mockResolvedValue({ packages: new Map([['swift-algorithms', { status: 'newer', candidate }]]) });
    exec.mockImplementation(async (_command, args, { cwd }) => {
        expect(fs.readFileSync(path.join(cwd!, source), 'utf8')).toContain('minimumVersion = ' + candidate + ';');
        expect(fs.readFileSync(path.join(checkout, source), 'utf8')).toBe(original);
        if (!args.includes('-disableAutomaticPackageResolution')) fs.writeFileSync(path.join(cwd!, projectLock), next);
        return 0;
    });
    await run();
    expect([...tags.mock.calls[0][0].keys()]).toEqual(['swift-algorithms']);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(outputs.get('requirementsChanged')).toBe('true');
    expect(outputs.get('dependenciesChanged')).toBe('true');
    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(next);
    expect(fs.readFileSync(path.join(checkout, source), 'utf8')).toBe(
        original.replace('minimumVersion = 1.0.0;', 'minimumVersion = ' + candidate + ';')
    );
});

test('rejects a patch resolution outside the selected minor line, even with no eligible Git tag', async () => {
    inputs.set('update_strategy', 'patch');
    tags.mockResolvedValue({ packages: new Map([['swift-algorithms', { status: 'current' }]]) });
    const original = fs.readFileSync(lockfile, 'utf8');
    propose(original.replace('"1.0.0"', '"1.1.0"'));
    await expect(run()).rejects.toThrow('outside update_strategy');
    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
    expect(outputs.size).toBe(0);
});

test('fails closed on a missing stable tag lookup before running Xcode', async () => {
    inputs.set('mode', 'update');
    inputs.set('update_strategy', 'minor');
    tags.mockResolvedValue({
        packages: new Map([['swift-algorithms', { status: 'skipped', reason: 'Git lookup failed' }]])
    });
    await expect(run()).rejects.toThrow('Git lookup failed');
    expect(exec).not.toHaveBeenCalled();
    expect(fs.readdirSync(runner)).toEqual([]);
});

test('leaves both files intact after strict validation fails for a changed minimum', async () => {
    inputs.set('update_strategy', 'minimum');
    const source = path.join(checkout, project, 'project.pbxproj');
    const original = fs.readFileSync(source, 'utf8');
    const lock = fs.readFileSync(lockfile, 'utf8');
    propose(lock.replace('"1.0.0"', '"1.2.1"'));
    exec.mockRejectedValueOnce(new Error('strict check failed'));
    await expect(run()).rejects.toThrow('strict check failed');
    expect(fs.readFileSync(source, 'utf8')).toBe(original);
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(lock);
    expect(fs.readdirSync(runner)).toEqual([]);
});

function prepareSharedUpdate() {
    useWorkspace();
    inputs.set('update_strategy', 'minimum');
    const contents = path.join(checkout, workspace, 'contents.xcworkspacedata');
    fs.writeFileSync(
        contents,
        fs
            .readFileSync(contents, 'utf8')
            .replace('</Workspace>', '<FileRef location="container:Other.xcodeproj"/></Workspace>')
    );
    const first = path.join(checkout, projectInWorkspace, 'project.pbxproj');
    const second = path.join(checkout, 'TestWorkspce', 'Other.xcodeproj', 'project.xcproj');
    fs.mkdirSync(path.dirname(second));
    const json =
        '{"packages":[{"kind":"remote","repository":"https://github.com/apple/swift-algorithms","version":{"version-range":"1.0.0..<1.3.0"}}]}';
    fs.writeFileSync(second, json);
    const original = fs.readFileSync(first, 'utf8');
    const lock = fs.readFileSync(lockfile, 'utf8');
    const next = lock.replace('"1.0.0"', '"1.2.1"');
    propose(next);
    return { first, second, original, json, lock, next };
}

test('updates PBX and JSON definitions sharing one workspace lockfile', async () => {
    const { first, second, original, json, next } = prepareSharedUpdate();
    const nested = path.join(checkout, projectInWorkspace, 'project.xcworkspace', pins);
    const unrelated = fs.readFileSync(nested, 'utf8');
    await run();
    expect(fs.readFileSync(first, 'utf8')).toBe(original.replace('minimumVersion = 1.0.0;', 'minimumVersion = 1.2.1;'));
    expect(fs.readFileSync(second, 'utf8')).toBe(json.replace('1.0.0', '1.2.1'));
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(next);
    expect(fs.readFileSync(nested, 'utf8')).toBe(unrelated);
    expect(fs.readdirSync(runner)).toEqual([]);
});

test.each(['second', 'interrupted', 'concurrent', 'missing', 'late'])(
    'recovers multi-project writes safely (%s)',
    async (problem) => {
        const { first, second, original, json, lock } = prepareSharedUpdate();
        const rename = fs.renameSync;
        const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === second) {
                if (problem === 'concurrent') fs.writeFileSync(first, 'other edit');
                if (problem === 'missing') fs.unlinkSync(first);
                if (problem !== 'late') throw new Error('second project failed');
            }
            if (to === first && problem === 'interrupted' && fs.readFileSync(first, 'utf8') !== original)
                throw new Error('busy');
            rename(from, to);
            if (to === lockfile && problem === 'late') fs.writeFileSync(first, 'other edit');
        });
        await expect(run()).rejects.toThrow(problem === 'second' ? 'second project failed' : 'Original files retained');
        spy.mockRestore();
        expect(outputs.size).toBe(0);
        expect(fs.readFileSync(second, 'utf8')).toBe(json);
        expect(fs.readFileSync(lockfile, 'utf8')).toBe(lock);
        if (problem === 'interrupted') expect(fs.readFileSync(first, 'utf8')).not.toBe(original);
        if (['concurrent', 'missing', 'late'].includes(problem)) {
            await expect(post()).rejects.toThrow('Original files retained');
            const { directory } = JSON.parse(state.get('requirement_snapshot')!);
            const files = JSON.parse(fs.readFileSync(path.join(directory, 'files.json'), 'utf8'));
            expect(fs.readFileSync(path.join(directory, files.indexOf(first) + '.before'), 'utf8')).toBe(original);
            if (problem === 'missing') expect(fs.existsSync(first)).toBe(false);
            else expect(fs.readFileSync(first, 'utf8')).toBe('other edit');
            fs.writeFileSync(first, original);
        }
        await post();
        await post();
        expect(fs.readFileSync(first, 'utf8')).toBe(original);
        expect(fs.readdirSync(runner)).toEqual([]);
    }
);

test('refuses to overwrite a concurrent checkout edit during resolution', async () => {
    const { first, second, original, json, lock } = prepareSharedUpdate();
    exec.mockImplementationOnce(async () => {
        fs.writeFileSync(second, json.replace('1.0.0', '1.0.1'));
        return 0;
    });
    await expect(run()).rejects.toThrow('Original files retained');
    expect(fs.readFileSync(first, 'utf8')).toBe(original);
    expect(fs.readFileSync(second, 'utf8')).toBe(json.replace('1.0.0', '1.0.1'));
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(lock);
    expect(fs.readdirSync(runner)).toHaveLength(1);
});

test('cleans an incomplete snapshot without changing the checkout', async () => {
    const { first, original } = prepareSharedUpdate();
    const set = state.set.bind(state);
    vi.spyOn(state, 'set').mockImplementation((key, value) => {
        if (key === 'requirement_files') throw new Error('state unavailable');
        return set(key, value);
    });
    await expect(run()).rejects.toThrow('state unavailable');
    await post();
    expect(fs.readdirSync(runner)).toEqual([]);
    expect(fs.readFileSync(first, 'utf8')).toBe(original);
});

test('does not undo a concurrent replacement even if it matches the proposed bytes', async () => {
    const { second, json } = prepareSharedUpdate();
    const concurrent = json.replace('1.0.0', '1.2.1');
    exec.mockImplementationOnce(async () => {
        fs.writeFileSync(second, concurrent);
        return 0;
    });
    await expect(run()).rejects.toThrow('Original files retained');
    await expect(post()).rejects.toThrow('Original files retained');
    expect(fs.readFileSync(second, 'utf8')).toBe(concurrent);
});

test.each(['checkout', 'copy'])(
    'rejects a second project format appearing in the %s during validation',
    async (location) => {
        const { first, original, lock } = prepareSharedUpdate();
        exec.mockImplementationOnce(async (_command, _args, { cwd }) => {
            const directory = path.join(location === 'checkout' ? checkout : cwd!, projectInWorkspace);
            fs.writeFileSync(path.join(directory, 'project.xcproj'), '{}');
            return 0;
        });
        await expect(run()).rejects.toThrow('Expected exactly one');
        await post();
        expect(fs.readFileSync(first, 'utf8')).toBe(original);
        expect(fs.readFileSync(lockfile, 'utf8')).toBe(lock);
        expect(fs.readdirSync(runner)).toEqual([]);
    }
);

test('exports a validated native lockfile without a release check or a write token', async () => {
    const file = path.join(runner, 'proposal.json');
    const changed = fs.readFileSync(lockfile, 'utf8').replace('"1.0.0"', '"1.2.1"');
    inputs.set('native_proposal_path', file);
    propose(changed);
    await run();
    expect(exec).toHaveBeenCalledTimes(2);
    expect(tags).not.toHaveBeenCalled();
    const proposal = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(proposal.lockfile).toBe(projectLock);
    expect(proposal.resolved).toBe(changed);
    expect(outputs.get('native_proposal_sha256')).toMatch(/^[a-f0-9]{64}$/);
    expect(outputs.get('native_proposal_path')).toBe(file);
});

test.each(['native_proposal_path', 'native_proposal_sha256'])(
    'rejects %s in validate before launching Xcode',
    async (key) => {
        inputs.set(key, 'input');
        await expect(run()).rejects.toThrow('publish mode');
        expect(exec).not.toHaveBeenCalled();
    }
);

test('rejects overlapping proposal and report paths before moving the lockfile', async () => {
    inputs.set('mode', 'update');
    inputs.set('native_proposal_path', 'sbom.json');
    inputs.set('sbom_path', 'sbom.json');
    await expect(run()).rejects.toThrow('own path');
    expect(exec).not.toHaveBeenCalled();
});
