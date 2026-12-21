import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { run } from '../src/main.js';
import { run as post } from '../src/post.js';
import type { ExecOptions } from '@actions/exec';

const { mockExec, mockLatest, mockGit, mockInfo, mockWarning, setFailed, inputs, outputs, state } = vi.hoisted(() => ({
    mockExec: vi.fn(),
    mockLatest: vi.fn(),
    mockGit: vi.fn(),
    mockInfo: vi.fn(),
    mockWarning: vi.fn(),
    setFailed: vi.fn(),
    inputs: new Map<string, string>(),
    outputs: new Map<string, string>(),
    state: new Map<string, string>()
}));

vi.mock('@actions/core', () => ({
    getInput: (name: string) => inputs.get(name) ?? '',
    getState: (name: string) => state.get(name) ?? '',
    saveState: (name: string, value: string) => state.set(name, value),
    setOutput: (name: string, value: string) => outputs.set(name, value),
    info: mockInfo,
    warning: mockWarning,
    setFailed
}));
vi.mock('@actions/exec', () => ({ exec: mockExec }));
vi.mock('node:child_process', () => ({ spawn: mockGit }));
vi.mock('../src/report-git.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/report-git.js')>()),
    getLatestVersions: mockLatest
}));

let temporary: string;
let checkout: string;
let runner: string;
let project: string;
let lockfile: string;

function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function resolved(version: string, revision = 'a'.repeat(40)): string {
    return JSON.stringify({
        version: 3,
        pins: [
            {
                identity: 'example',
                kind: 'remoteSourceControl',
                location: 'https://example.test/owner/example.git',
                state: { version, revision }
            }
        ]
    });
}

beforeEach(() => {
    inputs.clear();
    outputs.clear();
    state.clear();
    vi.resetAllMocks();
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-action-test-')));
    checkout = path.join(temporary, 'checkout');
    runner = path.join(temporary, 'runner');
    fs.mkdirSync(runner);
    vi.spyOn(process, 'cwd').mockReturnValue(checkout);
    vi.stubEnv('RUNNER_TEMP', runner);
    project = path.join(checkout, 'MyApp.xcodeproj');
    lockfile = path.join(project, 'project.xcworkspace', 'xcshareddata', 'swiftpm', 'Package.resolved');
    write(lockfile, resolved('1.0.0'));
    inputs.set('project_file', 'MyApp.xcodeproj');
    mockExec.mockImplementation(async () => {
        expect(fs.existsSync(lockfile)).toBe(false);
        write(lockfile, resolved('1.0.0'));
        return 0;
    });
    mockLatest.mockResolvedValue(new Map());
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(temporary, { recursive: true, force: true });
});

