import path from 'path';
import { readRegularText, safePath, statIfPresent } from './safe-files.js';

const WORKSPACE_MAX_BYTES = 1024 * 1024;
const MAX_PROJECT_REFERENCES = 256;
const XML_ENTITIES = { amp: '&', apos: "'", gt: '>', lt: '<', quot: '"' };

function decodeLocation(location: string): string {
    return location.replace(/&(amp|apos|gt|lt|quot|#[0-9]{1,7}|#x[0-9a-f]{1,6});/gi, (original, entity: string) => {
        if (!entity.startsWith('#')) return XML_ENTITIES[entity as keyof typeof XML_ENTITIES] ?? original;
        const code = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        return code <= 0x10ffff ? String.fromCodePoint(code) : original;
    });
}

/** Discover projects in the selected workspace, resolving group-relative paths within the checkout. */
export function workspaceProjects(root: string, workspace: string): { projects: string[]; complete: boolean } {
    const file = safePath(root, path.join(workspace, 'contents.xcworkspacedata'), 'file', true);
    if (!statIfPresent(file)) return { projects: [], complete: false };
    const workspaceDir = path.dirname(workspace);
    const groups = [workspaceDir];
    const projects = new Set<string>();
    let remainingReferences = MAX_PROJECT_REFERENCES;
    let complete = true;
    let contents: string;
    try {
        contents = readRegularText(file, WORKSPACE_MAX_BYTES);
    } catch {
        throw new Error('Could not read workspace metadata within the file size limit.');
    }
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
        const [, kind, relative] = /^(group|container):([\s\S]*)$/.exec(location?.[1] ?? location?.[2] ?? '') ?? [];
        const decoded = relative && decodeLocation(relative);
        const target =
            decoded && !path.isAbsolute(decoded)
                ? path.resolve(kind === 'group' ? group : workspaceDir, decoded)
                : undefined;
        if (tag === 'Group' && !attributes.trimEnd().endsWith('/')) groups.push(target ?? group);
        if (tag !== 'FileRef' || !target || path.extname(target) !== '.xcodeproj') continue;
        if (remainingReferences-- === 0) return { projects: [...projects], complete: false };
        try {
            projects.add(safePath(root, target, 'directory'));
        } catch {
            complete = false;
        }
    }
    return { projects: [...projects], complete };
}

export function hasSharedScheme(root: string, containers: string[], scheme: string): boolean {
    return containers.some((container) => {
        try {
            return Boolean(
                safePath(root, path.join(container, 'xcshareddata', 'xcschemes', `${scheme}.xcscheme`), 'file')
            );
        } catch {
            return false;
        }
    });
}
