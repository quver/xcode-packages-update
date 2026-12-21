import fs from 'fs';
import path from 'path';

export function isInside(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function hasControlCharacters(value: string): boolean {
    return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

export function statIfPresent(file: string): fs.Stats | undefined {
    try {
        return fs.lstatSync(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

/** Resolve a path beneath a trusted root without following checkout-controlled links. */
export function safePath(root: string, target: string, leaf: 'file' | 'directory', allowMissing = false): string {
    if (hasControlCharacters(target) || !isInside(root, target)) {
        throw new Error('Path must be inside the permitted directory and free of control characters.');
    }

    const parts = path.relative(root, target).split(path.sep);
    let current = fs.realpathSync(root);
    for (const [index, part] of parts.entries()) {
        current = path.join(current, part);
        const stat = statIfPresent(current);
        if (!stat && allowMissing) return path.join(current, ...parts.slice(index + 1));
        if (!stat) throw new Error('Required path does not exist.');
        const directory = index < parts.length - 1 || leaf === 'directory';
        if (directory ? !stat.isDirectory() : !stat.isFile()) {
            throw new Error('Expected a regular file or directory without symbolic links.');
        }
    }
    return current;
}

/** The caller validates ancestry. Open the leaf without following links and cap the bytes read. */
export function readRegularBytes(file: string, maxBytes: number): Buffer {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes)
            throw new Error('File is not a regular file within the size limit.');
        const buffer = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
            if (count === 0) return buffer.subarray(0, length);
            length += count;
        }
        throw new Error('File grew during the read.');
    } finally {
        fs.closeSync(fd);
    }
}

export function readRegularText(file: string, maxBytes: number, preserveBOM = false): string {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBOM }).decode(readRegularBytes(file, maxBytes));
}

/** Replace an output with a new regular file, even if the previous output had hard links. */
export function replaceFile(
    root: string,
    file: string,
    content: string | Buffer,
    expected?: Buffer,
    record?: (temporary: string) => void
): void {
    const target = safePath(root, file, 'file', !expected);
    const parent = path.dirname(target);
    fs.mkdirSync(parent, { recursive: true });
    safePath(root, file, 'file', true);
    const staging = fs.mkdtempSync(path.join(parent, '.xcode-report-'));
    const temporary = path.join(staging, 'report');
    try {
        const mode = expected ? fs.lstatSync(target).mode & 0o777 : 0o600;
        fs.writeFileSync(temporary, content, { mode, flag: 'wx' });
        record?.(temporary);
        const destination = safePath(root, file, 'file', !expected);
        if (expected && !readRegularBytes(destination, expected.length).equals(expected))
            throw new Error('A file changed before replacement.');
        fs.renameSync(temporary, destination);
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}
