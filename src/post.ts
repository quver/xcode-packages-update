import * as core from '@actions/core';
import fs from 'fs';
import path from 'path';
import { getPackagesWithInfo } from './packages.js';
import { safePath, statIfPresent } from './safe-files.js';
import { existingOwnedDirectory, removeOwnedDirectory, type OwnedDirectory } from './temp-dir.js';

export async function run(): Promise<void> {
    const scratch = core.getState('scratch_directory');
    const snapshot = core.getState('snapshot_directory');

    try {
        if (scratch) removeOwnedDirectory(JSON.parse(scratch) as OwnedDirectory);
    } finally {
        if (snapshot) {
            const owned = JSON.parse(snapshot) as OwnedDirectory;
            const directory = existingOwnedDirectory(owned);
            if (directory) {
                const backup = safePath(directory, path.join(directory, 'Package.resolved'), 'file', true);
                if (statIfPresent(backup)) {
                    const root = core.getState('workspace_root');
                    const destination = safePath(root, core.getState('package_resolved_path'), 'file', true);
                    if (statIfPresent(destination)) {
                        getPackagesWithInfo(destination);
                    } else {
                        safePath(root, path.dirname(destination), 'directory');
                        try {
                            // Atomic create. Preserve a replacement written by the resolver after the existence check.
                            fs.linkSync(backup, destination);
                        } catch (error) {
                            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                            getPackagesWithInfo(safePath(root, destination, 'file'));
                        }
                    }
                }
                removeOwnedDirectory(owned);
            }
        }
    }
}
