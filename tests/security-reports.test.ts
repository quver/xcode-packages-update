import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { comparePackages, type PackageInfo } from '../src/packages.js';
import { generateHtmlReport } from '../src/report-html.js';
import { getLatestVersions } from '../src/report-git.js';
import { buildDependencyGraph, detectDevPackages, scanSelectedProjects } from '../src/report-graph.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

class GitProcess extends EventEmitter {
    readonly pid = 12345;
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly kill = vi.fn();
}

const repository = (name: string) => `https://packages.example/community/${name}.git`;
const tagLine = (tag: string) => `${'a'.repeat(40)}\trefs/tags/${tag}`;
const info = (url: string, revision = 'a'.repeat(40)): PackageInfo => ({ version: '1.0.0', url, state: { revision } });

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
                ['local', info('file:///packages/local')],
                ['remote', info(repository('remote'))]
            ])
        );
        expect(spawn).toHaveBeenCalledOnce();
        expect(spawn).toHaveBeenCalledWith(
            'git',
            ['ls-remote', '--tags', '--refs', '--', repository('remote')],
            expect.objectContaining({ detached: true, env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0' }) })
        );

        git.stdout.write(tagLine('v2.0'));
        git.stdout.write(`.0\n${tagLine('v3.0.0-rc.1')}\n`);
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
        const versions = getLatestVersions(new Map([['remote', info(repository('remote'))]])).then(settled);

        await vi.advanceTimersByTimeAsync(15_000);
        expect(kill).toHaveBeenCalledWith(-git.pid, 'SIGKILL');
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
        const versions = getLatestVersions(new Map([['remote', info(repository('remote'))]]));
        git.stdout.write(`${tagLine('v1.0.0')}\n`);
        git.stderr.write(Buffer.alloc(1024 * 1024));
        git.emit('close', 0);
        expect(kill).toHaveBeenCalledWith(-git.pid, 'SIGKILL');
        await expect(versions).resolves.toEqual(new Map());
    });

    test('ignores a failed Git process even if it returned some refs', async () => {
        const git = new GitProcess();
        spawn.mockReturnValueOnce(git);
        const versions = getLatestVersions(new Map([['remote', info(repository('remote'))]]));
        git.stdout.write(`${tagLine('v1.0.0')}\n`);
        git.emit('close', 1);
        await expect(versions).resolves.toEqual(new Map());
    });
});