describe('dependency resolution', () => {
    test('passes action failures to the GitHub runner', async () => {
        inputs.clear();
        await import('../src/main.entry.js');
        expect(setFailed).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'Either project_file or workspace_file must be provided.' })
        );
    });

    test('resolves a project with an isolated clone directory and no changes', async () => {
        const originalScratch = path.join(checkout, '.spm-tmp', 'keep');
        write(originalScratch, 'existing file');
        await run();

        expect(mockExec).toHaveBeenCalledWith(
            'xcodebuild',
            [
                '-project',
                project,
                '-resolvePackageDependencies',
                '-disablePackageRepositoryCache',
                '-clonedSourcePackagesDirPath',
                expect.stringContaining(path.join(checkout, '.spm-tmp-'))
            ],
            expect.objectContaining({ silent: true })
        );
        expect(outputs.get('dependenciesChanged')).toBe('false');
        expect(outputs.get('summary')).toBe('');
        expect(outputs.has('updatesAvailable')).toBe(false);
        expect(outputs.has('checkComplete')).toBe(false);
        expect(fs.readFileSync(originalScratch, 'utf8')).toBe('existing file');
        expect(fs.readdirSync(runner)).toEqual([]);
        expect(fs.existsSync(mockExec.mock.calls[0][1].at(-1))).toBe(false);
        await post();
    });

    test('reports the first resolved package without a baseline', async () => {
        fs.unlinkSync(lockfile);
        await run();
        expect(outputs.get('dependenciesChanged')).toBe('true');
        expect(outputs.get('summary')).toBe('- added:   ` example `: ` 1.0.0 `');
        expect(state.has('snapshot_directory')).toBe(false);
    });

    test('uses the system temp root for snapshots and a custom base for checkout directories', async () => {
        vi.stubEnv('RUNNER_TEMP', undefined);
        vi.spyOn(os, 'tmpdir').mockReturnValue(runner);
        inputs.set('temporary_packages_dir_path', '.cache/spm');
        inputs.set('sbom_path', 'sbom.json');
        mockExec.mockImplementationOnce(async (_command: string, args: string[]) => {
            expect(args.at(-1)).toEqual(expect.stringContaining(path.join(checkout, '.cache', 'spm-')));
            const [snapshot] = fs.readdirSync(runner);
            expect(fs.readFileSync(path.join(runner, snapshot, 'Package.resolved'), 'utf8')).toBe(resolved('1.0.0'));
            write(lockfile, resolved('', ''));
        });

        await run();
        expect(outputs.get('summary')).toBe('- updated: ` example `: ` 1.0.0 ` → —');
        expect(outputs.get('sbom_path')).toBe('sbom.json');
        expect(fs.readdirSync(path.join(checkout, '.cache'))).toEqual([]);
        expect(fs.readdirSync(runner)).toEqual([]);
    });

    test.each([
        { before: '1.0.0', after: '', summary: '` 1.0.0 ` → —' },
        { before: '', after: '1.0.0', summary: '— → ` 1.0.0 `' }
    ])('shows a missing version in Markdown and HTML for $summary', async ({ before, after, summary }) => {
        write(lockfile, resolved(before, ''));
        mockExec.mockImplementationOnce(async () => write(lockfile, resolved(after, '')));
        inputs.set('html_report_path', 'report.html');
        await run();

        expect(outputs.get('summary')).toBe(`- updated: \` example \`: ${summary}`);
        const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
        expect(html).toContain(`<code>${before || '—'}<span class="version-arrow">→</span>${after || '—'}</code>`);
    });

    test('reports a new revision at the same displayed version', async () => {
        mockExec.mockImplementation(async () => write(lockfile, resolved('1.0.0', 'b'.repeat(40))));
        await run();
        expect(outputs.get('dependenciesChanged')).toBe('true');
        expect(outputs.get('summary')).toBe('- updated: ` example `: ` 1.0.0 ` → ` 1.0.0 ` (revision changed)');
    });

    test('keeps Markdown and HTML in sync when pin labels stay the same', async () => {
        const pin = {
            kind: 'remoteSourceControl',
            location: 'https://github.com/team/project.git',
            state: { branch: 'main', revision: '0123456' + 'a'.repeat(33) }
        };
        const before = ['source', 'equivalent', 'commit', 'both'].map((identity) => ({ ...pin, identity }));
        const after = [
            { ...before[0], kind: 'localSourceControl' },
            { ...before[1], location: 'https://github.com/team/project' },
            { ...before[2], state: { ...pin.state, revision: '0123456' + 'b'.repeat(33) } },
            { ...before[3], kind: 'registry', location: 'https://example.test/team/project.git' }
        ];
        write(lockfile, JSON.stringify({ version: 3, pins: before }));
        mockExec.mockImplementationOnce(async () => write(lockfile, JSON.stringify({ version: 3, pins: after })));
        inputs.set('html_report_path', 'report.html');
        await run();

        expect(outputs.get('dependenciesChanged')).toBe('true');
        expect(outputs.get('summary')?.split('\n')).toEqual([
            '- updated: ` source `: ` main+0123456 ` → ` main+0123456 ` (source kind changed)',
            '- updated: ` commit `: ` main+0123456 ` → ` main+0123456 ` (revision changed)',
            '- updated: ` both `: ` main+0123456 ` → ` main+0123456 ` (source kind and repository changed)'
        ]);
        const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
        expect(html).toContain('Total: 4');
        expect(html).toContain('Updated: 3');
        expect(html).not.toContain('class="version-arrow"');
        const rows = html.match(/<tr[^>]*>\s*<td>[\s\S]*?<\/tr>/g);
        expect(rows).toEqual([
            expect.stringMatching(/^<tr class="updated">.*>both<\/a>/s),
            expect.stringMatching(/^<tr class="updated">.*>commit<\/a>/s),
            expect.stringMatching(/^<tr>.*>equivalent<\/a>/s),
            expect.stringMatching(/^<tr class="updated">.*>source<\/a>/s)
        ]);
    });

    test('distinguishes additions and removals and renders field values literally', async () => {
        const replacement = resolved('2.0.0').replace('"identity":"example"', '"identity":"docs `preview`"');
        mockExec.mockImplementation(async () => write(lockfile, replacement));
        await run();
        expect(outputs.get('dependenciesChanged')).toBe('true');
        expect(outputs.get('summary')?.split('\n')).toEqual([
            '- removed: ` example `: ` 1.0.0 `',
            '- added:   `` docs `preview` ``: ` 2.0.0 `'
        ]);
    });

    test('retains the change flag when the summary reaches its output budget', async () => {
        mockExec.mockImplementation(async () => {
            const pins = Array.from({ length: 24 }, (_, i) => ({
                identity: `package-${i}`,
                state: { branch: '界'.repeat(4096), revision: 'b'.repeat(40) }
            }));
            write(lockfile, JSON.stringify({ version: 3, pins }));
        });
        await run();
        expect(outputs.get('dependenciesChanged')).toBe('true');
        const lines = outputs.get('summary')!.split('\n');
        const notice = lines.pop();
        expect(Buffer.byteLength(outputs.get('summary')!)).toBeLessThanOrEqual(64 * 1024);
        expect(lines).toHaveLength(6);
        expect(notice).toBe('- … 19 more package changes');
    });

    test('keeps the omission notice within the 64 KiB summary budget', async () => {
        fs.unlinkSync(lockfile);
        // Eight lines with separators fit exactly, leaving no room for the omission notice.
        const length = 8192 - Buffer.byteLength('- added:   ` pkg-0 `: `  `\n');
        const pins = Array.from({ length: 10 }, (_, i) => ({
            identity: `pkg-${i}`,
            state: { version: 'x'.repeat(length) }
        }));
        mockExec.mockImplementationOnce(async () => write(lockfile, JSON.stringify({ pins })));
        await run();
        const summary = outputs.get('summary')!;
        expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(64 * 1024);
        expect(summary.split('\n').at(-1)).toBe('- … 3 more package changes');
    });

    test('retains the original when historical metadata is invalid', async () => {
        write(lockfile, 'invalid lockfile');
        await expect(run()).rejects.toThrow();
        expect(mockExec).not.toHaveBeenCalled();
        expect(fs.readFileSync(lockfile, 'utf8')).toBe('invalid lockfile');
    });

    test('a failed resolve restores only its own snapshot after a second action runs', async () => {
        mockExec.mockRejectedValueOnce(new Error('Xcode failed'));
        await expect(run()).rejects.toThrow('Xcode failed');
        const firstState = new Map(state);
        expect(fs.existsSync(lockfile)).toBe(false);

        const secondProject = path.join(checkout, 'Second.xcodeproj');
        const second = path.join(secondProject, 'project.xcworkspace', 'xcshareddata', 'swiftpm', 'Package.resolved');
        write(second, resolved('2.0.0'));
        inputs.set('project_file', secondProject);
        state.clear();
        mockExec.mockImplementationOnce(async () => write(second, resolved('3.0.0')));
        await run();
        expect(state.get('snapshot_directory')).not.toBe(firstState.get('snapshot_directory'));

        state.clear();
        for (const [name, value] of firstState) state.set(name, value);
        await post();
        expect(fs.readFileSync(lockfile, 'utf8')).toBe(resolved('1.0.0'));
        expect(fs.readFileSync(second, 'utf8')).toBe(resolved('3.0.0'));
        expect(fs.readdirSync(runner)).toEqual([]);
    });

    test('rejects a linked lockfile and leaves its target intact', async () => {
        const elsewhere = path.join(temporary, 'external.resolved');
        write(elsewhere, resolved('1.1.0'));
        fs.unlinkSync(lockfile);
        fs.symlinkSync(elsewhere, lockfile);
        await expect(run()).rejects.toThrow('symbolic links');
        expect(mockExec).not.toHaveBeenCalled();
        expect(fs.readFileSync(elsewhere, 'utf8')).toBe(resolved('1.1.0'));
    });

    test('prefixes tool logs and displays control characters as text', async () => {
        mockExec.mockImplementation(async (_command: string, _args: string[], options: ExecOptions) => {
            options.listeners?.stdout?.(Buffer.from('Resolve\r'));
            options.listeners?.stdout?.(Buffer.from('Packages\n'));
            const status = Buffer.from('✅\r\n');
            options.listeners?.stdout?.(status.subarray(0, 1));
            options.listeners?.stdout?.(status.subarray(1));
            options.listeners?.stderr?.(Buffer.from('d'.repeat(4096)));
            options.listeners?.stderr?.(Buffer.from('Diagnostic'));
            write(lockfile, resolved('1.0.0'));
        });
        await run();
        expect(mockInfo).toHaveBeenCalledWith('[xcodebuild] Resolve\\u{d}Packages');
        expect(mockInfo).toHaveBeenCalledWith('[xcodebuild] ✅');
        expect(mockInfo).toHaveBeenCalledWith(`[xcodebuild] ${'d'.repeat(4096)}`);
        expect(mockInfo).toHaveBeenCalledWith('[xcodebuild] Diagnostic');
    });
});

