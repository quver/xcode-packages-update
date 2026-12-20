import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { compare, inspect, manifest, readPins } from '../experiments/swiftpm/probe.js';

const project = { name: 'TestApp', container: 'TestApp.xcodeproj' };
const workspace = { name: 'TestWorkspce', container: 'TestWorkspace.xcworkspace', scheme: 'TestWorkspce' };
let root: string;
let definition: string;
let lockfile: string;

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'experiment-')));
    for (const fixture of [project, workspace]) {
        fs.cpSync(path.join(import.meta.dirname, 'fixtures', fixture.name), root, { recursive: true });
    }
    definition = path.join(root, project.container, 'project.pbxproj');
    lockfile = path.join(root, project.container, 'project.xcworkspace/xcshareddata/swiftpm/Package.resolved');
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

function replace(file: string, match: string, replacement: string) {
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain(match);
    fs.writeFileSync(file, text.replace(match, replacement));
}

test('generates only direct requirements and reads the selected workspace lockfile', () => {
    const app = inspect(root, project);
    const selected = inspect(root, workspace);
    expect(selected.lockfile).toBe(path.join(root, workspace.container, 'xcshareddata/swiftpm/Package.resolved'));
    expect(manifest(selected)).toBe(manifest(app));
    expect(manifest(app)).toContain('.package(url: "https://github.com/apple/swift-algorithms", from: "1.0.0")');
    expect(manifest(app)).not.toMatch(/swift-numerics|swift-system/);
    expect(manifest(app, true)).toMatch(/#if os\(macOS\)[^#]+swift-system[^#]+#endif/);

    replace(definition, 'swift-algorithms";', 'swift-algorithms.git";');
    replace(definition, 'minimumVersion = 1.0.0;', 'minimumVersion = 1.1.0;');
    expect(manifest(inspect(root, project))).toContain('swift-algorithms.git", from: "1.1.0"');
});

test.each(['branch', 'revision'])('rejects a valid %s requirement', (kind) => {
    replace(definition, 'kind = upToNextMajorVersion;', `kind = ${kind};`);
    replace(definition, 'minimumVersion = 1.0.0;', `${kind} = main;`);
    expect(() => inspect(root, project)).toThrow('Only upToNextMajorVersion is supported');
});

test.each([
    ['XCRemoteSwiftPackageReference;', 'XCLocalSwiftPackageReference;'],
    ['minimumVersion = 1.0.0;', 'minimumVersion = 1.0.0-rc.1;'],
    ['minimumVersion = 1.0.0;', 'minimumVersion = 1.0.0; minimumVersion = 1.1.0;'],
    ['https://github.com', 'https://example.test'],
    ['https://github.com', 'http://github.com']
])('requires Xcode instead of passing %s → %s into a manifest', (from, to) => {
    replace(definition, from, to);
    expect(() => inspect(root, project)).toThrow('Use Xcode instead');
});

test('rejects a workspace even when only one of its project references is missing', () => {
    replace(
        path.join(root, workspace.container, 'contents.xcworkspacedata'),
        '</Workspace>',
        '<FileRef location="container:Missing.xcodeproj"/></Workspace>'
    );
    expect(() => inspect(root, workspace)).toThrow('Use Xcode instead');
});

test.each([
    ['https://github.com', 'https://user@github.com'],
    ['https://github.com', 'https://github.com.example.test'],
    ['remoteSourceControl', 'localSourceControl'],
    ['1.0.0', '1.0.0-rc.1'],
    ['b14b7f4c528c942f121c8b860b9410b2bf57825e', 'b14b7f4']
])('rejects untrusted or incomplete candidate data %s → %s', (from, to) => {
    replace(lockfile, from, to);
    expect(() => readPins(lockfile)).toThrow('Use Xcode instead');
});

test('compares entire transitive revisions and reports differing origin hashes without rewriting them', () => {
    const summary = path.join(root, 'summary');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summary);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const candidate = path.join(root, 'candidate.resolved');
    fs.copyFileSync(lockfile, candidate);
    const { originHash } = readPins(candidate);
    replace(candidate, originHash, 'a'.repeat(64));
    replace(candidate, 'apple/swift-numerics"', 'apple/swift-numerics.git"');
    expect(compare(lockfile, candidate, 'trial').changeCount).toBe(0);
    expect(fs.readFileSync(summary, 'utf8')).toContain(originHash + ' / ' + 'a'.repeat(64));
    expect(readPins(candidate).originHash).toBe('a'.repeat(64));

    replace(candidate, 'cc0640aa2204253b', 'cc0640aa2204253c');
    expect(compare(lockfile, candidate, 'trial').packages.get('swift-numerics')).toMatchObject({
        status: 'updated',
        reasons: ['revision']
    });
});
