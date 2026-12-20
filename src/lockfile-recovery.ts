import * as core from '@actions/core';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getPackagesWithInfo, type PackageInfo } from './packages.js';
import { safePath, statIfPresent } from './safe-files.js';
import { createOwnedDirectory, existingOwnedDirectory, removeOwnedDirectory, type OwnedDirectory } from './temp-dir.js';

const SCRATCH = 'scratch_directory';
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

export function recoverLockfile(): void {
    try {
        const scratch = savedDirectory(SCRATCH);
        if (scratch) removeOwnedDirectory(scratch);
    } finally {
        const snapshot = savedDirectory(SNAPSHOT);
        if (snapshot) restoreSnapshot(snapshot);
    }
}