describe('input validation', () => {
    test('rejects unknown modes before reading or moving the lockfile', async () => {
        inputs.set('mode', 'reprot');
        inputs.set('html_report_path', 'report.html');
        write(lockfile, 'invalid');
        await expect(run()).rejects.toThrow('mode');
        expect(mockExec).not.toHaveBeenCalled();
        expect(state.size).toBe(0);
        expect(fs.readFileSync(lockfile, 'utf8')).toBe('invalid');
        expect(fs.existsSync(path.join(checkout, 'report.html'))).toBe(false);
    });

    test('requires exactly one project or workspace', async () => {
        inputs.delete('project_file');
        await expect(run()).rejects.toThrow('must be provided');
        inputs.set('project_file', project);
        inputs.set('workspace_file', 'App.xcworkspace');
        await expect(run()).rejects.toThrow('not both');
    });

    test('ignores a scheme for project mode', async () => {
        inputs.set('scheme', 'App scheme');
        await run();
        expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('ignored'));
    });

    test('validates workspace metadata and resolves a scheme from a nested referenced project', async () => {
        const workspace = path.join(checkout, 'App.xcworkspace');
        const workspaceLock = path.join(workspace, 'xcshareddata', 'swiftpm', 'Package.resolved');
        write(workspaceLock, resolved('1.0.0'));
        write(
            path.join(workspace, 'contents.xcworkspacedata'),
            '<Workspace><Group location="container:Modules"><FileRef location="group:App.xcodeproj"/></Group></Workspace>'
        );
        write(
            path.join(checkout, 'Modules', 'App.xcodeproj', 'xcshareddata', 'xcschemes', 'Shared scheme.xcscheme'),
            ''
        );
        inputs.delete('project_file');
        inputs.set('workspace_file', workspace);
        await expect(run()).rejects.toThrow('scheme is required');
        inputs.set('scheme', 'Missing');
        await expect(run()).rejects.toThrow('shared in Xcode');
        inputs.set('scheme', 'Shared scheme');
        mockExec.mockImplementation(async (_command: string, args: string[]) => {
            expect(args.slice(0, 4)).toEqual(['-workspace', workspace, '-scheme', 'Shared scheme']);
            expect(fs.existsSync(workspaceLock)).toBe(false);
            write(workspaceLock, resolved('1.1.0'));
        });

        await run();
        expect(outputs.get('summary')).toContain('1.1.0');
    });

    test.each([false, true])(
        'resolves a workspace-local scheme with oversized metadata (HTML enabled: %s)',
        async (html) => {
            const workspace = path.join(checkout, 'App.xcworkspace');
            lockfile = path.join(workspace, 'xcshareddata', 'swiftpm', 'Package.resolved');
            write(lockfile, resolved('1.0.0'));
            write(path.join(workspace, 'xcshareddata', 'xcschemes', 'App.xcscheme'), '');
            write(
                path.join(workspace, 'contents.xcworkspacedata'),
                `<Workspace><!--${'x'.repeat(1024 * 1024)}--></Workspace>`
            );
            inputs.delete('project_file');
            inputs.set('workspace_file', workspace);
            inputs.set('scheme', 'App');
            if (html) inputs.set('html_report_path', 'report.html');

            await run();

            expect(mockExec).toHaveBeenCalledOnce();
            if (html) expect(outputs.get('html_report_path')).toBe('report.html');
        }
    );

    test('finds a scheme beyond the report project limit in a nested container-relative group', async () => {
        const workspace = path.join(checkout, 'App.xcworkspace');
        lockfile = path.join(workspace, 'xcshareddata', 'swiftpm', 'Package.resolved');
        write(lockfile, resolved('1.0.0'));
        write(
            path.join(workspace, 'contents.xcworkspacedata'),
            `<Workspace version="1.0">${'<FileRef location="group:Support.xcodeproj"/>'.repeat(256)}
            <Group name="Modules" location="group:Modules"><Group name="Root" location="container:">
            <FileRef location="group:App.xcodeproj"/></Group></Group></Workspace>`
        );
        fs.mkdirSync(path.join(checkout, 'Support.xcodeproj'));
        write(path.join(checkout, 'App.xcodeproj', 'xcshareddata', 'xcschemes', 'App.xcscheme'), '');
        inputs.delete('project_file');
        inputs.set('workspace_file', workspace);
        inputs.set('scheme', 'App');

        await run();

        expect(mockExec).toHaveBeenCalledOnce();
    });

    test.each([false, true])(
        'rejects scheme path separators and linked metadata (workspace scheme: %s)',
        async (localScheme) => {
            const workspace = path.join(checkout, 'App.xcworkspace');
            const metadata = path.join(workspace, 'contents.xcworkspacedata');
            fs.mkdirSync(workspace);
            const ordinaryFile = path.join(checkout, 'workspace.xml');
            write(ordinaryFile, '<Workspace/>');
            fs.symlinkSync(ordinaryFile, metadata);
            if (localScheme) write(path.join(workspace, 'xcshareddata', 'xcschemes', 'App.xcscheme'), '');
            inputs.delete('project_file');
            inputs.set('workspace_file', workspace);
            inputs.set('scheme', 'dir/name');
            await expect(run()).rejects.toThrow('scheme must be a name');
            inputs.set('scheme', 'App');
            await expect(run()).rejects.toThrow('symbolic links');
            expect(mockExec).not.toHaveBeenCalled();
        }
    );
});

