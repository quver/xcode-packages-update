import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { comparePackages, getPackagesWithInfo, MAX_LOCKFILE_BYTES } from '../../src/packages.js';
import { selectXcodeContainer } from '../../src/project-paths.js';
import { classifyHtmlPackages, scanSelectedProjects } from '../../src/report-graph.js';
import { readRegularText, safePath } from '../../src/safe-files.js';

const fixtures = [
    { name: 'TestApp', container: 'TestApp.xcodeproj' },
    { name: 'TestWorkspce', container: 'TestWorkspace.xcworkspace', scheme: 'TestWorkspce' }
];
type Fixture = (typeof fixtures)[number];
const stable = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
const algorithms = 'https://github.com/apple/swift-algorithms';

function eligible(condition: unknown, reason: string): asserts condition {
    if (!condition) throw new Error(`Skipped SwiftPM preview. ${reason} Use Xcode instead.`);
}

// Keep the experiment closed to the public repositories used by the two fixtures.
export function readPins(file: string) {
    const pins = getPackagesWithInfo(file);
    for (const [id, pin] of pins) {
        eligible(
            ['swift-algorithms', 'swift-numerics', 'swift-system'].includes(id) &&
                pin.kind === 'remoteSourceControl' &&
                pin.url.replace(/\.git$/, '') === `https://github.com/apple/${id}` &&
                stable.test(pin.state?.version ?? '') &&
                !pin.state?.branch &&
                /^[a-f0-9]{40}$/.test(pin.state?.revision ?? ''),
            'Expected stable releases with full revisions from the public fixture sources.'
        );
    }
    eligible(pins.has('swift-algorithms') && pins.has('swift-numerics'), 'Missing direct or transitive fixture pin.');
    const { originHash } = JSON.parse(readRegularText(file, MAX_LOCKFILE_BYTES));
    assert.match(originHash, /^[a-f0-9]{64}$/);
    return { pins, originHash };
}

export function inspect(root: string, fixture: Fixture) {
    const selection = selectXcodeContainer(root, fixture.container, fixture.scheme);
    const projects = selection.getProjects();
    eligible(!projects.unsupportedReferences && projects.projects.length === 1, 'Expected one project.');
    const scan = scanSelectedProjects(root, projects);
    const { pins } = readPins(selection.lockfile);
    eligible(
        scan.declarations.length === 1 && classifyHtmlPackages(pins, scan).declarationsComplete,
        'Incomplete metadata, local package, conflicting requirements or ambiguous source.'
    );
    const { repository, requirement, file } = scan.declarations[0];
    eligible(repository === algorithms || repository === algorithms + '.git', 'Unknown direct fixture source.');
    eligible(requirement?.kind === 'upToNextMajorVersion', 'Only upToNextMajorVersion is supported.');
    const minimum = requirement.minimum;
    eligible(stable.test(minimum.value), 'Expected a stable minimum.');
    return { file, lockfile: selection.lockfile, minimum, repository };
}

export function manifest(project: ReturnType<typeof inspect>, conditional = false) {
    const macOS = conditional
        ? `#if os(macOS)
dependencies.append(.package(url: "https://github.com/apple/swift-system", exact: "1.4.0"))
#endif
`
        : '';
    return `// swift-tools-version: 6.0
import PackageDescription
var dependencies: [Package.Dependency] = [
    .package(url: "${project.repository}", from: "${project.minimum.value}")
]
${macOS}let package = Package(name: "Probe", dependencies: dependencies)
`;
}

function report(line: string) {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n\n');
}

export function compare(first: string, second: string, label: string) {
    const left = readPins(first);
    const right = readPins(second);
    const diff = comparePackages(left.pins, right.pins);
    const changes: string[] = [];
    for (const [id, pin] of diff.packages) {
        if (pin.status === 'unchanged') continue;
        changes.push(`${id} ${pin.status === 'updated' ? pin.reasons.join(', ') : pin.status}`);
    }
    report(
        `**${label}** — pins ${changes.length ? 'differ (' + changes.join(', ') + ')' : 'match'}. originHash ${left.originHash === right.originHash ? 'matches' : 'differs'} (${left.originHash} / ${right.originHash}).`
    );
    return diff;
}

