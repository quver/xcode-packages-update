import path from 'path';
import { readRegularText, safePath, statIfPresent } from './safe-files.js';

const WORKSPACE_MAX_BYTES = 1024 * 1024;
const MAX_PROJECT_REFERENCES = 256;
const XML_ENTITIES = { amp: '&', apos: "'", gt: '>', lt: '<', quot: '"' };

export function decodeLocation(location: string): string {
    return location.replace(/&(amp|apos|gt|lt|quot|#[0-9]{1,7}|#x[0-9a-f]{1,6});/gi, (original, entity: string) => {
        if (!entity.startsWith('#')) return XML_ENTITIES[entity as keyof typeof XML_ENTITIES] ?? original;
        const code = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        return code <= 0x10ffff ? String.fromCodePoint(code) : original;
    });
}

function hasSharedScheme(root: string, container: string, scheme: string): boolean {
    try {
        return Boolean(safePath(root, path.join(container, 'xcshareddata', 'xcschemes', `${scheme}.xcscheme`), 'file'));
    } catch {
        return false;
    }
}

function workspaceMetadata(root: string, workspace: string): string {
    return safePath(root, path.join(workspace, 'contents.xcworkspacedata'), 'file', true);
}

/** Search for a scheme throughout the bounded metadata and collect a limited project list for reports. */
function inspectWorkspace(root: string, workspace: string, scheme?: string) {
    let contents: string;
    try {
        const file = workspaceMetadata(root, workspace);
        if (!statIfPresent(file)) return { projects: [], complete: false, schemeFound: false };
        contents = readRegularText(file, WORKSPACE_MAX_BYTES);
    } catch (error) {
        if (scheme !== undefined) throw error;
        return { projects: [], complete: false, schemeFound: false };
    }

    return workspaceReferences(
        workspace,
        contents,
        (target) => safePath(root, target, 'directory'),
        scheme === undefined ? undefined : (project) => hasSharedScheme(root, project, scheme)
    );
}

/** The same workspace locations must select projects in the checkout and at the published commit. */
export function workspaceReferences(
    workspace: string,
    contents: string,
    resolve: (target: string) => string,
    hasScheme?: (project: string) => boolean
) {
    const workspaceDir = path.dirname(workspace);
    const groups: (string | undefined)[] = [workspaceDir];
    const projects = new Set<string>();
    let references = 0;
    let complete = true;
    let unsupportedReferences = false;
    let schemeFound = false;
    const tags = contents
        .replace(/<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, '')
        .matchAll(/<(\/?)(Group|FileRef)(?=[\s/>])([^<>]*)>/g);
    for (const [, closing, tag, attributes] of tags) {
        if (closing) {
            if (tag === 'Group' && groups.length > 1) groups.pop();
            continue;
        }
        const group = groups[groups.length - 1];
        const location = /(?:^|\s)location\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attributes);
        const decoded = decodeLocation(location?.[1] ?? location?.[2] ?? '');
        const [, kind, relative] = /^(group|container):([\s\S]*)$/.exec(decoded) ?? [];
        const base = kind === 'group' ? group : workspaceDir;
        const target = base && kind && !path.isAbsolute(relative) ? path.resolve(base, relative) : undefined;
        if (tag === 'Group') {
            // A group without a location is virtual. Unknown locations cannot anchor relative children.
            if (!attributes.trimEnd().endsWith('/')) groups.push(location ? target : group);
            continue;
        }
        if (path.extname(decoded) !== '.xcodeproj') {
            unsupportedReferences = true;
            continue;
        }
        if (!target) {
            complete = false;
            continue;
        }
        const reportable = references++ < MAX_PROJECT_REFERENCES;
        if (!reportable) {
            complete = false;
            if (!hasScheme || schemeFound) break;
        }
        try {
            const project = resolve(target);
            if (reportable) projects.add(project);
            if (hasScheme && !schemeFound) schemeFound = hasScheme(project);
        } catch {
            complete = false;
        }
    }
    return { projects: [...projects], complete, schemeFound, unsupportedReferences };
}

export interface ProjectSelection {
    projects: readonly string[];
    complete: boolean;
    unsupportedReferences?: boolean;
}

export function projectFormat(directory: string): 'pbxproj' | 'xcproj' {
    const pbx = statIfPresent(path.join(directory, 'project.pbxproj'));
    const json = statIfPresent(path.join(directory, 'project.xcproj'));
    if (Boolean(pbx) === Boolean(json)) throw new Error('Expected exactly one project.pbxproj or project.xcproj.');
    return json ? 'xcproj' : 'pbxproj';
}

export function xcodeArguments(container: string, scheme?: string): string[] {
    return scheme === undefined ? ['-project', container] : ['-workspace', container, '-scheme', scheme];
}

export function lockfilePath(container: string, workspace: boolean): string {
    const directory = workspace ? container : path.join(container, 'project.xcworkspace');
    return path.join(directory, 'xcshareddata', 'swiftpm', 'Package.resolved');
}

export function selectXcodeContainer(root: string, input: string, scheme?: string) {
    const container = safePath(root, path.resolve(root, input), 'directory');
    const lockfile = safePath(root, lockfilePath(container, scheme !== undefined), 'file', true);

    const workspaceScheme = scheme !== undefined && hasSharedScheme(root, container, scheme);
    if (workspaceScheme) workspaceMetadata(root, container);
    let discovery = scheme !== undefined && !workspaceScheme ? inspectWorkspace(root, container, scheme) : undefined;
    if (discovery && !discovery.schemeFound) {
        throw new Error(
            'Scheme was not found in the workspace or its referenced projects. Mark the scheme as shared in Xcode.'
        );
    }

    return {
        args: xcodeArguments(container, scheme),
        container,
        scheme,
        lockfile,
        getProjects: (): ProjectSelection =>
            scheme === undefined
                ? { projects: [container], complete: true }
                : (discovery ??= inspectWorkspace(root, container))
    };
}
