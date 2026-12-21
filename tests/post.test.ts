import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { run as main } from '../src/main.js';
import { run as post } from '../src/post.js';

const { state, setFailed, exec } = vi.hoisted(() => ({
    state: new Map<string, string>(),
    setFailed: vi.fn(),
    exec: vi.fn()
}));
vi.mock('@actions/core', () => ({
    getInput: (name: string) => (name === 'project_file' ? projectName : ''),
    saveState: (name: string, value: string) => state.set(name, value),
    getState: (name: string) => state.get(name) ?? '',
    setFailed
}));
vi.mock('@actions/exec', () => ({ exec }));

const projectName = 'App.xcodeproj';
const original = '{"version":3,"pins":[]}';
const regenerated = '{"version":2,"pins":[]}';

let root: string;
let checkout: string;
let runner: string;
let lockfile: string;

beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    state.clear();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-post-test-')));
    checkout = path.join(root, 'checkout');
    runner = path.join(root, 'runner');
    fs.mkdirSync(runner);
    vi.spyOn(process, 'cwd').mockReturnValue(checkout);
    vi.stubEnv('RUNNER_TEMP', runner);
    const project = path.join(checkout, projectName);
    lockfile = path.join(project, 'project.xcworkspace', 'xcshareddata', 'swiftpm', 'Package.resolved');
    fs.mkdirSync(path.dirname(lockfile), { recursive: true });
    fs.writeFileSync(lockfile, original);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { force: true, recursive: true });
});

function snapshotFile(): string {
    const [directory] = fs.readdirSync(runner);
    return path.join(runner, directory, 'Package.resolved');
}

async function failResolution() {
    exec.mockRejectedValueOnce(new Error('Xcode failed'));
    await expect(main()).rejects.toThrow('Xcode failed');
}

function expectCleanDirectories() {
    expect(fs.readdirSync(checkout)).toEqual([projectName]);
    expect(fs.readdirSync(runner)).toEqual([]);
}

test('restores a missing lockfile and can run more than once with the same runner state', async () => {
    await failResolution();
    expect(fs.existsSync(lockfile)).toBe(false);
    await post();
    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
    expectCleanDirectories();
});

test('preserves a replacement lockfile', async () => {
    await failResolution();
    fs.writeFileSync(lockfile, regenerated);
    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(regenerated);
    expectCleanDirectories();
});

test('preserves a lockfile that arrives while post is restoring the snapshot', async () => {
    await failResolution();
    const link = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementationOnce((source, destination) => {
        fs.writeFileSync(destination, regenerated);
        link(source, destination);
    });

    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(regenerated);
    expectCleanDirectories();
});

test('reports restore errors through the post entry point and preserves the snapshot', async () => {
    await failResolution();
    const error = Object.assign(new Error('Cannot create a hard link'), { code: 'EACCES' });
    vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
        throw error;
    });

    await import('../src/post.entry.js');
    expect(setFailed).toHaveBeenCalledWith(error);
    expect(fs.readFileSync(snapshotFile(), 'utf8')).toBe(original);
});

test.each(['scratch_directory', 'snapshot_directory'])('cleans up when saving %s fails', async (key) => {
    const error = new Error('Cannot save state');
    const save = state.set.bind(state);
    vi.spyOn(state, 'set').mockImplementation((name, value) => {
        if (name === key) throw error;
        return save(name, value);
    });

    await expect(main()).rejects.toBe(error);
    expect(exec).not.toHaveBeenCalled();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
    expect(fs.readdirSync(runner)).toEqual([]);
    await post();
    expectCleanDirectories();
});

test('saves recovery state before moving the original and cleans up if the move fails', async () => {
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        expect(new Set(state.keys())).toEqual(
            new Set(['scratch_directory', 'snapshot_directory', 'workspace_root', 'package_resolved_path'])
        );
        throw new Error('Cannot move lockfile');
    });
    await expect(main()).rejects.toThrow('Cannot move lockfile');
    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
    expectCleanDirectories();
});

test('cleans the scratch directory when no baseline lockfile was present', async () => {
    fs.unlinkSync(lockfile);
    await failResolution();
    await post();
    expectCleanDirectories();
    expect(fs.existsSync(lockfile)).toBe(false);
});

test('leaves invalid historical metadata untouched without saving recovery state', async () => {
    fs.writeFileSync(lockfile, 'invalid');
    await expect(main()).rejects.toThrow('invalid format');
    expect(state.size).toBe(0);
    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe('invalid');
});

test('keeps the original snapshot when a replacement is invalid and permits a retry', async () => {
    exec.mockImplementationOnce(async () => fs.writeFileSync(lockfile, 'incomplete'));
    await expect(main()).rejects.toThrow('invalid format');
    await expect(post()).rejects.toThrow('Package.resolved has an unsupported or invalid format.');
    expect(fs.readFileSync(snapshotFile(), 'utf8')).toBe(original);
    expect(fs.readFileSync(lockfile, 'utf8')).toBe('incomplete');
    fs.unlinkSync(lockfile);
    await post();
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
    expectCleanDirectories();
});

test('refuses to restore through a redirected destination and keeps the backup', async () => {
    await failResolution();
    fs.rmdirSync(path.dirname(lockfile));
    fs.symlinkSync(root, path.dirname(lockfile));
    await expect(post()).rejects.toThrow('symbolic links');
    expect(fs.existsSync(path.join(root, 'Package.resolved'))).toBe(false);
    expect(fs.readFileSync(snapshotFile(), 'utf8')).toBe(original);
});

test('refuses a replacement snapshot directory even at the saved path', async () => {
    await failResolution();
    const backup = snapshotFile();
    fs.renameSync(path.dirname(backup), path.join(root, 'moved'));
    fs.mkdirSync(path.dirname(backup));
    fs.writeFileSync(backup, regenerated);
    await expect(post()).rejects.toThrow('no longer belongs');
    expect(fs.existsSync(lockfile)).toBe(false);
    expect(fs.readFileSync(backup, 'utf8')).toBe(regenerated);
});

test('recovers the snapshot even if safe scratch cleanup fails', async () => {
    await failResolution();
    const [directory] = fs.readdirSync(checkout).filter((name) => name !== projectName);
    const scratch = path.join(checkout, directory);
    fs.rmdirSync(scratch);
    fs.symlinkSync(path.dirname(lockfile), scratch);
    await expect(post()).rejects.toThrow('symbolic links');
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(original);
    expect(fs.readdirSync(runner)).toEqual([]);
});
