import fs from 'fs';
import os from 'os';
import path from 'path';
import { createScratchDirectory } from './lockfile-recovery.js';
import { getPackagesWithInfo, MAX_LOCKFILE_BYTES } from './packages.js';
import { decodeLocation, projectFormat, type selectXcodeContainer, xcodeArguments } from './project-paths.js';
import { isInside, readRegularBytes, readRegularText, safePath, statIfPresent } from './safe-files.js';
import { removeOwnedDirectory } from './temp-dir.js';

type Selection = ReturnType<typeof selectXcodeContainer>;
type Resolve = (args: string[], scratchDirectory: string, cwd: string) => Promise<void>;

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

    let remaining = MAX_METADATA_BYTES;
    function metadata(directory: string, name: string, optional = false): void {
        const file = safePath(root, path.join(directory, name), 'file', optional);
        if (optional && !statIfPresent(file)) return;
        const text = readRegularText(file, remaining, true);
        remaining -= Buffer.byteLength(text);
        if (name.endsWith('.xcscheme')) validateScheme(text, directory, projects);
        if (UNSUPPORTED_PROJECT_REFERENCE.test(text)) {
            throw new Error('Validation does not support local packages, nested projects or .xcconfig references.');
        }
        write(file, text);
    }

    if (scheme !== undefined) {
        metadata(container, 'contents.xcworkspacedata');
        for (const directory of [container, ...projects]) {
            metadata(directory, path.join('xcshareddata', 'xcschemes', `${scheme}.xcscheme`), true);
        }
    }
    for (const project of projects) metadata(project, 'project.' + projectFormat(project));
    write(selection.lockfile, lock);
    return { args: xcodeArguments(destination(container), scheme), lockfile: destination(selection.lockfile) };
}

export async function validateLockfile(root: string, selection: Selection, resolve: Resolve) {
    if (os.platform() !== 'darwin') throw new Error('mode validate requires macOS and Xcode.');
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
        const { args, lockfile } = copySelection(root, copy, selection, original);
        const packages = getPackagesWithInfo(lockfile);
        for (const pin of packages.values()) {
            if (pin.kind === 'localSourceControl' || /^(file:|\/|\.)/i.test(pin.url)) {
                throw new Error('Validation does not support local packages.');
            }
        }
        try {
            await resolve(args, path.join(scratch.directory, 'clones'), copy);
        } finally {
            if (!original.equals(readLockfile(root, selection.lockfile))) {
                throw new Error('The original Package.resolved changed during validation.');
            }
        }
        if (!original.equals(readLockfile(scratch.directory, lockfile))) {
            throw new Error('Xcode changed the isolated Package.resolved during validation.');
        }
        return packages;
    } finally {
        removeOwnedDirectory(scratch);
    }
}
