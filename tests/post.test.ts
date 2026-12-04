import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { run } from '../src/post.js';
import { createOwnedDirectory, type OwnedDirectory } from '../src/temp-dir.js';

const state = vi.hoisted(() => new Map<string, string>());
vi.mock('@actions/core', () => ({ getState: (name: string) => state.get(name) ?? '' }));

let root: string;
let lockfile: string;
let scratch: OwnedDirectory;
let backup: OwnedDirectory;

beforeEach(() => {
    state.clear();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-post-test-')));
    lockfile = path.join(root, 'project', 'Package.resolved');
    fs.mkdirSync(path.dirname(lockfile));
    scratch = createOwnedDirectory(root, 'packages');
    backup = createOwnedDirectory(root, 'backup');
    fs.writeFileSync(path.join(backup.directory, 'Package.resolved'), 'original');
    state.set('scratch_directory', JSON.stringify(scratch));
    state.set('snapshot_directory', JSON.stringify(backup));
    state.set('workspace_root', root);
    state.set('package_resolved_path', lockfile);
});

afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

test('restores a missing lockfile and can run more than once', async () => {
    await run();
    await run();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe('original');
    expect(fs.existsSync(scratch.directory)).toBe(false);
    expect(fs.existsSync(backup.directory)).toBe(false);
});

test('preserves a replacement lockfile', async () => {
    const regenerated = '{"version":3,"pins":[]}';
    fs.writeFileSync(lockfile, regenerated);
    await run();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(regenerated);
    expect(fs.existsSync(backup.directory)).toBe(false);
});

test('keeps the original snapshot when a replacement is invalid', async () => {
    fs.writeFileSync(lockfile, 'incomplete');
    await expect(run()).rejects.toThrow('Package.resolved has an unsupported or invalid format.');
    expect(fs.readFileSync(path.join(backup.directory, 'Package.resolved'), 'utf8')).toBe('original');
});

test('refuses to restore through a redirected destination and keeps the backup', async () => {
    fs.rmdirSync(path.dirname(lockfile));
    fs.symlinkSync(root, path.dirname(lockfile));
    await expect(run()).rejects.toThrow('symbolic links');
    expect(fs.existsSync(path.join(root, 'Package.resolved'))).toBe(false);
    expect(fs.readFileSync(path.join(backup.directory, 'Package.resolved'), 'utf8')).toBe('original');
});

test('recovers the snapshot even if safe scratch cleanup fails', async () => {
    fs.rmdirSync(scratch.directory);
    fs.symlinkSync(path.dirname(lockfile), scratch.directory);
    await expect(run()).rejects.toThrow('symbolic links');
    expect(fs.readFileSync(lockfile, 'utf8')).toBe('original');
});
