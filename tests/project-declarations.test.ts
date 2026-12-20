import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { classifyHtmlPackages, scanSelectedProjects } from '../src/report-graph.js';

let root: string;
let project: string;
const url = 'https://github.com/apple/swift-algorithms';
const pin = { url: url + '.git', version: '1.2.1' };
const pins = new Map([['swift-algorithms', pin]]);

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-declarations-')));
    project = path.join(root, 'App.xcodeproj');
    fs.mkdirSync(project);
});

afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

function scan(content: string, format = 'xcproj') {
    fs.writeFileSync(path.join(project, 'project.' + format), content);
    return scanSelectedProjects(root, { projects: [project], complete: true });
}

function pbx(rule: string, references = 'USED') {
    return `{
        rootObject = ROOT;
        objects = {
            ROOT = { isa = PBXProject; name = "🦉"; packageReferences = (${references},); };
            UNUSED = { isa = XCRemoteSwiftPackageReference; repositoryURL = "https://example.test/unused"; };
            USED = {
                isa = XCRemoteSwiftPackageReference;
                repositoryURL = "${url}";
                requirement = { ${rule} };
            };
        };
    }`;
}

function json(rule: string) {
    return `{"name":"🦉","packages":[{"kind":"remote","repository":"${url}","version":{${rule}},},],}`;
}

test.each([
    ['kind = exactVersion; version = "1.2.3";', '"version":"1.2.3"', { kind: 'exactVersion', version: '1.2.3' }],
    [
        'kind = upToNextMajorVersion; minimumVersion = 1.0.0;',
        '"up-to-next-major-version":"1.0.0"',
        { kind: 'upToNextMajorVersion', minimum: '1.0.0' }
    ],
    [
        'kind = upToNextMinorVersion; minimumVersion = 2.3.0;',
        '"up-to-next-minor-version":"2.3.0"',
        { kind: 'upToNextMinorVersion', minimum: '2.3.0' }
    ],
    ['kind = branch; branch = "feature/abc";', '"branch":"feature/abc"', { kind: 'branch', value: 'feature/abc' }],
    ['kind = revision; revision = abc123;', '"revision":"abc123"', { kind: 'revision', value: 'abc123' }],
    [
        'kind = versionRange; minimumVersion = 1.0.0; maximumVersion = "1.3.0";',
        '"version-range":"1.0.0..<1.3.0"',
        { kind: 'versionRange', minimum: '1.0.0', maximum: '1.3.0' }
    ],
    [
        'kind = versionRange; minimumVersion = "1.0.0-beta.1"; maximumVersion = 2.0.0;',
        '"version-range":"1.0.0-beta.1..<2.0.0"',
        { kind: 'versionRange', minimum: '1.0.0-beta.1', maximum: '2.0.0' }
    ],
    [
        'kind = versionRange; minimumVersion = "1.0.0-beta.1"; maximumVersion = 2.0.0;',
        '"version-range-max":"2.0.0","version-range-min":"1.0.0-beta.1"',
        { kind: 'versionRange', minimum: '1.0.0-beta.1', maximum: '2.0.0' }
    ]
] as const)('reads equivalent declarations and exact value positions for %s', (legacy, current, expected) => {
    for (const [format, content] of [
        ['pbxproj', '\uFEFF' + pbx(legacy)],
        ['xcproj', json(current)]
    ]) {
        const result = scan(content, format);
        expect(result.declarationsComplete).toBe(true);
        expect(result.declarations).toHaveLength(1);
        const declaration = result.declarations[0];
        const file = path.join(project, 'project.' + format);
        expect(declaration).toMatchObject({ file, project, format, repository: url, source: url });
        const { kind, ...fields } = declaration.requirement!;
        const values = Object.entries(fields).map(([name, { value, start, end }]) => {
            expect(content.slice(start, end)).toBe(value);
            return [name, value];
        });
        expect({ kind, ...Object.fromEntries(values) }).toEqual(expected);
        fs.unlinkSync(file);
    }
});

test('matches TestApp with the equivalent package and target metadata emitted by Xcode 27.3', () => {
    const fixtures = fs.realpathSync('tests/fixtures');
    const original = scanSelectedProjects(fixtures, {
        projects: [path.join(fixtures, 'TestApp/TestApp.xcodeproj')],
        complete: true
    });
    const converted = scan(`{
      "default-configuration": "Release",
      "configurations": [ "Debug", "Release", ],
      "packages": [
        {
          "kind": "remote",
          "repository": "https://github.com/apple/swift-algorithms",
          "version": { "up-to-next-major-version": "1.0.0", },
        },
      ],
      "targets": [
        {
          "name": "TestApp",
          "product-type": "application",
          "package-product-members": [
            {
              "package": "swift-algorithms",
              "product-name": "Algorithms",
              "build-phase": { "build-phase": "frameworks" },
            },
          ],
        },
      ],
      "products-group": null,
    }`);
    expect(converted.direct).toEqual(new Set([url]));
    expect(converted.application).toEqual(new Set([url]));
    for (const result of [original, converted]) {
        expect(result.declarations[0].requirement).toMatchObject({
            kind: 'upToNextMajorVersion',
            minimum: { value: '1.0.0' }
        });
        expect(classifyHtmlPackages(pins, result)).toMatchObject({
            direct: new Set(['swift-algorithms']),
            declarationsComplete: true
        });
    }
});