describe('scoped, offline dependency reports', () => {
    let root: string;
    let checkouts: string;

    function write(file: string, content: string): void {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }

    function project(name: string, directPackage: string, targetType: string): string {
        const dir = path.join(root, `${name}.xcodeproj`);
        write(
            path.join(dir, 'project.pbxproj'),
            `// !$*UTF8*$!
{
    rootObject = PROJECT;
    objects = {
        PROJECT = { isa = PBXProject; packageReferences = (REFERENCE,); targets = (TARGET); };
        REFERENCE = { isa = XCRemoteSwiftPackageReference; repositoryURL = "${repository(directPackage)}"; };
        TARGET = {
            isa = PBXNativeTarget;
            name = ApplicationTests;
            productType = "${targetType}";
            packageProductDependencies = (PRODUCT);
        };
        PRODUCT = { isa = XCSwiftPackageProductDependency; package = REFERENCE; productName = "${directPackage}"; };
    };
}`
        );
        return dir;
    }

    function checkout(name: string, source: string, revision: string, manifest: string): string {
        const state = {
            object: {
                dependencies: [
                    {
                        packageRef: { identity: name, location: source },
                        state: { name: 'sourceControlCheckout', checkoutState: { revision } },
                        subpath: name
                    }
                ]
            }
        };
        write(path.join(path.dirname(checkouts), 'workspace-state.json'), JSON.stringify(state));
        const dir = path.join(checkouts, name);
        write(path.join(dir, 'Package.swift'), manifest);
        return dir;
    }

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-report-test-')));
        checkouts = path.join(root, 'sources', 'checkouts');
    });

    afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

    test('limits direct references to selected projects and classifies targets by product type', () => {
        const testProject = project('UnitTests', 'test-helpers', 'com.apple.product-type.bundle.unit-test');
        const appProject = project('Main', 'application-kit', 'com.apple.product-type.application');
        project('Unrelated', 'unused-kit', 'com.apple.product-type.bundle.unit-test');
        const packages = new Map(
            ['test-helpers', 'application-kit', 'unused-kit'].map((name) => [name, info(repository(name))])
        );

        const scan = scanSelectedProjects(root, [testProject, appProject]);
        expect(detectDevPackages(packages, scan)).toEqual(new Set(['test-helpers']));
        expect(buildDependencyGraph(packages, scan, checkouts)?.direct).toEqual(
            new Set(['test-helpers', 'application-kit'])
        );
    });

    test('ignores linked and oversized project metadata', () => {
        const linked = path.join(root, 'Linked.xcodeproj');
        const original = project('Original', 'library', 'com.apple.product-type.bundle.unit-test');
        fs.mkdirSync(linked);
        fs.symlinkSync(path.join(original, 'project.pbxproj'), path.join(linked, 'project.pbxproj'));
        const oversized = project('Oversized', 'library', 'com.apple.product-type.bundle.unit-test');
        fs.truncateSync(path.join(oversized, 'project.pbxproj'), 3 * 1024 * 1024);
        const packages = new Map([['library', info(repository('library'))]]);

        const graph = buildDependencyGraph(packages, scanSelectedProjects(root, [linked, oversized]), checkouts);
        expect(graph?.direct.size).toBe(0);
    });

    test('matches a child by repository and never by a matching basename alone', () => {
        checkout(
            'parent',
            repository('parent'),
            'a'.repeat(40),
            `import PackageDescription
let package = Package(name: "Parent", dependencies: [
    .package(url: "${repository('child')}", from: "1.0.0"),
    .package(url: "https://packages.example/other/shared.git", from: "1.0.0"),
    // .package(url: "${repository('commented')}", from: "1.0.0"),
    /* .package(url: "${repository('commented')}", from: "1.0.0"), */
])`
        );
        const packages = new Map(
            ['parent', 'child', 'shared', 'commented'].map((name) => [name, info(repository(name))])
        );

        const graph = buildDependencyGraph(packages, scanSelectedProjects(root, []), checkouts);
        expect(graph?.edges).toEqual(new Map([['parent', ['child']]]));
    });

    test('shows an unknown edge when the checkout revision or manifest selection cannot be established', () => {
        const packages = new Map(['parent', 'child'].map((name) => [name, info(repository(name))]));
        const manifest = `let package = Package(name: "Parent", dependencies: [.package(url: "${repository('child')}", from: "1.0.0")])`;
        const scan = scanSelectedProjects(root, []);
        checkout('parent', repository('parent'), 'b'.repeat(40), manifest);
        expect(buildDependencyGraph(packages, scan, checkouts)?.edges.size).toBe(0);

        const directory = checkout('parent', repository('parent'), 'a'.repeat(40), manifest);
        write(path.join(directory, 'Package@swift-6.0.swift'), manifest);
        expect(buildDependencyGraph(packages, scan, checkouts)?.edges.size).toBe(0);
    });

    test('does not make removed URLs clickable and strips credentials from current links', () => {
        const before = new Map([['removed', info('https://historical.example/removed')]]);
        const after = new Map([
            ['current', info('https://account:sample-password@packages.example/current?sample-query=1')]
        ]);
        const output = generateHtmlReport(before, after, comparePackages(before, after));

        expect(output).toContain('href="https://packages.example/current"');
        expect(output).toContain('removed</td>');
        expect(output).not.toMatch(/historical\.example|sample-password|sample-query/);
    });

    test('does not repeat a long label in full along every incoming edge', () => {
        const largeVersion = 'a'.repeat(10_000);
        const packages = new Map([
            ['library', { ...info(repository('library')), version: largeVersion }],
            ['one', info(repository('one'))],
            ['two', info(repository('two'))]
        ]);
        const graph = {
            direct: new Set<string>(),
            edges: new Map([
                ['one', ['library']],
                ['two', ['library']]
            ])
        };
        const output = generateHtmlReport(
            packages,
            packages,
            comparePackages(packages, packages),
            new Set(),
            new Map(),
            graph
        );

        expect(output.split(largeVersion)).toHaveLength(2);
        expect(output).toContain('Missing links and highlights indicate unknown relationships.');
        expect(output).not.toContain('<script');
    });
});
