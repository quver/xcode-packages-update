import fs from 'node:fs';
import path from 'node:path';
import type { PackageInfo } from './packages.js';
import type { ProjectSelection } from './project-paths.js';
import { repositoryGraphKey } from './repository-url.js';
import { readRegularText, safePath } from './safe-files.js';

const MAX_PROJECT_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_FILES = 256;
const MAX_TOKENS = 150_000;
const MAX_EDGES = 4_096;

interface MetadataBudget {
    bytes: number;
    files: number;
}

function readMetadata(root: string, file: string, limit: number, budget: MetadataBudget): string | undefined {
    if (budget.files <= 0 || budget.bytes <= 0) return undefined;
    budget.files--;
    try {
        const target = safePath(root, file, 'file');
        const size = fs.lstatSync(target).size;
        if (size > limit || size >= budget.bytes) return undefined;
        budget.bytes -= size + 1;
        return readRegularText(target, size);
    } catch {
        return undefined;
    }
}

type Token = { kind: 'word' | 'string' | 'punctuation'; value: string; escaped?: boolean };

function lex(content: string, dialect: 'pbx' | 'swift'): Token[] | undefined {
    const tokens: Token[] = [];
    const word = dialect === 'pbx' ? /[\w.$/+<>-]/ : /[\w]/;
    let position = 0;
    while (position < content.length) {
        if (tokens.length === MAX_TOKENS) return undefined;
        const character = content[position++];
        const next = content[position];
        if (/\s/.test(character)) continue;
        if (character === '/' && next === '/') {
            while (position < content.length && !/[\r\n]/.test(content[position])) position++;
            continue;
        }
        if (character === '/' && next === '*') {
            position++;
            let depth = 1;
            while (depth > 0 && position < content.length) {
                if (content.startsWith('/*', position) && dialect === 'swift') {
                    depth++;
                    position += 2;
                } else if (content.startsWith('*/', position)) {
                    depth--;
                    position += 2;
                } else {
                    position++;
                }
            }
            if (depth !== 0) return undefined;
            continue;
        }
        // A Swift regex, raw string, or interpolation requires the compiler to distinguish code from data.
        // Leave the entire manifest unclassified rather than treating possible literal contents as calls.
        if (dialect === 'swift' && (character === '/' || (character === '#' && (next === '"' || next === '#')))) {
            return undefined;
        }
        if (character === '"') {
            if (dialect === 'swift' && content.startsWith('""', position)) return undefined;
            const start = position;
            let escaped = false;
            while (position < content.length && content[position] !== '"') {
                if (content[position] === '\\') {
                    if (dialect === 'swift' && content[position + 1] === '(') return undefined;
                    escaped = true;
                    position++;
                }
                position++;
            }
            if (position >= content.length) return undefined;
            tokens.push({ kind: 'string', value: content.slice(start, position++), escaped });
        } else if (word.test(character)) {
            const start = position - 1;
            while (position < content.length && word.test(content[position])) position++;
            tokens.push({ kind: 'word', value: content.slice(start, position) });
        } else {
            tokens.push({ kind: 'punctuation', value: character });
        }
    }
    return tokens;
}

type PbxDictionary = Map<string, PbxValue>;
type PbxValue = string | PbxValue[] | PbxDictionary;

