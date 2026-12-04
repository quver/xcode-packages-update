import fs from 'fs';
import path from 'path';
import { safePath, statIfPresent } from './safe-files.js';

export interface OwnedDirectory {
    root: string;
    directory: string;
    device: number;
    inode: number;
}

/** Create a fresh sibling of the configured path. Existing contents are never removed. */
export function createOwnedDirectory(root: string, base: string): OwnedDirectory {
    const target = safePath(root, path.resolve(root, base), 'directory', true);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    safePath(root, path.resolve(root, base), 'directory', true);
    const directory = fs.mkdtempSync(`${target}-`);
    const stat = fs.lstatSync(directory);
    return { root: fs.realpathSync(root), directory, device: stat.dev, inode: stat.ino };
}

export function existingOwnedDirectory(owned: OwnedDirectory): string | undefined {
    const directory = safePath(owned.root, owned.directory, 'directory', true);
    const stat = statIfPresent(directory);
    if (!stat) return;
    if (stat.dev !== owned.device || stat.ino !== owned.inode) {
        throw new Error('Temporary directory no longer belongs to this invocation.');
    }
    return directory;
}

export function removeOwnedDirectory(owned: OwnedDirectory): void {
    const directory = existingOwnedDirectory(owned);
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
}
