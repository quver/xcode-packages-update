import fs from 'fs';
import os from 'os';
import path from 'path';
import { applyRequirementChanges, createScratchDirectory, type FileChange } from './lockfile-recovery.js';
import { comparePackages, MAX_LOCKFILE_BYTES, parsePackages } from './packages.js';
import { decodeLocation, projectFormat, type selectXcodeContainer, xcodeArguments } from './project-paths.js';
import { isInside, readRegularBytes, readRegularText, replaceFile, safePath, statIfPresent } from './safe-files.js';
import { removeOwnedDirectory } from './temp-dir.js';
import { requirementPlan } from './requirement-update.js';
import type { Strategy } from './requirement-preview.js';
import { assertUpdatePolicy, type UpdatePolicy } from './update-policy.js';

export type Selection = ReturnType<typeof selectXcodeContainer>;
export type Resolve = (args: string[], scratchDirectory: string, cwd: string, strict?: boolean) => Promise<void>;

const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const UNSUPPORTED_PROJECT_REFERENCE =
    /XCLocalSwiftPackageReference|baseConfigurationReference|wrapper\.pb-project|\.xcconfig\b|"kind"\s*:\s*"local"|file:\/\//i;

function rejectGitPath(root: string, file: string): void {
    if (path.relative(root, file).toLowerCase().split(path.sep).includes('.git'))
        throw new Error('Cannot validate files in .git.');
}

function readLockfile(root: string, file: string): Buffer {
    return readRegularBytes(safePath(root, file, 'file'), MAX_LOCKFILE_BYTES);
}

