import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { comparePackages, type PackageInfo } from '../src/packages.js';
import { generateHtmlReport } from '../src/report-html.js';
import { buildDependencyGraph, classifyHtmlPackages, scanSelectedProjects } from '../src/report-graph.js';
import { repositoryGraphKey } from '../src/repository-url.js';

const repository = (name: string) => `https://packages.example/community/${name}.git`;
const info = (url: string, revision = 'a'.repeat(40)): PackageInfo => ({ version: '1.0.0', url, state: { revision } });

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

    function copiesOfProject(source: string, count: number): string[] {
        return Array.from({ length: count }, (_, index) => {
            const directory = path.join(root, `Project${index}.xcodeproj`);
            fs.mkdirSync(directory);
            fs.linkSync(path.join(source, 'project.pbxproj'), path.join(directory, 'project.pbxproj'));
            return directory;
        });
    }

    function dependency(name: string, source = repository(name), revision = 'a'.repeat(40)) {
        return {
            packageRef: { identity: name, location: source },
            state: { name: 'sourceControlCheckout', checkoutState: { revision } },
            subpath: name
        };
    }

    function workspaceState(dependencies: unknown[]): void {
        write(path.join(path.dirname(checkouts), 'workspace-state.json'), JSON.stringify({ object: { dependencies } }));
    }

    function checkout(name: string, manifest: string): string {
        const dir = path.join(checkouts, name);
        write(path.join(dir, 'Package.swift'), manifest);
        return dir;
    }

    function graphPackages(...names: string[]): Map<string, PackageInfo> {
        return new Map(names.map((name) => [name, info(repository(name))]));
    }

    function scanProjects(...projects: string[]) {
        return scanSelectedProjects(root, { projects, complete: true });
    }

    function edges(packages = graphPackages('parent', 'child')) {
        return buildDependencyGraph(packages, classifyHtmlPackages(packages, scanProjects()), checkouts)?.edges;
    }

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-report-test-')));
        checkouts = path.join(root, 'sources', 'checkouts');
    });

    afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

    test('limits direct references to selected projects and classifies targets by product type', () => {
        const testProject = project('UnitTests', 'test-helpers', 'com.apple.product-type.bundle.unit-test');
        const uiProject = project('UITests', 'ui-helpers', 'com.apple.product-type.bundle.ui-testing');
        const appProject = project('Main', 'application-kit', 'com.apple.product-type.application');
        const appTests = project('AppTests', 'application-kit', 'com.apple.product-type.bundle.unit-test');
        project('Unrelated', 'unused-kit', 'com.apple.product-type.bundle.unit-test');
        const packages = graphPackages('test-helpers', 'ui-helpers', 'application-kit', 'unused-kit');
        packages.set('registry', info(''));

        const scan = scanProjects(testProject, appProject, uiProject, appTests);
        const classification = classifyHtmlPackages(packages, scan);
        expect(classification.development).toEqual(new Set(['test-helpers', 'ui-helpers']));
        expect(buildDependencyGraph(packages, classification, checkouts)?.direct).toEqual(
            new Set(['test-helpers', 'application-kit', 'ui-helpers'])
        );
        const empty = new Map<string, PackageInfo>();
        expect(buildDependencyGraph(empty, classifyHtmlPackages(empty, scan), checkouts)).toBeUndefined();
    });

    test('ignores linked and oversized project metadata', () => {
        const linked = path.join(root, 'Linked.xcodeproj');
        const original = project('Original', 'library', 'com.apple.product-type.bundle.unit-test');
        fs.mkdirSync(linked);
        fs.symlinkSync(path.join(original, 'project.pbxproj'), path.join(linked, 'project.pbxproj'));
        const oversized = project('Oversized', 'library', 'com.apple.product-type.bundle.unit-test');
        fs.truncateSync(path.join(oversized, 'project.pbxproj'), 3 * 1024 * 1024);
        const packages = new Map([['library', info(repository('library'))]]);

        const classification = classifyHtmlPackages(packages, scanProjects(linked, oversized));
        const graph = buildDependencyGraph(packages, classification, checkouts);
        expect(graph?.direct.size).toBe(0);
    });

    test.each([
        ['excessive tokens', '{' + ';'.repeat(150_001)],
        ['excessive nesting', '('.repeat(49) + '())'.repeat(49)],
        ['an unclosed dictionary', '{'],
        ['a punctuation key', '{ ; = value; }'],
        ['a missing equals sign', '{ name value; }'],
        ['a duplicate key', '{ name = one; name = two; }'],
        ['a missing semicolon', '{ name = value }'],
        ['a missing list delimiter', '{ list = (one two); }'],
        ['a missing dictionary value', '{ name = '],
        ['a punctuation value', '{ name = ; }'],
        ['a non-dictionary root', '()'],
        ['extra values after the root', '{} {}'],
        ['missing project objects', '{}'],
        ['an invalid project root reference', '{ rootObject = (); objects = {}; }'],
        ['a project root referencing a scalar', '{ rootObject = ROOT; objects = { ROOT = text; }; }'],
        [
            'an invalid package reference list',
            '{ rootObject = ROOT; objects = { ROOT = { isa = PBXProject; packageReferences = text; }; }; }'
        ],
        [
            'an invalid target list',
            '{ rootObject = ROOT; objects = { ROOT = { isa = PBXProject; packageReferences = (); targets = text; }; }; }'
        ],
        [
            'an unresolved remote package',
            '{ rootObject = ROOT; objects = { ROOT = { isa = PBXProject; packageReferences = (MISSING); }; }; }'
        ],
        [
            'a remote package without a repository URL',
            '{ rootObject = ROOT; objects = { ROOT = { isa = PBXProject; packageReferences = (REF); }; REF = { isa = XCRemoteSwiftPackageReference; }; }; }'
        ]
    ])('treats a project with %s as incomplete', (_label, pbx) => {
        const valid = project('Valid', 'child', 'com.apple.product-type.bundle.unit-test');
        const broken = path.join(root, 'Broken.xcodeproj');
        write(path.join(broken, 'project.pbxproj'), pbx);
        const scan = scanProjects(valid, broken);

        expect(scan.complete).toBe(false);
        expect(classifyHtmlPackages(graphPackages('child'), scan).development).toEqual(new Set());
    });

    test('accepts a project without package references or targets', () => {
        const empty = path.join(root, 'Empty.xcodeproj');
        write(
            path.join(empty, 'project.pbxproj'),
            '{ rootObject = ROOT; objects = { ROOT = { isa = PBXProject; }; }; }'
        );
        const { complete, direct } = scanProjects(empty);
        expect(complete).toBe(true);
        expect(direct).toEqual(new Set());
    });

    test('ignores non-native targets, targets without lists, and products that cannot be matched', () => {
        const selected = path.join(root, 'App.xcodeproj');
        write(
            path.join(selected, 'project.pbxproj'),
            String.raw`{
    rootObject = ROOT;
    objects = {
        ROOT = { isa = PBXProject; packageReferences = (REMOTE); targets = (AGGREGATE, PLAIN, TEST); };
        AGGREGATE = { isa = PBXAggregateTarget; packageProductDependencies = (MATCHED); };
        PLAIN = { isa = PBXNativeTarget; name = "App \"helper\""; };
        TEST = {
            isa = PBXNativeTarget;
            productType = "com.apple.product-type.bundle.unit-test";
            packageProductDependencies = (REMOTE, NO_PACKAGE, UNKNOWN);
        };
        REMOTE = { isa = XCRemoteSwiftPackageReference; repositoryURL = "${repository('child')}"; };
        MATCHED = { isa = XCSwiftPackageProductDependency; package = REMOTE; };
        NO_PACKAGE = { isa = XCSwiftPackageProductDependency; productName = Remote; };
        UNKNOWN = { isa = XCSwiftPackageProductDependency; package = MISSING; };
    };
}`
        );
        const scan = scanProjects(selected);

        expect(scan.complete).toBe(true);
        expect(scan.direct.size).toBe(1);
        expect(classifyHtmlPackages(graphPackages('child'), scan).development).toEqual(new Set());
    });

    test('stops scanning after the project file limit', () => {
        const source = project('Shared', 'child', 'com.apple.product-type.bundle.unit-test');
        const projects = copiesOfProject(source, 255);
        const last = project('Last', 'parent', 'com.apple.product-type.application');
        const overflow = project('Overflow', 'overflow', 'com.apple.product-type.application');
        const scan = scanProjects(...projects, last, overflow);
        expect(scan.complete).toBe(false);
        expect(scan.direct).toEqual(
            new Set([repositoryGraphKey(repository('child')), repositoryGraphKey(repository('parent'))])
        );
    });

    test('stops classifying projects when their combined metadata reaches the byte budget', () => {
        const regular = project('Shared', 'child', 'com.apple.product-type.bundle.unit-test');
        const last = project('Last', 'parent', 'com.apple.product-type.application');
        for (const directory of [regular, last]) {
            const file = path.join(directory, 'project.pbxproj');
            fs.appendFileSync(file, ' '.repeat(2 * 1024 * 1024 - fs.statSync(file).size - 1));
        }
        const projects = copiesOfProject(regular, 3);
        const overflow = project('Overflow', 'overflow', 'com.apple.product-type.application');
        const scan = scanProjects(...projects, last, overflow);
        expect(scan.complete).toBe(false);
        expect(scan.direct).toEqual(
            new Set([repositoryGraphKey(repository('child')), repositoryGraphKey(repository('parent'))])
        );
    });

    test('matches a child by repository and never by a matching basename alone', () => {
        workspaceState([dependency('parent')]);
        checkout(
            'parent',
            `import PackageDescription
let package = Package(name: "Parent", dependencies: [
    .package(url: "${repository('child')}", from: "1.0.0"),
    .package(name: "Child", url: "${repository('child')}"),
    .package(url: "${repository('parent')}"),
    .package(url: "https://packages.example/other/shared.git", from: "1.0.0"),
    // .package(url: "${repository('commented')}", from: "1.0.0"),
    /* outer comment /* nested comment */ .package(url: "${repository('commented')}"), */
])`
        );
        expect(edges(graphPackages('parent', 'child', 'shared', 'commented'))).toEqual(
            new Map([['parent', ['child']]])
        );
    });

    const childCall = `.package(url: "${repository('child')}")`;

    test('leaves edges unknown when a toolchain-specific manifest may be selected', () => {
        workspaceState([dependency('parent')]);
        const directory = checkout('parent', childCall);
        write(path.join(directory, 'Package@swift-6.0.swift'), childCall);
        expect(edges()).toEqual(new Map());
    });

    test.each([
        ['different revision', dependency('parent', repository('parent'), 'b'.repeat(40))],
        ['different repository', dependency('parent', repository('other'))],
        ['unsupported repository', dependency('parent', 'file:///local')],
        ['missing identity', { ...dependency('parent'), packageRef: { location: repository('parent') } }],
        ['missing location', { ...dependency('parent'), packageRef: { identity: 'parent' } }],
        ['missing subpath', { ...dependency('parent'), subpath: null }],
        ['nested subpath', { ...dependency('parent'), subpath: 'parent/subdir' }],
        ['current directory subpath', { ...dependency('parent'), subpath: '.' }],
        ['parent directory subpath', { ...dependency('parent'), subpath: '..' }],
        ['non-checkout state', { ...dependency('parent'), state: { name: 'edited' } }],
        ['missing directory', { ...dependency('parent'), subpath: 'missing' }]
    ])('leaves edges unknown for a workspace entry with %s', (_label, entry) => {
        workspaceState([entry]);
        checkout('parent', childCall);
        expect(edges()).toEqual(new Map());
    });

    test('leaves edges unknown when a resolved pin does not record a commit', () => {
        workspaceState([dependency('parent')]);
        checkout('parent', childCall);
        const packages = graphPackages('child');
        packages.set('parent', { url: repository('parent'), version: '1.0.0' });
        expect(edges(packages)).toEqual(new Map());
    });

    test('reads the older checkout state and ignores malformed dependency entries', () => {
        const parent = dependency('parent');
        parent.state.name = 'checkout';
        workspaceState([null, 'invalid', {}, parent]);
        checkout('parent', childCall);
        expect(edges()).toEqual(new Map([['parent', ['child']]]));
    });

    test.each([
        'not JSON',
        'null',
        '{"object":{}}',
        JSON.stringify({ object: { dependencies: Array.from({ length: 257 }, () => dependency('parent')) } })
    ])('leaves edges unknown for invalid or oversized workspace state (%#)', (state) => {
        checkout('parent', childCall);
        write(path.join(path.dirname(checkouts), 'workspace-state.json'), state);
        expect(edges()).toEqual(new Map());
    });

    test('leaves edges unknown when one identity has multiple qualified checkouts', () => {
        workspaceState([dependency('parent'), { ...dependency('parent'), subpath: 'other' }]);
        checkout('parent', childCall);
        checkout('other', childCall);
        expect(edges()).toEqual(new Map());
    });

    test('does not assign repositories that match multiple pins or no pins to a direct node', () => {
        const referenced = project('Main', 'parent', 'com.apple.product-type.application');
        const unmatched = project('Other', 'not-resolved', 'com.apple.product-type.application');
        const scan = scanProjects(referenced, unmatched);
        const packages = graphPackages('parent', 'child');
        packages.set('other-parent', info(repository('parent')));
        workspaceState([dependency('parent')]);
        checkout('parent', childCall);
        const classification = classifyHtmlPackages(packages, scan);
        expect(buildDependencyGraph(packages, classification, checkouts)).toEqual({
            direct: new Set(),
            edges: new Map()
        });
    });

    test.each([
        ['ambiguous URL labels', `.package(url: "${repository('child')}", url: "${repository('child')}")`],
        ['an explicit path dependency', '.package(path: "../child")'],
        ['a computed URL', '.package(url: origin, from: "1.0.0")'],
        ['a URL concatenation', `.package(url: "${repository('child')}" + suffix)`],
        ['a nested URL argument', `.package(source: resolve(url: "${repository('child')}"))`],
        ['another function with a URL argument', `resolve(url: "${repository('child')}")`],
        ['an escaped URL', String.raw`.package(url: "https:\/\/packages.example/community/child.git")`],
        ['a raw string', `${childCall}\nlet raw = #"hello"#`],
        ['a raw string with multiple delimiters', `${childCall}\nlet raw = ##"hello"##`],
        ['a regex literal', `${childCall}\nlet regex = /hello/`],
        ['a multiline string', `${childCall}\nlet text = """\nexample\n"""`],
        [
            'string interpolation',
            String.raw`${childCall}
let text = "\(hostname)"`
        ],
        ['an unterminated string', `${childCall}\nlet text = "unfinished`],
        ['an unterminated comment', `${childCall}\n/* unfinished`],
        ['an extra closing parenthesis', `${childCall})`],
        ['an unclosed parenthesis', `Package(${childCall}`],
        ['excessive tokens', `${childCall}\n${'x '.repeat(150_001)}`]
    ])('leaves edges unknown for a manifest with %s', (_label, manifest) => {
        workspaceState([dependency('parent')]);
        checkout('parent', manifest);
        expect(edges()).toEqual(new Map());
    });

    test('leaves edges unknown for an empty base manifest', () => {
        workspaceState([dependency('parent')]);
        checkout('parent', '');
        expect(edges()).toEqual(new Map());
    });

    test('bounds checkout directory inspection before choosing a base manifest', () => {
        workspaceState([dependency('parent')]);
        const directory = checkout('parent', childCall);
        for (let index = 0; index < 1023; index++) fs.mkdirSync(path.join(directory, String(index)));
        expect(edges()).toEqual(new Map());
    });

    test('bounds total inferred edges across all checkouts', () => {
        const parents = [dependency('parent'), dependency('other')];
        const packages = graphPackages('parent', 'other');
        const calls = Array.from({ length: 4097 }, (_, index) => {
            const url = `https://packages.example/o/${index}`;
            packages.set(`child-${index}`, info(url));
            return `.package(url: "${url}")`;
        });
        workspaceState(parents);
        checkout('parent', calls.join('\n'));
        checkout('other', calls[0]);
        const result = edges(packages);
        expect(result?.get('parent')).toEqual(Array.from({ length: 4096 }, (_, index) => `child-${index}`));
        expect(result?.has('other')).toBe(false);
    });

    test('counts workspace state against the file budget for checkout manifests', () => {
        const parents = Array.from({ length: 256 }, (_, index) => `parent-${index}`);
        const packages = graphPackages('child', ...parents);
        const entries = parents.map((name) => ({ ...dependency(name), subpath: 'shared' }));
        workspaceState(entries);
        checkout('shared', childCall);

        const result = edges(packages);
        expect(result?.size).toBe(255);
        expect(result?.get('parent-254')).toEqual(['child']);
        expect(result?.has('parent-255')).toBe(false);
    });

    test('counts workspace state against the manifest byte budget', () => {
        const parents = Array.from({ length: 34 }, (_, index) => `parent-${index}`);
        const packages = graphPackages('child', ...parents);
        const entries = parents.map((name) => ({ ...dependency(name), subpath: 'shared' }));
        entries[31].subpath = 'just-over';
        entries[32].subpath = 'remaining';
        workspaceState(entries);
        const state = path.join(path.dirname(checkouts), 'workspace-state.json');
        const budget = 8 * 1024 * 1024 - fs.statSync(state).size - 1;
        const size = Math.floor(budget / 32) - 1;
        checkout('shared', childCall.padEnd(size, ' '));
        const remaining = budget - 31 * (size + 1);
        checkout('just-over', childCall.padEnd(remaining, ' '));
        checkout('remaining', childCall.padEnd(remaining - 1, ' '));

        const result = edges(packages);
        expect(result?.size).toBe(32);
        expect(result?.has('parent-31')).toBe(false);
        expect(result?.get('parent-32')).toEqual(['child']);
        expect(result?.has('parent-33')).toBe(false);
    });

    test('does not make removed URLs clickable and strips credentials from current links', () => {
        const before = new Map([['removed', info('https://historical.example/removed')]]);
        const after = new Map([
            ['current', info('https://account:sample-password@packages.example/current?sample-query=1')]
        ]);
        const output = generateHtmlReport(comparePackages(before, after));

        expect(output).toContain('href="https://packages.example/current"');
        expect(output).toContain('removed</td>');
        expect(output).not.toMatch(/historical\.example|sample-password|sample-query/);
    });

    test('does not repeat a long label in full along every incoming edge', () => {
        const largeVersion = 'a'.repeat(8_192);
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
        const output = generateHtmlReport(comparePackages(packages, packages), new Set(), new Map(), graph);

        expect(output.split(largeVersion)).toHaveLength(2);
        expect(output).toContain('Missing links and highlights indicate unknown relationships.');
        expect(output).not.toContain('<script');
    });
});
