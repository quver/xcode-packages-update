import * as core from '@actions/core';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getPackagesWithInfo, MAX_LOCKFILE_BYTES, type PackageInfo } from './packages.js';
import { readRegularBytes, readRegularText, replaceFile, safePath, statIfPresent } from './safe-files.js';
import { createOwnedDirectory, existingOwnedDirectory, removeOwnedDirectory, type OwnedDirectory } from './temp-dir.js';

const SCRATCH = 'scratch_directory';
const CHANGES = 'requirement_snapshot';
const FILES = 'requirement_files';
const SNAPSHOT = 'snapshot_directory';
const WORKSPACE = 'workspace_root';
const LOCKFILE = 'package_resolved_path';

function createSavedDirectory(key: string, root: string, base: string): OwnedDirectory {
    const owned = createOwnedDirectory(root, base);
    try {
        core.saveState(key, JSON.stringify(owned));
    } catch (error) {
        // Post cannot clean a directory whose identity the runner never saved.
        removeOwnedDirectory(owned);
        throw error;
    }
    return owned;
}

function savedDirectory(key: string): OwnedDirectory | undefined {
    const value = core.getState(key);
    if (value) return JSON.parse(value) as OwnedDirectory;
}

function snapshotFile(directory: string): string {
    return path.join(directory, 'Package.resolved');
}

export function createScratchDirectory(root: string, base: string): OwnedDirectory {
    return createSavedDirectory(SCRATCH, root, base);
}

export function prepareLockfile(root: string, lockfile: string, scratchBase: string, runnerTemp?: string) {
    // Validate the baseline before moving it. Invalid pins must never count as an empty baseline.
    const original = statIfPresent(lockfile);
    const before = original ? getPackagesWithInfo(lockfile) : new Map<string, PackageInfo>();
    const scratch = createScratchDirectory(root, scratchBase || '.spm-tmp');

    const snapshot = original
        ? createSavedDirectory(SNAPSHOT, runnerTemp || os.tmpdir(), 'xcode-packages-snapshot')
        : undefined;
    if (snapshot) {
        // Post must know how to recover the original before we move it out of Xcode's way.
        core.saveState(WORKSPACE, root);
        core.saveState(LOCKFILE, lockfile);
        fs.renameSync(safePath(root, lockfile, 'file'), snapshotFile(snapshot.directory));
    }

    function finishResolution(): void {
        removeOwnedDirectory(scratch);
        if (snapshot) removeOwnedDirectory(snapshot);
    }

    return { before, scratch, finishResolution };
}

function restoreLockfile(backup: string): void {
    const root = core.getState(WORKSPACE);
    const destination = safePath(root, core.getState(LOCKFILE), 'file', true);
    if (!statIfPresent(destination)) {
        safePath(root, path.dirname(destination), 'directory');
        try {
            // Atomically create the lockfile while preserving a replacement written by the resolver.
            fs.linkSync(backup, destination);
            return;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }
    getPackagesWithInfo(safePath(root, destination, 'file'));
}

function restoreSnapshot(snapshot: OwnedDirectory): void {
    const directory = existingOwnedDirectory(snapshot);
    if (!directory) return;
    const backup = safePath(directory, snapshotFile(directory), 'file', true);
    if (statIfPresent(backup)) restoreLockfile(backup);
    removeOwnedDirectory(snapshot);
}

export interface FileChange {
    original: Buffer;
    replacement: Buffer;
}

// Record the new inode before rename. Matching bytes alone do not prove this action installed a file.
function fileIdentity(file: string): string {
    const { dev, ino } = fs.lstatSync(file);
    return dev + ':' + ino;
}

function restoreChanges(snapshot: OwnedDirectory, root: string, files: string[]): void {
    const directory = existingOwnedDirectory(snapshot);
    if (!directory) return;
    let conflict = false;
    for (const [index, file] of files.entries()) {
        try {
            const current = readRegularBytes(safePath(root, file, 'file'), MAX_LOCKFILE_BYTES);
            const original = readRegularBytes(path.join(directory, index + '.before'), MAX_LOCKFILE_BYTES);
            if (current.equals(original)) continue;
            const proposed = readRegularBytes(path.join(directory, index + '.after'), MAX_LOCKFILE_BYTES);
            if (
                current.equals(proposed) &&
                fileIdentity(file) === readRegularText(path.join(directory, index + '.owner'), 64)
            ) {
                replaceFile(root, file, original, proposed);
            } else conflict = true;
        } catch {
            // Recover other files even when this file was deleted, replaced by a link, or cannot be restored.
            conflict = true;
        }
    }
    if (conflict) throw new Error(`Concurrent edits or recovery failure. Original files retained in ${directory}.`);
    removeOwnedDirectory(snapshot);
}

/** Save a complete journal before replacing any checkout file. The post step can replay an interrupted rollback. */
export function applyRequirementChanges(root: string, temp: string, changes: ReadonlyMap<string, FileChange>): void {
    const snapshot = createSavedDirectory(CHANGES, temp, 'xcode-packages-changes');
    const files = [...changes.keys()];
    try {
        for (const [index, file] of files.entries()) {
            const { original, replacement } = changes.get(file)!;
            fs.writeFileSync(path.join(snapshot.directory, index + '.before'), original, { flag: 'wx' });
            if (!original.equals(replacement))
                fs.writeFileSync(path.join(snapshot.directory, index + '.after'), replacement, { flag: 'wx' });
        }
        const manifest = JSON.stringify(files);
        fs.writeFileSync(path.join(snapshot.directory, 'files.json'), manifest, { flag: 'wx' });
        core.saveState(WORKSPACE, root);
        core.saveState(FILES, manifest);
    } catch (error) {
        removeOwnedDirectory(snapshot);
        throw error;
    }
    try {
        for (const [index, file] of files.entries()) {
            const { original, replacement } = changes.get(file)!;
            if (original.equals(replacement)) continue;
            replaceFile(root, file, replacement, original, (temporary) => {
                fs.writeFileSync(path.join(snapshot.directory, index + '.owner'), fileIdentity(temporary), {
                    flag: 'wx'
                });
            });
        }
        for (const [file, { replacement }] of changes) {
            if (!readRegularBytes(safePath(root, file, 'file'), MAX_LOCKFILE_BYTES).equals(replacement))
                throw new Error('A file changed while applying the update.');
        }
    } catch (error) {
        restoreChanges(snapshot, root, files);
        throw error;
    }
    removeOwnedDirectory(snapshot);
}

export function recoverLockfile(): void {
    try {
        const scratch = savedDirectory(SCRATCH);
        if (scratch) removeOwnedDirectory(scratch);
    } finally {
        const changes = savedDirectory(CHANGES);
        if (changes) restoreChanges(changes, core.getState(WORKSPACE), JSON.parse(core.getState(FILES) || '[]'));
        const snapshot = savedDirectory(SNAPSHOT);
        if (snapshot) restoreSnapshot(snapshot);
    }
}