function validateScheme(text: string, directory: string, projects: readonly string[]): void {
    for (const [, , value] of text.matchAll(/\bReferencedContainer\s*=\s*(["'])([\s\S]*?)\1/g)) {
        const location = decodeLocation(value);
        const relative = location.slice('container:'.length);
        if (
            !location.startsWith('container:') ||
            path.isAbsolute(relative) ||
            !projects.includes(path.resolve(path.dirname(directory), relative))
        ) {
            throw new Error('The shared scheme must use relative references to projects in the workspace.');
        }
    }
}

// Stage only the selected Xcode metadata. Never walk the checkout or copy user data, sources or credentials.
function copySelection(root: string, copy: string, selection: Selection, lock: Buffer) {
    const { container, scheme } = selection;
    const { projects, complete, unsupportedReferences } = selection.getProjects();
    if (!complete || unsupportedReferences || !projects.length) {
        throw new Error('Validation requires a workspace with relative references to projects inside the checkout.');
    }
    for (const project of projects) rejectGitPath(root, project);
    const destination = (file: string): string => path.join(copy, path.relative(root, file));

    function write(file: string, content: string | Buffer): void {
        const target = destination(file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, { flag: 'wx' });
    }

    const metadata = new Map<string, string>();
    const definitions = new Map<string, string>();
    let remaining = MAX_METADATA_BYTES;
    function copyMetadata(directory: string, name: string, optional = false): void {
        const file = safePath(root, path.join(directory, name), 'file', optional);
        if (optional && !statIfPresent(file)) return;
        const text = readRegularText(file, remaining, true);
        remaining -= Buffer.byteLength(text);
        if (name.endsWith('.xcscheme')) validateScheme(text, directory, projects);
        if (UNSUPPORTED_PROJECT_REFERENCE.test(text)) {
            throw new Error('Validation does not support local packages, nested projects or .xcconfig references.');
        }
        metadata.set(file, text);
        if (name.startsWith('project.')) definitions.set(file, text);
        write(file, text);
    }

    if (scheme !== undefined) {
        copyMetadata(container, 'contents.xcworkspacedata');
        for (const directory of [container, ...projects]) {
            copyMetadata(directory, path.join('xcshareddata', 'xcschemes', `${scheme}.xcscheme`), true);
        }
    }
    for (const project of projects) copyMetadata(project, 'project.' + projectFormat(project));
    write(selection.lockfile, lock);
    return {
        args: xcodeArguments(destination(container), scheme),
        lockfile: destination(selection.lockfile),
        metadata,
        projects: definitions,
        destination
    };
}

function parseLockfile(content: Buffer) {
    return parsePackages(new TextDecoder('utf-8', { fatal: true }).decode(content));
}

export function isolateSelection(root: string, selection: Selection) {
    if (os.platform() !== 'darwin') throw new Error('Isolated resolution requires macOS and Xcode.');
    const extension = selection.scheme === undefined ? '.xcodeproj' : '.xcworkspace';
    if (path.extname(selection.container) !== extension)
        throw new Error(`Validation requires a ${extension} directory.`);
    const temp = fs.realpathSync(process.env.RUNNER_TEMP || os.tmpdir());
    if (temp === root || isInside(root, temp))
        throw new Error('Validation requires a temporary directory outside the checkout.');

    rejectGitPath(root, selection.lockfile);
    const original = readLockfile(root, selection.lockfile);
    const scratch = createScratchDirectory(temp, 'xcode-packages-validate');
    try {
        const copy = path.join(scratch.directory, 'checkout');
        const files = copySelection(root, copy, selection, original);
        const before = parseLockfile(original);
        for (const pin of before.values()) {
            if (pin.kind === 'localSourceControl' || /^(file:|\/|\.)/i.test(pin.url)) {
                throw new Error('Validation does not support local packages.');
            }
        }
        return { ...files, scratch, copy, before, original };
    } catch (error) {
        removeOwnedDirectory(scratch);
        throw error;
    }
}

export type IsolatedSelection = ReturnType<typeof isolateSelection>;

export function assertUnchanged(
    root: string,
    metadata: ReadonlyMap<string, string>,
    destination?: (file: string) => string
): void {
    for (const [file, text] of metadata) {
        if (
            readRegularText(
                safePath(root, destination ? destination(file) : file, 'file'),
                MAX_METADATA_BYTES,
                true
            ) !== text
        )
            throw new Error('Xcode metadata changed during resolution.');
    }
}

function assertOriginal(root: string, file: string, original: Buffer): void {
    if (!original.equals(readLockfile(root, file)))
        throw new Error('The original Package.resolved changed during validation.');
}

async function validateResolution(stage: IsolatedSelection, resolve: Resolve, lock: Buffer): Promise<void> {
    await resolve(stage.args, path.join(stage.scratch.directory, 'clones'), stage.copy);
    if (!lock.equals(readLockfile(stage.scratch.directory, stage.lockfile))) {
        throw new Error('Xcode changed the isolated Package.resolved during validation.');
    }
}

export async function validateLockfile(root: string, selection: Selection, resolve: Resolve) {
    const stage = isolateSelection(root, selection);
    try {
        await validateResolution(stage, resolve, stage.original);
        return stage.before;
    } finally {
        try {
            assertOriginal(root, selection.lockfile, stage.original);
        } finally {
            removeOwnedDirectory(stage.scratch);
        }
    }
}

function stageProjects(stage: IsolatedSelection, projects: ReadonlyMap<string, string>): void {
    for (const [file, text] of projects) {
        replaceFile(stage.scratch.directory, stage.destination(file), text, Buffer.from(stage.projects.get(file)!));
    }
}

export async function prepareIsolatedUpdate(
    root: string,
    selection: Selection,
    resolve: Resolve,
    policy?: UpdatePolicy,
    strategy?: Strategy
) {
    const stage = isolateSelection(root, selection);
    const { scratch, copy, args, before, original, lockfile, metadata } = stage;
    try {
        const plan = strategy && requirementPlan(strategy, stage.projects, before, policy?.ignored);
        // Patch, minor and major may need to cross an exact version or a flexible release line.
        if (plan && strategy !== 'minimum') stageProjects(stage, await plan.propose(policy));

        // Resolve from scratch without moving the real lockfile. Only an accepted result can leave the copy.
        fs.unlinkSync(lockfile);
        await resolve(args, scratch.directory, copy, false);
        const proposed = readLockfile(scratch.directory, lockfile);
        let after = parseLockfile(proposed);
        let diff = comparePackages(before, after);
        const lock = diff.changeCount ? proposed : original;
        // Equivalent GitHub URLs can differ by a .git suffix. Check and report the exact URLs kept on disk.
        if (!diff.changeCount && !proposed.equals(original)) {
            after = before;
            diff = comparePackages(before, before);
            replaceFile(scratch.directory, lockfile, original);
        }
        assertUpdatePolicy(policy, diff);
        const requirements: [string, string, string][] = [];
        const projects = plan?.edits(after, (...change) => requirements.push(change)) ?? new Map<string, string>();
        if (strategy === 'minimum') stageProjects(stage, projects);

        await validateResolution(stage, resolve, lock);
        // A second definition appearing during resolution makes the project ambiguous.
        for (const file of stage.projects.keys()) {
            projectFormat(path.dirname(safePath(scratch.directory, stage.destination(file), 'file')));
        }
        assertUnchanged(
            scratch.directory,
            projects.size ? new Map([...metadata, ...projects]) : metadata,
            stage.destination
        );
        function finishResolution(): void {
            removeOwnedDirectory(scratch);
            for (const file of stage.projects.keys()) projectFormat(path.dirname(safePath(root, file, 'file')));
            if (projects.size) {
                const changes = new Map<string, FileChange>();
                for (const [file, text] of metadata) {
                    const bytes = Buffer.from(text);
                    changes.set(file, {
                        original: bytes,
                        replacement: projects.has(file) ? Buffer.from(projects.get(file)!) : bytes
                    });
                }
                changes.set(selection.lockfile, { original, replacement: lock });
                applyRequirementChanges(root, scratch.root, changes);
            } else {
                assertUnchanged(root, metadata);
                assertOriginal(root, selection.lockfile, original);
                if (diff.changeCount) replaceFile(root, selection.lockfile, lock, original);
            }
        }
        return { before, after, diff, scratch, metadata, original, lock, projects, requirements, finishResolution };
    } catch (error) {
        removeOwnedDirectory(scratch);
        throw error;
    }
}