describe('report publication', () => {
    test('publishes a report when runner command paths are unset or empty', async () => {
        vi.stubEnv('GITHUB_ENV', undefined);
        vi.stubEnv('GITHUB_OUTPUT', '');
        vi.stubEnv('GITHUB_PATH', undefined);
        vi.stubEnv('GITHUB_STATE', undefined);
        vi.stubEnv('GITHUB_STEP_SUMMARY', undefined);
        inputs.set('sbom_path', 'report.json');

        await run();

        expect(outputs.get('sbom_path')).toBe('report.json');
        expect(JSON.parse(fs.readFileSync(path.join(checkout, 'report.json'), 'utf8')).bomFormat).toBe('CycloneDX');
    });

    const appLocation = 'https://example.test/owner/example.git';
    const testLocation = 'https://example.test/owner/test-helpers.git';

    test('matches a JSON project requirement to its pin without modifying the project', async () => {
        const file = path.join(project, 'project.xcproj');
        const metadata = `{
            "packages": [
                { "kind": "remote", "repository": "${appLocation}", "version": { "up-to-next-major-version": "1.0.0", }, },
            ],
            "targets": [],
        }`;
        write(file, metadata);
        inputs.set('html_report_path', 'report.html');

        await run();

        const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
        expect(html).toContain('<span class="node direct">example 1.0.0</span>');
        expect(html).not.toContain('Some project requirements');
        expect(fs.readFileSync(file, 'utf8')).toBe(metadata);
    });

    function projectWithAppAndTestPackages() {
        write(
            path.join(project, 'project.pbxproj'),
            `{
    rootObject = PROJECT;
    objects = {
        PROJECT = { isa = PBXProject; packageReferences = (APP, HELPERS); targets = (APP_TARGET, TEST_TARGET); };
        APP = { isa = XCRemoteSwiftPackageReference; repositoryURL = "${appLocation}"; };
        HELPERS = { isa = XCRemoteSwiftPackageReference; repositoryURL = "${testLocation}"; };
        APP_TARGET = { isa = PBXNativeTarget; productType = "com.apple.product-type.application"; packageProductDependencies = (APP_PRODUCT); };
        TEST_TARGET = { isa = PBXNativeTarget; productType = "com.apple.product-type.bundle.unit-test"; packageProductDependencies = (TEST_PRODUCT); };
        APP_PRODUCT = { isa = XCSwiftPackageProductDependency; package = APP; };
        TEST_PRODUCT = { isa = XCSwiftPackageProductDependency; package = HELPERS; };
    };
}`
        );
        const lock = JSON.parse(resolved('1.0.0'));
        lock.pins.push({ identity: 'test-helpers', location: testLocation, state: { version: '2.0.0' } });
        return lock;
    }

    function packageRow(html: string, name: string) {
        return html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)?.find((row) => row.includes(`>${name}</a>`));
    }

    describe('release checks', () => {
        function returnTags(...tags: string[]) {
            mockGit.mockImplementationOnce(() => {
                const child = Object.assign(new EventEmitter(), {
                    stdout: new PassThrough(),
                    stderr: new PassThrough()
                });
                queueMicrotask(() => {
                    for (const tag of tags) child.stdout.write(`${'a'.repeat(40)}\trefs/tags/${tag}\n`);
                    child.emit('close', 0);
                });
                return child;
            });
        }

        beforeEach(() => {
            inputs.set('mode', 'check');
        });

        afterEach(() => {
            expect(mockExec).not.toHaveBeenCalled();
            expect(mockLatest).not.toHaveBeenCalled();
            expect(state.size).toBe(0);
        });

        function declare(version: Record<string, string>, directory = project) {
            const metadata = JSON.stringify({ packages: [{ kind: 'remote', repository: appLocation, version }] });
            write(path.join(directory, 'project.xcproj'), metadata);
            return metadata;
        }

        test.each([
            ['lockfile', ''],
            ['minimum', 'Provisional minimum 1.2.3 (upToNextMajorVersion 1.0.0 → 1.2.3)'],
            ['patch', 'Proposed 1.2.4 (upToNextMajorVersion 1.0.0 → 1.2.4)'],
            ['minor', 'Proposed 1.3.0 (upToNextMajorVersion 1.0.0 → 1.3.0)'],
            ['major', 'Proposed 2.0.0 (upToNextMajorVersion 1.0.0 → 2.0.0)']
        ])('previews %s without changing the release check, project, lockfile or SBOM', async (strategy, expected) => {
            const original = declare({ 'up-to-next-major-version': '1.0.0' });
            const lock = JSON.parse(resolved('1.2.3'));
            lock.pins.push({ identity: 'transitive', location: testLocation, state: { version: '1.0.0' } });
            const before = JSON.stringify(lock);
            write(lockfile, before);
            inputs.set('update_strategy', strategy);
            inputs.set('html_report_path', 'report.html');
            inputs.set('sbom_path', 'report.json');
            returnTags('2.0.0', '1.2.4', 'v1.3.0', '1.2.3', '1.2.0', '1.2.6-beta', '3.0.0-rc.1');
            returnTags('1.0.1');

            await run();
            await post();

            expect(mockGit).toHaveBeenCalledTimes(2);
            expect(outputs.get('dependenciesChanged')).toBe('false');
            expect(outputs.get('updatesAvailable')).toBe('true');
            expect(outputs.get('checkComplete')).toBe('true');
            expect(JSON.parse(outputs.get('check_result')!)).toMatchObject({
                updatesAvailable: 'true',
                checkComplete: true
            });
            const summary = outputs.get('summary')!;
            const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
            expect(summary.split('\n')[1]).toBe('- available: ` example `: ` 1.2.3 ` → ` 2.0.0 `');
            expect(packageRow(html, 'example')).toContain('<code>2.0.0</code>');
            if (strategy === 'lockfile') {
                expect(summary).not.toContain('preview');
                expect(html).not.toContain('Requirement preview');
            } else {
                expect(summary).toContain(`- preview: \` example \` pinned at \` 1.2.3 \` — \` ${expected} \``);
                expect(summary).not.toContain('- preview: ` transitive `');
                expect(html).toContain(`Requirement preview (${strategy})`);
                expect(packageRow(html, 'example')).toContain(expected);
                expect(packageRow(html, 'transitive')).toContain('Managed by the resolver');
            }
            expect(fs.readFileSync(path.join(project, 'project.xcproj'), 'utf8')).toBe(original);
            expect(fs.readFileSync(lockfile, 'utf8')).toBe(before);
            const sbom = fs.readFileSync(path.join(checkout, 'report.json'), 'utf8');
            expect(sbom).toContain('1.2.3');
            expect(sbom).not.toContain('1.2.4');
        });

        test.each(['minimum', 'patch'])(
            'skips ignored and unlisted pins before %s proposals or Git queries',
            async (strategy) => {
                declare({ 'up-to-next-major-version': '1.0.0' });
                const lock = JSON.parse(resolved('1.2.3'));
                lock.pins.push({ identity: 'helper', location: testLocation, state: { version: '1.0.0' } });
                write(lockfile, JSON.stringify(lock));
                inputs.set('update_strategy', strategy);
                inputs.set('ignored_packages', 'unused, EXAMPLE\nother');
                inputs.set('allowed_sources', appLocation);
                inputs.set('html_report_path', 'report.html');
                inputs.set('sbom_path', 'report.json');
                await run();
                expect(mockGit).not.toHaveBeenCalled();
                expect(outputs.get('updatesAvailable')).toBe('unknown');
                expect(outputs.get('checkComplete')).toBe('false');
                expect(outputs.get('summary')).toContain('Skipped: Ignored by ignored_packages');
                expect(outputs.get('summary')).toContain('Repository outside allowed_sources');
                const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
                expect(packageRow(html, 'example')).toContain('Skipped: Ignored by ignored_packages');
                expect(html).not.toMatch(/Provisional minimum|Proposed /);
                expect(JSON.parse(fs.readFileSync(path.join(checkout, 'report.json'), 'utf8')).components).toHaveLength(
                    2
                );
            }
        );

        test('matches only complete Git locations including scheme, port, path and suffix', async () => {
            inputs.set(
                'allowed_sources',
                appLocation + '\n\n git@github.com:org/pkg.git\r\nssh://git@git.test:2222/owner/lib'
            );
            const lock = JSON.parse(resolved('1.2.3'));
            for (const location of [
                'http://example.test/owner/example.git',
                'https://example.test.evil/owner/example.git',
                'https://example.test:9443/owner/example.git',
                'https://example.test/other/example.git',
                'https://example.test/owner/example',
                'https://example.test/owner/../owner/example.git',
                'https://user:secret@example.test/owner/example.git',
                'https://example.test/owner/example.git?token=secret',
                'ssh://git@git.test:22/owner/lib',
                'git@github.com:org/pkg.git',
                'ssh://git@git.test:2222/owner/lib'
            ]) {
                lock.pins.push({ identity: 'extra-' + lock.pins.length, location, state: { version: '1.0.0' } });
            }
            write(lockfile, JSON.stringify(lock));
            returnTags('1.3.0');
            returnTags('1.0.0');
            returnTags('1.0.0');
            await run();
            expect(mockGit.mock.calls.map(([, args]) => args.at(-1))).toEqual([
                appLocation,
                'git@github.com:org/pkg.git',
                'ssh://git@git.test:2222/owner/lib'
            ]);
            expect(outputs.get('updatesAvailable')).toBe('true');
            expect(outputs.get('checkComplete')).toBe('false');
            expect(outputs.get('summary')).toContain('Skipped: 9.');
            expect(outputs.get('summary')).not.toContain('secret');
        });

        test.each([
            'file:///something',
            'https://example.test/',
            'ssh://git.test',
            'https://secret@example.test/lib',
            'ssh://user:secret@example.test/lib',
            appLocation + '?secret',
            appLocation + ',' + testLocation
        ])('rejects invalid allowed_sources entries before any requests (%s)', async (location) => {
            inputs.set('allowed_sources', appLocation + '\n' + location);
            await expect(run()).rejects.toThrow(/^allowed_sources [^:]+\.$/);
            expect(mockGit).not.toHaveBeenCalled();
        });

        test('intersects explicit range ceilings across PBX and JSON workspace projects', async () => {
            const workspace = path.join(checkout, 'App.xcworkspace');
            const second = path.join(checkout, 'Two.xcodeproj');
            write(
                path.join(workspace, 'contents.xcworkspacedata'),
                `<Workspace>
                <FileRef location="group:MyApp.xcodeproj"/>
                <FileRef location="group:Two.xcodeproj"/>
                <FileRef location="group:Three.xcodeproj"/>
            </Workspace>`
            );
            write(path.join(workspace, 'xcshareddata/xcschemes/App.xcscheme'), '');
            write(path.join(workspace, 'xcshareddata/swiftpm/Package.resolved'), resolved('1.2.3'));
            declare({ 'version-range': '1.0..<1.9.0' });
            write(
                path.join(second, 'project.pbxproj'),
                `{
                rootObject = PROJECT;
                objects = {
                    PROJECT = { isa = PBXProject; packageReferences = (EXAMPLE); };
                    EXAMPLE = { isa = XCRemoteSwiftPackageReference; repositoryURL = "${appLocation}";
                        requirement = {kind = versionRange; minimumVersion = 1.2.0; maximumVersion = 1.3.0; };
                    };
                };
            }`
            );
            declare(
                { 'version-range-min': '1.1.0', 'version-range-max': '2.0.0' },
                path.join(checkout, 'Three.xcodeproj')
            );
            inputs.delete('project_file');
            inputs.set('workspace_file', 'App.xcworkspace');
            inputs.set('scheme', 'App');
            inputs.set('update_strategy', 'major');
            inputs.set('html_report_path', 'report.html');
            returnTags('1.2.4', '1.3.0', '1.2.10', '2.0.0', '1.2.9');
            await run();
            const summary = outputs.get('summary')!;
            expect(mockGit).toHaveBeenCalledTimes(1);
            expect(summary).toContain('Proposed 1.2.10');
            expect(summary).toContain('versionRange 1.0..<1.9.0 → 1.2.10..<1.9.0');
            expect(summary).toContain('versionRange 1.2.0..<1.3.0 → 1.2.10..<1.3.0');
            expect(summary).toContain('versionRange 1.1.0..<2.0.0 → 1.2.10..<2.0.0');
            expect(fs.readFileSync(path.join(checkout, 'report.html'), 'utf8')).toContain('1.2.10..&lt;1.3.0');
        });

        test('blocks ambiguous previews without suppressing newer tag detection', async () => {
            declare({ version: '1.0.0' });
            const lock = JSON.parse(resolved('1.0.0'));
            lock.pins.push({ ...lock.pins[0], identity: 'alias' });
            write(lockfile, JSON.stringify(lock));
            inputs.set('update_strategy', 'major');
            inputs.set('html_report_path', 'report.html');
            returnTags('2.0.0');
            returnTags('2.0.0');
            await run();
            expect(outputs.get('summary')).toContain('incomplete or ambiguous project requirements');
            expect(outputs.get('updatesAvailable')).toBe('true');
            expect(outputs.get('summary')).not.toContain('Proposed');
            expect(fs.readFileSync(path.join(checkout, 'report.html'), 'utf8')).toContain(
                'Incomplete project requirements'
            );
        });

        test('distinguishes no direct requirements from incomplete discovery', async () => {
            write(path.join(project, 'project.xcproj'), '{"packages":[]}');
            inputs.set('update_strategy', 'patch');
            returnTags('1.0.1');
            await run();
            expect(outputs.get('summary')).toContain('No direct requirements found.');
        });

        test.each([
            ['check', 'invalid'],
            ['update', 'invalid'],
            ['validate', 'major'],
            ['report', 'minimum'],
            ['publish', 'minor']
        ])('rejects invalid %s and %s combinations before any writes', async (mode, strategy) => {
            inputs.set('mode', mode);
            inputs.set('update_strategy', strategy);
            await expect(run()).rejects.toThrow('update_strategy');
            expect(mockGit).not.toHaveBeenCalled();
            expect(outputs.size).toBe(0);
            expect(fs.readFileSync(lockfile, 'utf8')).toBe(resolved('1.0.0'));
        });

        test('shares Git results across Markdown and HTML while preserving the original lockfile and SBOM versions', async () => {
            const lock = projectWithAppAndTestPackages();
            lock.pins[0].state.version = '1.0.2';
            lock.pins.push({ identity: 'docs `preview`<img>\n##[error]', state: { branch: 'main' } });
            const original = JSON.stringify(lock);
            write(lockfile, original);
            returnTags('v1.0.10');
            returnTags('2.0.0');
            inputs.set('html_report_path', 'report.html');
            inputs.set('sbom_path', path.join(runner, 'sbom.json'));
            await run();
            await post();

            expect(mockGit).toHaveBeenCalledTimes(2);
            expect(outputs.get('dependenciesChanged')).toBe('false');
            expect(outputs.get('updatesAvailable')).toBe('true');
            expect(outputs.get('checkComplete')).toBe('false');
            expect(outputs.get('summary')?.split('\n')).toEqual([
                'Newer stable tags found: 1. Skipped: 1. Project compatibility was not checked.',
                '- available: ` example `: ` 1.0.2 ` → ` 1.0.10 `',
                '- skipped: `` docs `preview`<img>\\u{a}##[error] `` (No stable pinned version)'
            ]);
            expect(mockInfo.mock.calls.flat().join('')).not.toContain('##[');
            expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
            expect(fs.readdirSync(checkout).sort()).toEqual(['MyApp.xcodeproj', 'report.html']);
            expect(fs.readdirSync(runner)).toEqual(['sbom.json']);
            expect(outputs.get('html_report_path')).toBe('report.html');
            expect(outputs.get('sbom_path')).toBe(path.join(runner, 'sbom.json'));
            const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
            expect(html).toContain(
                'Checked 2 of 3 packages for newer stable tags. Project compatibility was not checked.'
            );
            expect(html).toContain('<th>Release check</th>');
            expect(html).toContain('<th>Latest available</th>');
            expect(html).not.toMatch(/Dependency graph|<th>Change<|Added:|Updated:|Removed:|<img>/);
            expect(packageRow(html, 'example')).toContain('<code>1.0.2</code>');
            expect(packageRow(html, 'example')).toContain('<code>1.0.10</code>');
            expect(packageRow(html, 'example')).toContain('Newer tag available');
            expect(packageRow(html, 'test-helpers')).toContain('No newer tag');
            expect(html).toContain('Skipped: No stable pinned version');
            const sbom = fs.readFileSync(path.join(runner, 'sbom.json'), 'utf8');
            expect(sbom).not.toContain('1.0.10');
            expect(JSON.parse(sbom).components).toContainEqual(
                expect.objectContaining({ name: 'example', version: '1.0.2' })
            );
        });

        test.each([
            ['1.0.1', 'true', 'true', '- available:'],
            ['1.0.0', 'false', 'true', 'Newer stable tags found: 0. Skipped: 0.'],
            ['2.0.0-rc.1', 'unknown', 'false', 'No stable version tags']
        ])('publishes the availability of %s without report paths', async (tag, available, complete, expected) => {
            returnTags(tag);
            await run();
            expect(outputs.get('updatesAvailable')).toBe(available);
            expect(outputs.get('checkComplete')).toBe(complete);
            expect(outputs.get('dependenciesChanged')).toBe('false');
            expect(outputs.get('summary')).toContain(expected);
            if (available === 'unknown') expect(outputs.get('summary')).toContain('Update availability unknown.');
            expect(outputs.has('html_report_path')).toBe(false);
            expect(outputs.has('sbom_path')).toBe(false);
        });

        test('keeps new releases and the skipped count visible when the Markdown summary is truncated', async () => {
            const lock = JSON.parse(resolved('1.0.0'));
            const skipped = Array.from({ length: 10 }, (_, index) => ({ identity: `${index}${'界'.repeat(4096)}` }));
            lock.pins.unshift(...skipped);
            write(lockfile, JSON.stringify(lock));
            returnTags('2.0.0');
            await run();
            const summary = outputs.get('summary')!;
            expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(64 * 1024);
            expect(summary).toContain('Skipped: 10.');
            expect(summary).toContain('- available: ` example `: ` 1.0.0 ` → ` 2.0.0 `');
            expect(summary.split('\n').at(-1)).toBe('- … 5 more package checks');
            expect(outputs.get('updatesAvailable')).toBe('true');
            expect(outputs.get('checkComplete')).toBe('false');
        });

        test('rejects invalid lockfiles before contacting Git or writing reports', async () => {
            inputs.set('html_report_path', 'report.html');
            write(lockfile, 'invalid');
            await expect(run()).rejects.toThrow('invalid format');
            expect(mockGit).not.toHaveBeenCalled();
            expect(fs.readFileSync(lockfile, 'utf8')).toBe('invalid');
            expect(outputs.size).toBe(0);
            expect(fs.existsSync(path.join(checkout, 'report.html'))).toBe(false);
        });
    });

    describe('offline reports', () => {
        beforeEach(() => {
            inputs.set('mode', 'report');
        });

        afterEach(() => {
            expect(mockExec).not.toHaveBeenCalled();
            expect(mockLatest).not.toHaveBeenCalled();
            expect(mockGit).not.toHaveBeenCalled();
            expect(outputs.has('updatesAvailable')).toBe(false);
            expect(outputs.has('checkComplete')).toBe(false);
            expect(state.size).toBe(0);
        });

        test('reports the existing pins without checking updates or changing the project', async () => {
            const original = JSON.stringify(projectWithAppAndTestPackages());
            write(lockfile, original);
            inputs.set('html_report_path', 'reports/deps.html');
            inputs.set('sbom_path', path.join(runner, 'sbom.json'));
            await run();
            await post();

            expect(outputs.get('dependenciesChanged')).toBe('false');
            expect(outputs.get('summary')).toBe(
                'Offline report from Package.resolved (2 packages). Updates were not checked.'
            );
            expect(outputs.get('html_report_path')).toBe('reports/deps.html');
            expect(outputs.get('sbom_path')).toBe(path.join(runner, 'sbom.json'));
            expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
            expect(fs.readdirSync(checkout).sort()).toEqual(['MyApp.xcodeproj', 'reports']);
            expect(fs.readdirSync(runner)).toEqual(['sbom.json']);
            const html = fs.readFileSync(path.join(checkout, 'reports/deps.html'), 'utf8');
            expect(html).toContain('Updates were not checked.');
            expect(html).toContain('Total: 2');
            expect(html).not.toMatch(/Dependency graph|Latest available|<th>Change<|Added:|Updated:|Removed:/);
            expect(packageRow(html, 'example')).toContain('<code>1.0.0</code>');
            expect(packageRow(html, 'test-helpers')).toContain('Development');
            expect(JSON.parse(fs.readFileSync(path.join(runner, 'sbom.json'), 'utf8')).components).toMatchObject([
                { name: 'example', scope: 'required' },
                { name: 'test-helpers', scope: 'required' }
            ]);
        });

        function useWorkspace() {
            const workspace = path.join(checkout, 'App.xcworkspace');
            const workspaceLock = path.join(workspace, 'xcshareddata', 'swiftpm', 'Package.resolved');
            write(workspaceLock, resolved('2.0.0'));
            write(path.join(workspace, 'xcshareddata', 'xcschemes', 'App.xcscheme'), '');
            write(
                path.join(workspace, 'contents.xcworkspacedata'),
                '<Workspace><FileRef location="group:MyApp.xcodeproj"/></Workspace>'
            );
            inputs.delete('project_file');
            inputs.set('workspace_file', workspace);
            inputs.set('scheme', 'App');
            return workspaceLock;
        }

        test('reads the workspace lockfile and applies explicit SBOM exclusions', async () => {
            const workspaceLock = useWorkspace();
            inputs.set('development_packages', 'Example');
            inputs.set('sbom_path', 'sbom.json');
            await run();

            expect(JSON.parse(fs.readFileSync(path.join(checkout, 'sbom.json'), 'utf8')).components).toMatchObject([
                { name: 'example', version: '2.0.0', scope: 'excluded' }
            ]);
            expect(outputs.has('html_report_path')).toBe(false);
            expect(outputs.get('summary')).toContain('1 package)');
            expect(fs.readFileSync(workspaceLock, 'utf8')).toBe(resolved('2.0.0'));
            expect(fs.readFileSync(lockfile, 'utf8')).toBe(resolved('1.0.0'));
        });

        test('allows reports when the runner directory has an Xcode-like name', async () => {
            const directory = path.join(runner, 'job.xcconfig');
            fs.mkdirSync(directory);
            vi.stubEnv('RUNNER_TEMP', directory);
            const file = path.join(directory, 'report.html');
            inputs.set('html_report_path', file);

            await run();

            expect(outputs.get('html_report_path')).toBe(file);
            expect(fs.readFileSync(file, 'utf8')).toContain('Updates were not checked.');
        });

        test('provides a summary even without report paths', async () => {
            write(lockfile, JSON.stringify({ pins: [] }));
            await run();
            expect(outputs.get('summary')).toContain('0 packages');
            expect(outputs.has('html_report_path')).toBe(false);
            expect(outputs.has('sbom_path')).toBe(false);
        });

        test('requires an existing, regular and valid lockfile before writing reports', async () => {
            inputs.set('sbom_path', 'sbom.json');
            write(lockfile, 'invalid');
            await expect(run()).rejects.toThrow('invalid format');
            expect(fs.readFileSync(lockfile, 'utf8')).toBe('invalid');
            fs.unlinkSync(lockfile);
            await expect(run()).rejects.toThrow();
            fs.symlinkSync(path.join(runner, 'external'), lockfile);
            await expect(run()).rejects.toThrow('symbolic links');
            expect(outputs.size).toBe(0);
            expect(fs.existsSync(path.join(checkout, 'sbom.json'))).toBe(false);
        });

        test.each([
            'MyApp.xcodeproj/project.pbxproj',
            'MyApp.xcodeproj/project.xcproj',
            'Config/Release.xcconfig',
            'App.xcworkspace/xcshareddata/WorkspaceSettings.xcsettings',
            'App.xcworkspace/contents.xcworkspacedata',
            'App.xcworkspace/xcshareddata/xcschemes/App.xcscheme',
            'MyApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved'
        ])('protects Xcode input %s before publishing either report', async (relative) => {
            useWorkspace();
            const file = path.join(checkout, relative);
            if (!fs.existsSync(file)) write(file, 'original');
            const before = fs.readFileSync(file, 'utf8');
            inputs.set('sbom_path', 'sbom.json');
            inputs.set('html_report_path', relative);
            await expect(run()).rejects.toThrow('Xcode');
            expect(fs.readFileSync(file, 'utf8')).toBe(before);
            expect(fs.existsSync(path.join(checkout, 'sbom.json'))).toBe(false);
            expect(outputs.size).toBe(0);
        });

        test('protects the active lockfile, runner files and linked output paths', async () => {
            const commandFile = path.join(runner, 'outputs');
            vi.stubEnv('GITHUB_OUTPUT', commandFile);
            inputs.set('html_report_path', commandFile);
            await expect(run()).rejects.toThrow('runner command files');
            inputs.set('html_report_path', lockfile);
            await expect(run()).rejects.toThrow('Package.resolved');
            fs.symlinkSync(commandFile, path.join(checkout, 'report.html'));
            inputs.set('html_report_path', 'report.html');
            await expect(run()).rejects.toThrow('symbolic links');
            expect(fs.readFileSync(lockfile, 'utf8')).toBe(resolved('1.0.0'));
            expect(fs.existsSync(commandFile)).toBe(false);
        });
    });

    test.each([
        { manual: '', badge: 'App' },
        { manual: 'test-helpers', badge: 'Development' }
    ])(
        'keeps direct highlights and uses only explicit badges with incomplete workspace discovery ($badge)',
        async ({ manual, badge }) => {
            const lock = projectWithAppAndTestPackages();
            const workspace = path.join(checkout, 'App.xcworkspace');
            lockfile = path.join(workspace, 'xcshareddata', 'swiftpm', 'Package.resolved');
            write(path.join(project, 'xcshareddata', 'xcschemes', 'App.xcscheme'), '');
            write(
                path.join(workspace, 'contents.xcworkspacedata'),
                '<Workspace><FileRef location="group:MyApp.xcodeproj"/><FileRef location="group:Missing.xcodeproj"/></Workspace>'
            );
            inputs.delete('project_file');
            inputs.set('workspace_file', workspace);
            inputs.set('scheme', 'App');
            inputs.set('html_report_path', 'report.html');
            inputs.set('development_packages', manual);
            mockExec.mockImplementationOnce(async () => write(lockfile, JSON.stringify(lock)));

            await run();

            const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
            expect(html).toContain('Some project requirements could not be read');
            expect(packageRow(html, 'test-helpers')).toContain(badge);
            expect(html).toContain('<span class="node direct">test-helpers 2.0.0</span>');
        }
    );

    test('labels both pins of a test-only source but highlights neither as direct', async () => {
        const lock = projectWithAppAndTestPackages();
        lock.pins.push({ identity: 'other-helpers', location: testLocation, state: { version: '3.0.0' } });
        mockExec.mockImplementationOnce(async () => write(lockfile, JSON.stringify(lock)));
        inputs.set('html_report_path', 'report.html');

        await run();

        const html = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
        for (const [name, version] of [
            ['test-helpers', '2.0.0'],
            ['other-helpers', '3.0.0']
        ]) {
            expect(packageRow(html, name)).toContain('🛠 Development');
            expect(html).toContain(`<span class="node">${name} ${version}</span>`);
        }
        expect(html).toContain('<span class="node direct">example 1.0.0</span>');
    });

    test.each([
        {
            mode: 'automatic classification',
            manual: '',
            testBadge: 'Development',
            appBadge: 'App',
            appScope: 'required'
        },
        {
            mode: 'explicit override',
            manual: ' Missing,\n  ExAmPlE ,\n',
            testBadge: 'App',
            appBadge: 'Development',
            appScope: 'excluded'
        }
    ])('publishes both reports with $mode', async (classification) => {
        const lock = projectWithAppAndTestPackages();
        mockExec.mockImplementationOnce(async (_command: string, args: string[]) => {
            write(lockfile, JSON.stringify(lock));
            const scratch = args.at(-1)!;
            write(
                path.join(scratch, 'workspace-state.json'),
                JSON.stringify({
                    object: {
                        dependencies: [
                            {
                                packageRef: { identity: 'example', location: appLocation },
                                state: {
                                    name: 'sourceControlCheckout',
                                    checkoutState: { revision: lock.pins[0].state.revision }
                                },
                                subpath: 'example'
                            }
                        ]
                    }
                })
            );
            write(
                path.join(scratch, 'checkouts', 'example', 'Package.swift'),
                `import PackageDescription
let package = Package(name: "Example", dependencies: [.package(url: "${testLocation}", from: "2.0.0")])`
            );
        });
        mockLatest.mockResolvedValueOnce(new Map([['example', '1.2.0']]));
        const sbomPath = path.join(runner, 'artifacts', 'sbom.json');
        inputs.set('html_report_path', 'artifacts/deps.html');
        inputs.set('sbom_path', sbomPath);
        inputs.set('development_packages', classification.manual);

        await run();

        const html = fs.readFileSync(path.join(checkout, 'artifacts', 'deps.html'), 'utf8');
        const appRow = packageRow(html, 'example');
        expect(appRow).toContain(classification.appBadge);
        expect(appRow).toContain('<td><code>1.2.0</code></td>');
        expect(packageRow(html, 'test-helpers')).toContain(classification.testBadge);
        expect(html).toMatch(/example 1\.0\.0<\/span> .*aria-label="depends on".*test-helpers 2\.0\.0/);
        const { components } = JSON.parse(fs.readFileSync(sbomPath, 'utf8'));
        expect(components).toMatchObject([
            { name: 'example', scope: classification.appScope },
            { name: 'test-helpers', scope: 'required' }
        ]);
        expect(outputs.get('html_report_path')).toBe('artifacts/deps.html');
        expect(outputs.get('sbom_path')).toBe(sbomPath);
    });

    test('accepts a canonical report path when RUNNER_TEMP has an alias', async () => {
        const alias = path.join(temporary, 'runner-alias');
        fs.symlinkSync(runner, alias);
        vi.stubEnv('RUNNER_TEMP', alias);
        const sbom = path.join(runner, 'sbom.json');
        inputs.set('sbom_path', sbom);

        await run();

        expect(outputs.get('sbom_path')).toBe(sbom);
        expect(JSON.parse(fs.readFileSync(sbom, 'utf8')).components[0].name).toBe('example');
        expect(mockLatest).not.toHaveBeenCalled();
    });

    test('still publishes the HTML report when Xcode leaves no checkout directory', async () => {
        inputs.set('mode', 'update');
        inputs.set('html_report_path', 'report.html');
        mockExec.mockImplementationOnce(async (_command: string, args: string[]) => {
            fs.rmdirSync(args.at(-1)!);
            write(lockfile, resolved('1.0.0'));
        });

        await run();

        const report = fs.readFileSync(path.join(checkout, 'report.html'), 'utf8');
        expect(report).toContain('example</a>');
        expect(report).not.toContain('Dependency graph');
        expect(outputs.get('html_report_path')).toBe('report.html');
    });

    test('rejects a report destination outside the checkout and runner temp', async () => {
        inputs.set('html_report_path', path.join(temporary, 'report.html'));
        await expect(run()).rejects.toThrow('Report output must be inside the checkout or RUNNER_TEMP.');
        expect(mockExec).not.toHaveBeenCalled();
    });

    test('rejects two reports at the same path even when letter case differs', async () => {
        inputs.set('html_report_path', 'Reports/dependencies');
        inputs.set('sbom_path', 'reports/Dependencies');
        await expect(run()).rejects.toThrow('separate from Package.resolved and runner command files');
        expect(mockExec).not.toHaveBeenCalled();
    });

    test('keeps the SBOM available if subsequent HTML work fails', async () => {
        const sbom = path.join(runner, 'sbom.json');
        inputs.set('sbom_path', sbom);
        inputs.set('html_report_path', 'artifacts/deps.html');
        mockLatest.mockImplementationOnce(async () => {
            expect(fs.existsSync(sbom)).toBe(true);
            throw new Error('HTML lookup failed');
        });
        await expect(run()).rejects.toThrow('HTML lookup failed');
        expect(JSON.parse(fs.readFileSync(sbom, 'utf8')).components[0].scope).toBe('required');
        expect(outputs.get('sbom_path')).toBe(sbom);
        expect(outputs.has('html_report_path')).toBe(false);
        await post();
        expect(fs.readdirSync(runner)).toEqual(['sbom.json']);
    });

    test('refuses to write through a linked report directory', async () => {
        fs.symlinkSync(runner, path.join(checkout, 'artifacts'));
        inputs.set('html_report_path', 'artifacts/deps.html');
        await expect(run()).rejects.toThrow('symbolic links');
        expect(fs.readdirSync(runner)).toEqual([]);
        expect(outputs.has('html_report_path')).toBe(false);
    });

    test('keeps report paths separate from runner command files and the lockfile', async () => {
        const stateFile = path.join(runner, 'action-state');
        write(stateFile, 'state');
        vi.stubEnv('GITHUB_STATE', stateFile);
        inputs.set('html_report_path', stateFile);
        await expect(run()).rejects.toThrow('separate from Package.resolved and runner command files');
        expect(fs.readFileSync(stateFile, 'utf8')).toBe('state');
        fs.unlinkSync(stateFile);
        await expect(run()).rejects.toThrow('separate from Package.resolved and runner command files');
        inputs.set('html_report_path', lockfile);
        await expect(run()).rejects.toThrow('separate from Package.resolved and runner command files');
        expect(mockExec).not.toHaveBeenCalled();
    });
});
