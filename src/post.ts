import * as core from '@actions/core';
import fs from 'fs';
import path from 'path';
import { getPackagesWithInfo } from './packages.js';
import { safePath, statIfPresent } from './safe-files.js';
import { existingOwnedDirectory, removeOwnedDirectory, type OwnedDirectory } from './temp-dir.js';

function restoreLockfile(backup: string): void {
    const root = core.getState('workspace_root');
    const destination = safePath(root, core.getState('package_resolved_path'), 'file', true);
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
    const backup = safePath(directory, path.join(directory, 'Package.resolved'), 'file', true);
    if (statIfPresent(backup)) restoreLockfile(backup);
    removeOwnedDirectory(snapshot);
}

export async function run(): Promise<void> {
    const scratch = core.getState('scratch_directory');
    const snapshot = core.getState('snapshot_directory');

    try {
        if (scratch) removeOwnedDirectory(JSON.parse(scratch) as OwnedDirectory);
    } finally {
        if (snapshot) restoreSnapshot(JSON.parse(snapshot) as OwnedDirectory);
    }
}