function temporary(run: (dir: string) => void): void {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swiftpm-probe-')));
    try {
        run(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// Do not pass runner command files, action inputs or credential variables to either resolver.
function run(cwd: string, command: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
    const { PATH, HOME, USER, DEVELOPER_DIR } = process.env;
    const result = spawnSync(command, args, {
        cwd,
        encoding: 'utf8',
        timeout: 180_000,
        env: { PATH, HOME, USER, DEVELOPER_DIR, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https:file', ...extra }
    });
    if (result.error) throw result.error;
    if (result.status === 0) return true;
    const output = result.stdout + result.stderr;
    if (
        extra.INPUT_MODE === 'validate' &&
        /out-of-date resolved file|automatic resolution is disabled|not up-to-date/i.test(output)
    ) {
        return false;
    }
    throw new Error(`${command} failed (${result.status}). ${output.slice(-1500)}`);
}

function resolveSwift(contents: string, output: string) {
    temporary((dir) => {
        fs.writeFileSync(path.join(dir, 'Package.swift'), contents);
        run(dir, 'swift', ['package', '--disable-dependency-cache', 'resolve']);
        fs.copyFileSync(path.join(dir, 'Package.resolved'), output);
    });
}

function resolveUbuntu(destination: string) {
    for (const fixture of fixtures) {
        const project = inspect(path.resolve('tests/fixtures', fixture.name), fixture);
        const contents = manifest(project);
        const file = path.join(destination, fixture.name + '.resolved');
        const repeat = path.join(destination, fixture.name + '-repeat.resolved');
        fs.writeFileSync(path.join(destination, fixture.name + '.swift'), contents);
        resolveSwift(contents, file);
        resolveSwift(contents, repeat);
        const diff = compare(file, repeat, fixture.name + ' repeated Ubuntu resolution');
        assert.equal(diff.changeCount, 0);
        for (const [id, pin] of diff.current) report(`${id} ${pin.version} ${pin.state?.revision}`);
        if (!fixture.scheme) {
            const conditional = path.join(destination, 'conditional.resolved');
            resolveSwift(manifest(project, true), conditional);
            assert.equal(compare(file, conditional, 'Ubuntu conditional control').changeCount, 0);
        }
    }
}

function compareXcode(fixture: Fixture, ubuntu: string, output: string) {
    temporary((dir) => {
        const root = path.join(dir, 'fixture');
        fs.cpSync(path.resolve('tests/fixtures', fixture.name), root, { recursive: true });
        const project = inspect(root, fixture);
        const candidate = safePath(ubuntu, path.join(ubuntu, fixture.name + '.resolved'), 'file');
        const companion = fixture.scheme && selectXcodeContainer(root, 'TestWorkspce.xcodeproj').lockfile;
        const original = companion && fs.readFileSync(companion);
        const action = (mode: 'update' | 'validate') =>
            run(root, process.execPath, [path.resolve('dist/main/index.cjs')], {
                INPUT_MODE: mode,
                RUNNER_TEMP: dir,
                ...(fixture.scheme
                    ? { INPUT_WORKSPACE_FILE: fixture.container, INPUT_SCHEME: fixture.scheme }
                    : { INPUT_PROJECT_FILE: fixture.container })
            });

        action('update');
        fs.copyFileSync(project.lockfile, path.join(output, fixture.name + '.resolved'));
        const diff = compare(candidate, project.lockfile, fixture.name + ' Ubuntu vs Xcode');
        const bytes = fs.readFileSync(candidate);
        fs.writeFileSync(project.lockfile, bytes);
        const validate = () => {
            const valid = action('validate');
            assert.ok(bytes.equals(fs.readFileSync(project.lockfile)), 'Validation modified the Ubuntu lockfile');
            return valid;
        };
        const accepted = validate();
        assert.equal(validate(), accepted, 'Strict validation is not repeatable');
        report(
            `${fixture.name} strict validation twice — ${accepted ? 'accepted' : 'rejected'}. ${accepted && !diff.changeCount ? 'Candidate matches' : 'Incompatible, use Xcode'}.`
        );

        // Only mutate the disposable project, never the candidate's originHash.
        const text = fs.readFileSync(project.file, 'utf8');
        const { start, end } = project.minimum;
        const pin = diff.packages.get('swift-algorithms')?.before;
        assert.ok(pin);
        const nextMajor = Number(pin.version.split('.')[0]) + 1;
        fs.writeFileSync(project.file, text.slice(0, start) + nextMajor + '.0.0' + text.slice(end));
        assert.equal(validate(), false, 'Xcode accepted a version below the raised minimum');
        report(`${fixture.name} incompatible minimum ${nextMajor}.0.0 — rejected.`);
        if (companion && original)
            assert.ok(original.equals(fs.readFileSync(companion)), 'Nested project lockfile changed');

        if (!fixture.scheme) {
            const mac = path.join(output, 'conditional.resolved');
            resolveSwift(manifest(project, true), mac);
            const linux = safePath(ubuntu, path.join(ubuntu, 'conditional.resolved'), 'file');
            const control = compare(linux, mac, 'Conditional dependency on macOS');
            assert.equal(control.changeCount, 1, 'Expected only the macOS-specific dependency to differ');
            assert.equal(control.packages.get('swift-system')?.status, 'added');
        }
    });
}

if (import.meta.main) {
    const [, , mode, destination, input] = process.argv;
    fs.mkdirSync(destination);
    if (mode === 'resolve') {
        assert.equal(process.platform, 'linux');
        resolveUbuntu(destination);
    } else {
        assert.equal(mode, 'compare');
        assert.equal(process.platform, 'darwin');
        for (const fixture of fixtures) compareXcode(fixture, fs.realpathSync(input), destination);
    }
}
