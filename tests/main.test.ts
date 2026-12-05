import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { run } from '../src/main.js';
import { run as post } from '../src/post.js';
import type { ExecOptions } from '@actions/exec';

const { mockExec, mockLatest, mockInfo, mockWarning, inputs, outputs, state } = vi.hoisted(() => ({
    mockExec: vi.fn(),
    mockLatest: vi.fn(),
    mockInfo: vi.fn(),
    mockWarning: vi.fn(),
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
    warning: mockWarning
}));
vi.mock('@actions/exec', () => ({ exec: mockExec }));
vi.mock('../src/report-git.js', () => ({ getLatestVersions: mockLatest }));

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

    test('reports a new revision at the same displayed version', async () => {
        mockExec.mockImplementation(async () => write(lockfile, resolved('1.0.0', 'b'.repeat(40))));
        await run();
        expect(outputs.get('dependenciesChanged')).toBe('true');
        expect(outputs.get('summary')).toContain('repository or revision changed');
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
                state: { branch: 'a'.repeat(4096), revision: 'b'.repeat(40) }
            }));
            write(lockfile, JSON.stringify({ version: 3, pins }));
        });
        await run();
        expect(outputs.get('dependenciesChanged')).toBe('true');
        const summary = outputs.get('summary') ?? '';
        expect(Buffer.byteLength(summary)).toBeLessThan(66_000);
        expect(summary).toContain('more package changes');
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
            options.listeners?.stderr?.(Buffer.from('Diagnostic'));
            write(lockfile, resolved('1.0.0'));
        });
        await run();
        expect(mockInfo).toHaveBeenCalledWith('[xcodebuild] Resolve\\u{d}Packages');
        expect(mockInfo).toHaveBeenCalledWith('[xcodebuild] Diagnostic');
    });
});

describe('input validation', () => {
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
        const references = Array.from({ length: 256 }, (_, index) => {
            const project = `Project${index}.xcodeproj`;
            fs.mkdirSync(path.join(checkout, project));
            return `<FileRef location="group:${project}"/>`;
        });
        write(
            path.join(workspace, 'contents.xcworkspacedata'),
            `<Workspace version="1.0">${references.join('')}
            <Group name="Modules" location="group:Modules"><Group name="Root" location="container:">
            <FileRef location="group:App.xcodeproj"/></Group></Group></Workspace>`
        );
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
    test('writes both reports and publishes the original configured paths', async () => {
        const sbom = path.join(runner, 'artifacts', 'sbom.json');
        inputs.set('html_report_path', 'artifacts/deps.html');
        inputs.set('sbom_path', sbom);
        inputs.set('development_packages', 'ExAmPlE');
        await run();

        expect(outputs.get('html_report_path')).toBe('artifacts/deps.html');
        expect(outputs.get('sbom_path')).toBe(sbom);
        expect(fs.readFileSync(path.join(checkout, 'artifacts', 'deps.html'), 'utf8')).toContain('Development');
        expect(JSON.parse(fs.readFileSync(sbom, 'utf8')).components[0].scope).toBe('excluded');
    });

    test('optional HTML work starts after the SBOM is safely published', async () => {
        const sbom = path.join(runner, 'sbom.json');
        inputs.set('sbom_path', sbom);
        inputs.set('html_report_path', 'artifacts/deps.html');
        mockLatest.mockImplementationOnce(async () => {
            expect(fs.existsSync(sbom)).toBe(true);
            return new Map();
        });
        await run();
        expect(JSON.parse(fs.readFileSync(sbom, 'utf8')).components[0].scope).toBe('required');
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
        inputs.set('html_report_path', lockfile);
        await expect(run()).rejects.toThrow('separate from Package.resolved and runner command files');
        expect(mockExec).not.toHaveBeenCalled();
    });
});