function parsePbxProject(content: string): PbxDictionary | undefined {
    const tokens = lex(content, 'pbx');
    if (!tokens) return undefined;
    const input = tokens;
    let position = 0;

    function consume(symbol: string): boolean {
        const token = input[position];
        if (token?.kind !== 'punctuation' || token.value !== symbol) return false;
        position++;
        return true;
    }

    function readValue(depth: number): PbxValue {
        if (depth > 48) throw new Error('Project metadata nested too deeply');
        if (consume('{')) {
            const dictionary: PbxDictionary = new Map();
            while (!consume('}')) {
                const key = input[position++];
                if (!key || key.kind === 'punctuation' || !consume('=') || dictionary.has(key.value)) {
                    throw new Error('Invalid project field');
                }
                dictionary.set(key.value, readValue(depth + 1));
                if (!consume(';')) throw new Error('Invalid project field');
            }
            return dictionary;
        }
        if (consume('(')) {
            const array: PbxValue[] = [];
            while (!consume(')')) {
                array.push(readValue(depth + 1));
                if (!consume(',')) {
                    if (!consume(')')) throw new Error('Invalid project list');
                    break;
                }
            }
            return array;
        }
        const value = input[position++];
        if (!value || value.kind === 'punctuation') throw new Error('Invalid project value');
        return value.escaped ? value.value.replace(/\\(["\\])/g, '$1') : value.value;
    }

    try {
        const root = readValue(0);
        return position === input.length && root instanceof Map ? root : undefined;
    } catch {
        return undefined;
    }
}

interface ProjectScan {
    direct: Set<string>;
    development: Set<string>;
    application: Set<string>;
    complete: boolean;
}

function projectObject(objects: PbxDictionary, reference: PbxValue | undefined): PbxDictionary | undefined {
    const object = typeof reference === 'string' ? objects.get(reference) : undefined;
    return object instanceof Map ? object : undefined;
}

function collectProjectReferences(root: PbxDictionary, scan: ProjectScan): boolean {
    const objects = root.get('objects');
    if (!(objects instanceof Map)) return false;
    const project = projectObject(objects, root.get('rootObject'));
    if (project?.get('isa') !== 'PBXProject') return false;
    const refs = project.get('packageReferences');
    const targets = project.get('targets');
    if ((refs !== undefined && !Array.isArray(refs)) || (targets !== undefined && !Array.isArray(targets)))
        return false;

    const sourceByReference = new Map<PbxValue, string>();
    let complete = true;
    for (const reference of refs ?? []) {
        const record = projectObject(objects, reference);
        const location = record?.get('repositoryURL');
        const source = typeof location === 'string' ? repositoryGraphKey(location) : undefined;
        if (record?.get('isa') !== 'XCRemoteSwiftPackageReference' || !source) {
            complete = false;
            continue;
        }
        scan.direct.add(source);
        sourceByReference.set(reference, source);
    }

    for (const target of targets ?? []) {
        const record = projectObject(objects, target);
        if (record?.get('isa') !== 'PBXNativeTarget') continue;
        const dependencies = record.get('packageProductDependencies');
        if (!Array.isArray(dependencies)) continue;
        const productType = record.get('productType');
        const matches =
            productType === 'com.apple.product-type.bundle.unit-test' ||
            productType === 'com.apple.product-type.bundle.ui-testing'
                ? scan.development
                : scan.application;
        for (const dependency of dependencies) {
            const product = projectObject(objects, dependency);
            if (product?.get('isa') !== 'XCSwiftPackageProductDependency') continue;
            const reference = product.get('package');
            const source = reference === undefined ? undefined : sourceByReference.get(reference);
            if (source) matches.add(source);
        }
    }
    return complete;
}

/** Reads only the projects selected by Xcode or referenced by the selected workspace. */
export function scanSelectedProjects(root: string, { projects, complete }: ProjectSelection): ProjectScan {
    const scan: ProjectScan = {
        direct: new Set(),
        development: new Set(),
        application: new Set(),
        complete: complete && projects.length > 0
    };
    const budget = { bytes: MAX_METADATA_BYTES, files: MAX_METADATA_FILES };
    for (const project of new Set(projects)) {
        if (budget.files <= 0 || budget.bytes <= 0) {
            scan.complete = false;
            break;
        }
        const content = readMetadata(root, path.join(project, 'project.pbxproj'), MAX_PROJECT_BYTES, budget);
        const projectInfo = content === undefined ? undefined : parsePbxProject(content);
        if (!projectInfo || !collectProjectReferences(projectInfo, scan)) scan.complete = false;
    }
    return scan;
}

interface HtmlClassification {
    development: Set<string>;
    direct: ReadonlySet<string>;
    sources: ReadonlyMap<string, string | undefined>;
}

/** Match each pin once for both the HTML table and the dependency graph. */
export function classifyHtmlPackages(
    packages: ReadonlyMap<string, PackageInfo>,
    scan: ProjectScan,
    explicitDevelopment?: ReadonlySet<string>
): HtmlClassification {
    const development = new Set(explicitDevelopment);
    const inferDevelopment = scan.complete && development.size === 0;
    const sources = new Map<string, string | undefined>();
    for (const [identity, { url }] of packages) {
        const source = repositoryGraphKey(url);
        if (!source) continue;
        // A test-only source can label several pins, but a graph reference must identify one pin.
        if (inferDevelopment && scan.development.has(source) && !scan.application.has(source)) {
            development.add(identity);
        }
        sources.set(source, sources.has(source) ? undefined : identity);
    }

    const direct = new Set<string>();
    for (const source of scan.direct) {
        const identity = sources.get(source);
        if (identity) direct.add(identity);
    }
    return { development, direct, sources };
}

function manifestSources(content: string): string[] {
    const tokens = lex(content, 'swift');
    if (!tokens) return [];
    const sources: string[] = [];
    const punctuation = (position: number, value: string): boolean =>
        tokens[position]?.kind === 'punctuation' && tokens[position].value === value;
    const word = (position: number, value: string): boolean =>
        tokens[position]?.kind === 'word' && tokens[position].value === value;
    const calls: { depth: number; source?: string; ambiguous?: boolean }[] = [];
    let parenthesisDepth = 0;

    for (let index = 0; index < tokens.length; index++) {
        if (punctuation(index, '(')) {
            parenthesisDepth++;
            if (word(index - 1, 'package') && punctuation(index - 2, '.')) {
                calls.push({ depth: parenthesisDepth });
            }
        } else if (punctuation(index, ')')) {
            const call = calls.at(-1);
            if (call?.depth === parenthesisDepth) {
                if (call.source && !call.ambiguous) sources.push(call.source);
                calls.pop();
            }
            if (--parenthesisDepth < 0) return [];
        } else if (
            word(index, 'url') &&
            punctuation(index + 1, ':') &&
            (punctuation(index - 1, '(') || punctuation(index - 1, ',')) &&
            (punctuation(index + 3, ')') || punctuation(index + 3, ','))
        ) {
            const call = calls.at(-1);
            const literal = tokens[index + 2];
            if (call?.depth === parenthesisDepth && literal?.kind === 'string' && !literal.escaped) {
                const source = repositoryGraphKey(literal.value);
                if (call.source !== undefined) call.ambiguous = true;
                call.source = source;
            }
        }
    }
    return parenthesisDepth === 0 ? sources : [];
}

interface ManagedDependency {
    packageRef?: { identity?: unknown; location?: unknown };
    state?: { name?: unknown; checkoutState?: { revision?: unknown } };
    subpath?: unknown;
}

function workspaceDependencies(content: string): ManagedDependency[] {
    try {
        const data = JSON.parse(content) as { object?: { dependencies?: unknown } } | null;
        const dependencies = data?.object?.dependencies;
        return Array.isArray(dependencies) && dependencies.length <= MAX_METADATA_FILES
            ? dependencies.filter((value) => value !== null && typeof value === 'object')
            : [];
    } catch {
        return [];
    }
}

function usesOnlyBaseManifest(directory: string): boolean {
    const entries = fs.opendirSync(directory);
    try {
        for (let index = 0; index < 1024; index++) {
            const entry = entries.readSync();
            if (!entry) return true;
            if (/^Package@swift-.*\.swift$/i.test(entry.name)) return false;
        }
        return false;
    } finally {
        entries.closeSync();
    }
}

export interface DependencyGraph {
    direct: ReadonlySet<string>;
    edges: ReadonlyMap<string, readonly string[]>;
}

/** Infers relationships from project metadata and manifests bound to this run's resolved sources and revisions. */
export function buildDependencyGraph(
    packages: ReadonlyMap<string, PackageInfo>,
    { direct, sources }: HtmlClassification,
    checkoutsDir: string
): DependencyGraph | undefined {
    if (!packages.size) return undefined;
    const edges = new Map<string, string[]>();
    const root = path.dirname(checkoutsDir);
    const budget = { bytes: MAX_METADATA_BYTES, files: MAX_METADATA_FILES };
    const content = readMetadata(root, path.join(root, 'workspace-state.json'), MAX_PROJECT_BYTES, budget);
    if (!content) return { direct, edges };
    const seen = new Set<string>();
    let edgeCount = 0;

    for (const dependency of workspaceDependencies(content)) {
        const { packageRef, state, subpath } = dependency;
        const identity = packageRef?.identity;
        const location = packageRef?.location;
        if (
            typeof identity !== 'string' ||
            typeof location !== 'string' ||
            typeof subpath !== 'string' ||
            path.basename(subpath) !== subpath ||
            subpath === '.' ||
            subpath === '..' ||
            (state?.name !== 'sourceControlCheckout' && state?.name !== 'checkout')
        )
            continue;
        const packageInfo = packages.get(identity);
        const source = repositoryGraphKey(location);
        const revision = packageInfo?.state?.revision;
        if (!source || sources.get(source) !== identity || !revision || revision !== state.checkoutState?.revision) {
            continue;
        }
        if (seen.has(identity)) {
            edges.delete(identity);
            continue;
        }
        seen.add(identity);
        if (edgeCount === MAX_EDGES) continue;

        try {
            const directory = safePath(root, path.join(checkoutsDir, subpath), 'directory');
            if (!usesOnlyBaseManifest(directory)) continue;
            const manifest = readMetadata(root, path.join(directory, 'Package.swift'), MAX_MANIFEST_BYTES, budget);
            if (!manifest) continue;
            const children = new Set<string>();
            for (const reference of manifestSources(manifest)) {
                if (edgeCount >= MAX_EDGES) break;
                const child = sources.get(reference);
                if (child && child !== identity && !children.has(child)) {
                    children.add(child);
                    edgeCount++;
                }
            }
            if (children.size) edges.set(identity, [...children]);
        } catch {
            // Unreadable or ambiguous inputs leave relationships unknown.
        }
    }
    return { direct, edges };
}
