import path from 'node:path';
import { repositoryGraphKey } from './repository-url.js';
import type { Dictionary, ProjectFormat, ProjectValue, SourceValue } from './project-syntax.js';

interface ProjectLocation {
    project: string;
    file: string;
    format: ProjectFormat;
}

export type PackageRequirement =
    | { kind: 'exactVersion'; version: SourceValue }
    | { kind: 'upToNextMajorVersion' | 'upToNextMinorVersion'; minimum: SourceValue }
    | { kind: 'versionRange'; minimum: SourceValue; maximum: SourceValue }
    | { kind: 'branch' | 'revision'; value: SourceValue };

export interface PackageDeclaration extends ProjectLocation {
    repository: string;
    source: string;
    requirement?: PackageRequirement;
}

export interface ProjectScan {
    direct: Set<string>;
    development: Set<string>;
    application: Set<string>;
    complete: boolean;
    declarations: PackageDeclaration[];
    declarationsComplete: boolean;
}

function scalar(value: ProjectValue | undefined): SourceValue | undefined {
    return value && 'value' in value ? value : undefined;
}

function text(record: Dictionary, key: string): string | undefined {
    return scalar(record.get(key))?.value;
}

function list(record: Dictionary, key: string): ProjectValue[] {
    const value = record.get(key);
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error('Invalid project list');
    return value;
}

function version(value: ProjectValue | undefined): SourceValue | undefined {
    const field = scalar(value);
    if (!field || field.end - field.start !== field.value.length) return undefined;
    return /^\d+(?:\.\d+){1,2}(?:[-+][\w.+-]+)?$/.test(field.value) ? field : undefined;
}

/** Read one unambiguous requirement and preserve writable version spans in the original file. */
function requirement(rule: ProjectValue | undefined, json: boolean): PackageRequirement | undefined {
    if (!(rule instanceof Map)) return undefined;
    const kind = json ? rule.keys().next().value : text(rule, 'kind');
    const size = rule.size - (json ? 0 : 1);
    if (size === 2) {
        if (!json && kind !== 'versionRange') return undefined;
        const minimum = version(rule.get(json ? 'version-range-min' : 'minimumVersion'));
        const maximum = version(rule.get(json ? 'version-range-max' : 'maximumVersion'));
        if (minimum && maximum) return { kind: 'versionRange', minimum, maximum };
    }
    if (size !== 1 || !kind) return undefined;
    if (kind === 'branch' || kind === 'revision') {
        const value = scalar(rule.get(kind));
        return value?.value ? { kind, value } : undefined;
    }
    if (kind === (json ? 'version' : 'exactVersion')) {
        const exact = version(rule.get('version'));
        if (exact) return { kind: 'exactVersion', version: exact };
    } else if (json && kind === 'version-range') {
        const field = scalar(rule.get(kind));
        // A JSON escape changes the raw offset of the separator.
        if (!field || field.end - field.start !== field.value.length) return undefined;
        const separator = field.value.indexOf('..<');
        if (separator < 0) return undefined;
        const end = field.start + separator;
        const minimum = version({ value: field.value.slice(0, separator), start: field.start, end });
        const maximum = version({ value: field.value.slice(separator + 3), start: end + 3, end: field.end });
        if (minimum && maximum) return { kind: 'versionRange', minimum, maximum };
    } else {
        const minimum = version(rule.get(json ? kind : 'minimumVersion'));
        if (!minimum) return undefined;
        if (kind === (json ? 'up-to-next-major-version' : 'upToNextMajorVersion'))
            return { kind: 'upToNextMajorVersion', minimum };
        if (kind === (json ? 'up-to-next-minor-version' : 'upToNextMinorVersion'))
            return { kind: 'upToNextMinorVersion', minimum };
    }
}

