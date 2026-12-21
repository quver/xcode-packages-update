import fs from 'node:fs';
import path from 'node:path';
import type { PackageInfo } from './packages.js';
import { projectFormat, type ProjectSelection } from './project-paths.js';
import { repositoryGraphKey } from './repository-url.js';
import { readRegularText, safePath } from './safe-files.js';
import { collectProjectDeclarations, type ProjectScan, type PackageRequirement } from './project-declarations.js';
import { lex, parseProject } from './project-syntax.js';

const MAX_PROJECT_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_FILES = 256;
const MAX_EDGES = 4_096;

interface MetadataBudget {
    bytes: number;
    files: number;
}

function readMetadata(
    root: string,
    file: string,
    limit: number,
    budget: MetadataBudget,
    preserveBOM = false
): string | undefined {
    if (budget.files <= 0 || budget.bytes <= 0) return undefined;
    budget.files--;
    try {
        const target = safePath(root, file, 'file');
        const size = fs.lstatSync(target).size;
        if (size > limit || size >= budget.bytes) return undefined;
        budget.bytes -= size + 1;
        return readRegularText(target, size, preserveBOM);
    } catch {
        return undefined;
    }
}

function emptyScan(complete: boolean, declarationsComplete: boolean): ProjectScan {
    return {
        direct: new Set(),
        declarations: [],
        development: new Set(),
        application: new Set(),
        complete,
        declarationsComplete
    };
}

/** Parse the exact project snapshots used by an isolated update or a trusted publication. */
export function scanProjectContents(projects: ReadonlyMap<string, string>): ProjectScan {
    const scan = emptyScan(true, true);
    let remaining = MAX_METADATA_BYTES;
    if (!projects.size || projects.size > MAX_METADATA_FILES) throw new Error('Expected a bounded set of projects.');
    for (const [file, text] of projects) {
        const format = path.basename(file) === 'project.xcproj' ? 'xcproj' : 'pbxproj';
        const bytes = Buffer.byteLength(text);
        remaining -= bytes;
        if (path.basename(file) !== 'project.' + format || bytes > MAX_PROJECT_BYTES || remaining < 0)
            throw new Error('Invalid or oversized project snapshot.');
        const parsed = parseProject(text, format);
        if (!parsed || !collectProjectDeclarations(parsed, { file, project: path.dirname(file), format }, scan))
            throw new Error('Incomplete or ambiguous project requirements.');
    }
    return scan;
}

/** Reads only the projects selected by Xcode or referenced by the selected workspace. */
export function scanSelectedProjects(
    root: string,
    { projects, complete, unsupportedReferences }: ProjectSelection
): ProjectScan {
    const scan = emptyScan(complete && projects.length > 0, !unsupportedReferences);
    const budget = { bytes: MAX_METADATA_BYTES, files: MAX_METADATA_FILES };
    let visited = 0;
    for (const project of new Set(projects)) {
        // Count ambiguous and inaccessible projects even when no file can be read.
        if (++visited > MAX_METADATA_FILES || budget.bytes <= 0) {
            scan.complete = false;
            break;
        }
        try {
            const directory = safePath(root, project, 'directory');
            const format = projectFormat(directory);
            const file = path.join(directory, 'project.' + format);
            // Keep the byte-order mark in the text so declaration spans index the original source.
            const content = readMetadata(root, file, MAX_PROJECT_BYTES, budget, true);
            const info = content === undefined ? undefined : parseProject(content, format);
            if (!info || !collectProjectDeclarations(info, { project: directory, file, format }, scan))
                scan.complete = false;
        } catch {
            scan.complete = false;
        }
    }
    scan.declarationsComplete &&= scan.complete;
    return scan;
}

interface HtmlClassification {
    requirements?: ReadonlyMap<string, PackageRequirement[]>;
    declarationsComplete: boolean;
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
    const declarationsComplete = scan.declarationsComplete && direct.size === scan.direct.size;
    const requirements = new Map<string, PackageRequirement[]>();
    if (declarationsComplete) {
        for (const { source, requirement } of scan.declarations) {
            const identity = sources.get(source)!;
            const rules = requirements.get(identity) ?? [];
            rules.push(requirement!);
            requirements.set(identity, rules);
        }
    }
    return {
        requirements: declarationsComplete ? requirements : undefined,
        development,
        direct,
        sources,
        declarationsComplete
    };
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
