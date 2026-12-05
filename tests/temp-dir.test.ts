import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createOwnedDirectory, removeOwnedDirectory } from '../src/temp-dir.js';
import { readRegularText, statIfPresent, writeReport } from '../src/safe-files.js';

let root: string;

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-files-test-')));
});

afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

test('creates an owned nested directory and leaves other directories alone', () => {
    const first = createOwnedDirectory(root, 'build/checkouts');
    const second = createOwnedDirectory(root, 'build/checkouts');
    expect(first.directory).not.toBe(second.directory);
    expect(path.dirname(first.directory)).toBe(path.join(root, 'build'));
    removeOwnedDirectory(first);
    expect(fs.existsSync(first.directory)).toBe(false);
    expect(fs.existsSync(second.directory)).toBe(true);
});

test('refuses symbolic links in any scratch component', () => {
    fs.mkdirSync(path.join(root, 'build'));
    fs.symlinkSync(path.join(root, 'build'), path.join(root, 'alias'));
    expect(() => createOwnedDirectory(root, 'alias/checkouts')).toThrow('symbolic links');
    expect(() => createOwnedDirectory(root, 'alias')).toThrow('symbolic links');
    expect(() => createOwnedDirectory(root, '../elsewhere')).toThrow('permitted directory');
    expect(fs.readdirSync(path.join(root, 'build'))).toEqual([]);
});

test('only removes a directory whose identity matches the one created', () => {
    const scratch = createOwnedDirectory(root, 'scratch');
    fs.renameSync(scratch.directory, path.join(root, 'original'));
    fs.mkdirSync(scratch.directory);
    expect(() => removeOwnedDirectory(scratch)).toThrow('no longer belongs');
    expect(fs.existsSync(scratch.directory)).toBe(true);
});

test('reads ordinary text within a byte limit', () => {
    const file = path.join(root, 'text');
    fs.writeFileSync(file, 'abc');
    expect(readRegularText(file, 3)).toBe('abc');
    expect(() => readRegularText(file, 2)).toThrow('size limit');
    fs.symlinkSync(file, path.join(root, 'linked'));
    expect(() => readRegularText(path.join(root, 'linked'), 3)).toThrow();
});

test('atomically replaces a regular report without modifying other hard links', () => {
    const previous = path.join(root, 'previous');
    const report = path.join(root, 'report');
    fs.writeFileSync(previous, 'previous');
    fs.linkSync(previous, report);
    writeReport(root, report, 'generated');
    expect(fs.readFileSync(report, 'utf8')).toBe('generated');
    expect(fs.readFileSync(previous, 'utf8')).toBe('previous');
});

test('distinguishes a missing path from an invalid parent component', () => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, '');
    expect(statIfPresent(path.join(root, 'missing'))).toBeUndefined();
    expect(() => statIfPresent(path.join(file, 'child'))).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
});

test('rejects a file that grows during the read and closes its descriptor', () => {
    const file = path.join(root, 'text');
    fs.writeFileSync(file, 'abc');
    const close = vi.spyOn(fs, 'closeSync');
    const fstat = fs.fstatSync;
    const stat = vi.spyOn(fs, 'fstatSync').mockImplementationOnce((fd) => {
        const before = fstat(fd);
        fs.appendFileSync(file, 'd');
        return before;
    });

    expect(() => readRegularText(file, 3)).toThrow('File grew during the read.');
    expect(close).toHaveBeenCalledWith(stat.mock.calls[0][0]);
});

test('keeps the previous report and removes staging when publishing fails', () => {
    const report = path.join(root, 'report');
    fs.writeFileSync(report, 'previous');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw new Error('Unable to publish');
    });

    expect(() => writeReport(root, report, 'generated')).toThrow('Unable to publish');
    expect(fs.readFileSync(report, 'utf8')).toBe('previous');
    expect(fs.readdirSync(root)).toEqual(['report']);
});