function addDeclaration(record: Dictionary, location: ProjectLocation, scan: ProjectScan): string | undefined {
    const json = location.format === 'xcproj';
    const repository = text(record, json ? 'repository' : 'repositoryURL');
    if (!repository) return undefined;
    const source = repositoryGraphKey(repository);
    if (!source) return undefined;
    const rule = requirement(record.get(json ? 'version' : 'requirement'), json);
    if (!rule) scan.declarationsComplete = false;
    scan.direct.add(source);
    scan.declarations.push({ ...location, repository, source, requirement: rule });
    return source;
}

function addUsage(scan: ProjectScan, source: string, type: string | undefined): void {
    const isTest =
        type === 'com.apple.product-type.bundle.unit-test' || type === 'com.apple.product-type.bundle.ui-testing';
    (isTest ? scan.development : scan.application).add(source);
}

function pbxReferences(record: Dictionary, key: string): Set<string> {
    const ids = new Set<string>();
    for (const item of list(record, key)) {
        const id = scalar(item)?.value;
        if (!id || ids.has(id)) throw new Error('Invalid project reference');
        ids.add(id);
    }
    return ids;
}

function collectPbx(root: Dictionary, location: ProjectLocation, scan: ProjectScan): boolean {
    const objects = root.get('objects');
    if (!(objects instanceof Map)) return false;
    const resolve = (id: string | undefined): Dictionary | undefined => {
        const object = id && objects.get(id);
        return object instanceof Map ? object : undefined;
    };
    const project = resolve(text(root, 'rootObject'));
    if (!project || text(project, 'isa') !== 'PBXProject') return false;

    const sources = new Map<string, string>();
    const seen = new Set<string>();
    let complete = true;
    for (const reference of pbxReferences(project, 'packageReferences')) {
        const record = resolve(reference);
        const source =
            record && text(record, 'isa') === 'XCRemoteSwiftPackageReference' && addDeclaration(record, location, scan);
        if (!source || seen.has(source)) {
            complete = false;
            continue;
        }
        seen.add(source);
        sources.set(reference, source);
    }

    for (const target of pbxReferences(project, 'targets')) {
        const record = resolve(target);
        if (!record || text(record, 'isa') !== 'PBXNativeTarget') continue;
        for (const dependency of pbxReferences(record, 'packageProductDependencies')) {
            const product = resolve(dependency);
            if (!product || text(product, 'isa') !== 'XCSwiftPackageProductDependency') continue;
            const reference = text(product, 'package');
            const source = reference && sources.get(reference);
            if (source) addUsage(scan, source, text(record, 'productType'));
        }
    }
    return complete;
}

function collectJson(root: Dictionary, location: ProjectLocation, scan: ProjectScan): boolean {
    const packages = list(root, 'packages');
    const targets = list(root, 'targets');

    const sources = new Map<string, string>();
    let complete = true;
    for (const entry of packages) {
        if (!(entry instanceof Map) || text(entry, 'kind') !== 'remote') {
            complete = false;
            continue;
        }
        const source = addDeclaration(entry, location, scan);
        // Package-product members refer to a name, while package declarations store the repository URL.
        const name = source && path.posix.basename(new URL(source).pathname).toLowerCase();
        if (!source || !name || sources.has(name)) {
            complete = false;
            continue;
        }
        sources.set(name, source);
    }

    for (const target of targets) {
        if (!(target instanceof Map)) return false;
        const members = list(target, 'package-product-members');
        const dependencies = list(target, 'dependencies');
        const type = text(target, 'full-product-type') ?? 'com.apple.product-type.' + text(target, 'product-type');
        for (const member of [
            ...members,
            ...dependencies.filter((item) => item instanceof Map && text(item, 'kind') === 'package')
        ]) {
            const name = member instanceof Map && text(member, 'package');
            const source = name && sources.get(name.toLowerCase());
            if (!source) return false;
            addUsage(scan, source, type);
        }
    }
    return complete;
}

export function collectProjectDeclarations(root: Dictionary, location: ProjectLocation, scan: ProjectScan): boolean {
    return location.format === 'xcproj' ? collectJson(root, location, scan) : collectPbx(root, location, scan);
}