test('classifies test target members using the repository name and counts application target dependencies', () => {
    const app = {
        'product-type': 'application',
        dependencies: [{ kind: 'package', package: 'swift-algorithms' }, { kind: 'local-target' }]
    };
    const tests = {
        'full-product-type': 'com.apple.product-type.bundle.ui-testing',
        'package-product-members': [{ package: 'Swift-Algorithms' }]
    };
    const read = (targets: object[]) =>
        scan(
            JSON.stringify({
                packages: [{ kind: 'remote', repository: pin.url, version: { version: '1.0.0' } }],
                targets
            })
        );
    expect(classifyHtmlPackages(pins, read([tests])).development).toEqual(new Set(['swift-algorithms']));
    expect(classifyHtmlPackages(pins, read([tests, app])).development).toEqual(new Set());
});

test('distinguishes workspace completeness and unambiguous resolution from individual requirements', () => {
    const result = scan(json('"version":"1.2.3"'));
    const partial = scanSelectedProjects(root, { projects: [project], complete: false });
    expect(partial.declarationsComplete).toBe(false);
    expect(partial.declarations).toEqual(result.declarations);
    const duplicate = new Map(pins).set('alias', pin);
    for (const packages of [new Map(), duplicate]) {
        expect(classifyHtmlPackages(packages, result).declarationsComplete).toBe(false);
    }
});

test('does not choose between two configuration files or follow links to JSON metadata', () => {
    scan(json('"version":"1.2.3"'));
    expect(scan(pbx('kind = branch; branch = main;'), 'pbxproj').declarations).toEqual([]);
    const shared = path.join(root, 'Shared.xcodeproj');
    fs.mkdirSync(shared);
    fs.symlinkSync(path.join(project, 'project.xcproj'), path.join(shared, 'project.xcproj'));
    expect(scanSelectedProjects(root, { projects: [shared], complete: true }).declarationsComplete).toBe(false);
});

test.each([
    'kind = versionRange; minimumVersion = 1.0.0;',
    'kind = exactVersion; version = 1.2.3; extra = value;',
    'version = 1.2.3; branch = main;',
    'kind = branch; branch = "";',
    'kind = exactVersion; version = invalid;',
    'kind = unknown; minimumVersion = 1.0.0;'
])('keeps direct PBX sources but flags an unusable rule %s', (rule) => {
    const result = scan(pbx(rule), 'pbxproj');
    expect(result.declarationsComplete).toBe(false);
    expect(result.direct).toEqual(new Set([url]));
});

test.each([
    '"branch":"dev","version":"2.0.0"',
    '"version-range":"1.0.0...2.0.0"',
    '"version-range":"1.0.0..<2.0.0..<3.0.0"',
    '"version-range":"..<2.0.0"',
    '"version-range":"1.0.0..<"',
    String.raw`"version-range":"1.0.0..\u003c2.0.0"`,
    '"version":42',
    '"up-to-next-major-version":null',
    '"unknown":"1.0.0"'
])('preserves direct sources but refuses ambiguous or unsupported JSON versions %s', (rule) => {
    const result = scan(json(rule));
    expect(result.declarationsComplete).toBe(false);
    expect(result.direct).toEqual(new Set([url]));
});

test.each([
    '{packages:[]}',
    '{"packages":[], "packages":[]}',
    String.raw`{"packages":[], "pack\u0061ges":[]}`,
    '{"packages":null}',
    '{"packages":[null]}',
    '{"packages":[{"kind":"local","path":"../Lib"}]}',
    '{"packages":[{"kind":"remote","repository":"file:///local"}]}',
    '{"targets":"invalid"}',
    '{"targets":[false]}',
    '{"targets":[{"package-product-members":"invalid"}]}',
    '{"targets":[{"dependencies":true}]}',
    '{"targets":[{"package-product-members":[{"package":"unknown"}]}]}',
    '{"packages":[{"kind":"remote","repository":"https://example.org/A"},{"kind":"remote","repository":"https://example.net/a.git"}]}'
])('rejects ambiguous project metadata %s', (content) => {
    expect(scan(content).complete).toBe(false);
});

test('treats a repeated PBX reference as ambiguous', () => {
    expect(scan(pbx('kind = branch; branch = main;', 'USED, USED'), 'pbxproj').declarationsComplete).toBe(false);
});

test('does not follow repeated target IDs or ambiguous source aliases', () => {
    const content = pbx('kind = branch; branch = main;');
    expect(scan(content.replace('name =', 'targets = (APP, APP); name ='), 'pbxproj').complete).toBe(false);
    const aliases = content.replace('(USED,)', '(USED, UNUSED)').replace('https://example.test/unused', pin.url);
    expect(scan(aliases, 'pbxproj').complete).toBe(false);
});

test('accepts empty JSON metadata with no remote packages or targets', () => {
    expect(scan('{"packages": [], "configurations": [], "revision": 42}').declarationsComplete).toBe(true);
});
