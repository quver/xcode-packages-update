import path from 'path';
import { readRegularText } from './safe-files.js';
import { normalizeRepositoryPath, parseRepositoryUrl } from './repository-url.js';

export interface PackageInfo {
    /** Human-readable version, branch, or abbreviated commit used in reports. */
    version: string;
    url: string;
    state?: ResolvedState;
    kind?: string;
}

interface ResolvedState {
    version?: string;
    branch?: string;
    revision?: string;
}

export const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const MAX_PINS = 10_000;
const MAX_PIN_FIELD_LENGTH = 8_192;
const INVALID_LOCKFILE = 'Package.resolved has an unsupported or invalid format.';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pinString(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || value.length > MAX_PIN_FIELD_LENGTH) throw new Error(INVALID_LOCKFILE);
    return value;
}

function parseResolved(content: string): { pins: unknown[]; legacy: boolean } {
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        throw new Error(INVALID_LOCKFILE);
    }
    if (!isRecord(parsed)) throw new Error(INVALID_LOCKFILE);

    // Older input may omit the schema version. Accept it only with an unambiguous layout.
    const schema = parsed.version;
    if ((schema === 1 || schema === undefined) && !('pins' in parsed) && isRecord(parsed.object)) {
        if (Array.isArray(parsed.object.pins)) return { pins: parsed.object.pins, legacy: true };
    }
    if ((schema === 2 || schema === 3 || schema === undefined) && !('object' in parsed)) {
        if (Array.isArray(parsed.pins)) return { pins: parsed.pins, legacy: false };
    }
    throw new Error(INVALID_LOCKFILE);
}

function resolveVersion(state: ResolvedState): string {
    if (state.version) return state.version;
    if (state.branch) {
        return state.revision ? `${state.branch}+${state.revision.slice(0, 7)}` : state.branch;
    }
    return state.revision ?? '';
}

export function getPackagesWithInfo(filePath: string): Map<string, PackageInfo> {
    let content: string;
    try {
        content = readRegularText(filePath, MAX_LOCKFILE_BYTES);
    } catch {
        throw new Error('Unable to read Package.resolved as a bounded regular file.');
    }

    return parsePackages(content);
}

export function parsePackages(content: string): Map<string, PackageInfo> {
    const { pins, legacy } = parseResolved(content);
    if (pins.length > MAX_PINS) throw new Error('Package.resolved exceeds the supported number of pins.');
    const packages = new Map<string, PackageInfo>();
    for (const pin of pins) {
        if (!isRecord(pin)) throw new Error(INVALID_LOCKFILE);
        if (pin.state !== undefined && pin.state !== null && !isRecord(pin.state)) throw new Error(INVALID_LOCKFILE);
        const url = pinString(legacy ? pin.repositoryURL : pin.location) ?? '';
        const identity = legacy
            ? (identityFromLegacyUrl(url) ?? pinString(pin.package)?.toLowerCase())
            : pinString(pin.identity)?.toLowerCase();
        if (!identity || packages.has(identity)) throw new Error(INVALID_LOCKFILE);

        const state = {
            version: pinString(pin.state?.version),
            branch: pinString(pin.state?.branch),
            revision: pinString(pin.state?.revision)
        };
        const kind = legacy
            ? path.isAbsolute(url)
                ? 'localSourceControl'
                : 'remoteSourceControl'
            : pinString(pin.kind);
        packages.set(identity, { version: resolveVersion(state), url, state, kind });
    }
    return packages;
}

type PinField = 'kind' | 'version' | 'branch' | 'revision' | 'repository';

export type ComparedPin =
    | { status: 'removed'; before: PackageInfo; after?: never }
    | { status: 'added'; before?: never; after: PackageInfo }
    | { status: 'updated' | 'unchanged'; before: PackageInfo; after: PackageInfo; reasons: PinField[] };

export function pinChangeNote(pin: ComparedPin): string {
    if (pin.status !== 'updated' || pin.before.version !== pin.after.version) return '';
    const fields = pin.reasons.map((field) => (field === 'kind' ? 'source kind' : field));
    return ' (' + fields.join(' and ') + ' changed)';
}

export interface CompareResult {
    packages: ReadonlyMap<string, ComparedPin>;
    current: ReadonlyMap<string, PackageInfo>;
    counts: { removed: number; added: number; updated: number };
    changeCount: number;
}

function sameRepository(before: string, after: string): boolean {
    if (before === after) return true;
    const [plain, suffixed] = before.length < after.length ? [before, after] : [after, before];
    if (suffixed !== `${plain}.git` || !/[/:][\w.-]+\/[\w.-]+$/.test(plain) || /[?#]/.test(plain)) return false;
    // GitHub serves both spellings of a repository URL. Preserve exact endpoints on other hosts.
    const url = parseRepositoryUrl(plain);
    return url?.hostname.toLowerCase() === 'github.com' && !url.port && /^\/[\w.-]+\/[\w.-]+$/.test(url.pathname);
}

function releaseVersion(pin: PackageInfo): string {
    // Parsed pins can display a branch or revision in place of a release version.
    return pin.state ? (pin.state.version ?? '') : pin.version;
}

function changedFields(before: PackageInfo, after: PackageInfo): PinField[] {
    const fields: PinField[] = [];
    if (before.kind !== after.kind) fields.push('kind');
    if (releaseVersion(before) !== releaseVersion(after)) fields.push('version');
    if (before.state?.branch !== after.state?.branch) fields.push('branch');
    if (before.state?.revision !== after.state?.revision) fields.push('revision');
    if (!sameRepository(before.url, after.url)) fields.push('repository');
    return fields;
}

export function comparePackages(
    before: ReadonlyMap<string, PackageInfo>,
    after: ReadonlyMap<string, PackageInfo>
): CompareResult {
    const packages = new Map<string, ComparedPin>();
    const counts = { removed: 0, added: 0, updated: 0 };
    for (const [identity, previous] of before) {
        if (after.has(identity)) continue;
        packages.set(identity, { status: 'removed', before: previous });
        counts.removed++;
    }
    for (const [identity, current] of after) {
        const previous = before.get(identity);
        if (!previous) {
            packages.set(identity, { status: 'added', after: current });
            counts.added++;
            continue;
        }
        const reasons = changedFields(previous, current);
        const status = reasons.length ? 'updated' : 'unchanged';
        packages.set(identity, { status, before: previous, after: current, reasons });
        if (status === 'updated') counts.updated++;
    }
    return { packages, current: after, counts, changeCount: counts.removed + counts.added + counts.updated };
}

function identityFromLegacyUrl(url: string): string | undefined {
    const repositoryPath = parseRepositoryUrl(url)?.pathname ?? (path.isAbsolute(url) ? url : undefined);
    if (repositoryPath) return path.basename(normalizeRepositoryPath(repositoryPath)).toLowerCase() || undefined;
}
