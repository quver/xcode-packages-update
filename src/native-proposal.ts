import * as core from '@actions/core';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { manifestPath } from './dependency-submission.js';
import { readGitHubFiles } from './github-files.js';
import type { GitHubCredentials } from './github.js';
import { comparePackages, MAX_LOCKFILE_BYTES, parsePackages, pinChangeNote } from './packages.js';
import { workspaceReferences } from './project-paths.js';
import { parseProject } from './project-syntax.js';
import { previewStrategy } from './requirement-preview.js';
import { planRequirementEdits } from './requirement-update.js';
import { hasControlCharacters, isInside, readRegularText, safePath } from './safe-files.js';
import { assertUpdatePolicy, readUpdatePolicy } from './update-policy.js';

export interface NativeContext extends GitHubCredentials {
    sha: string;
    ref: string;
    runId: string;
    attempt: string;
}

export interface NativeProposal {
    baseTree: string;
    lockfile: string;
    files: { path: string; content: string }[];
    summary: string;
}

interface ValidatedUpdate {
    original: Buffer;
    lock: Buffer;
    metadata: ReadonlyMap<string, string>;
    projects: ReadonlyMap<string, string>;
}

const MAX_ARTIFACT_BYTES = 2 * MAX_LOCKFILE_BYTES;
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function selection() {
    const project = core.getInput('project_file');
    const workspace = core.getInput('workspace_file');
    const lockfile = manifestPath({ project, workspace }, 'Native publication');
    const container = path.normalize(project || workspace);
    const strategy = previewStrategy('update', core.getInput('update_strategy'));
    const scheme = workspace ? core.getInput('scheme') : '';
    if (workspace && (!scheme || hasControlCharacters(scheme) || /[/\\]/.test(scheme))) {
        throw new Error('Native publication requires the same shared workspace scheme.');
    }
    return { lockfile, container, strategy, scheme };
}

function snapshot(lock: string | Buffer, metadata: ReadonlyMap<string, string>, edits: ReadonlyMap<string, string>) {
    return digest(
        JSON.stringify([
            digest(lock),
            ...Array.from(metadata, ([name, text]) => [name, digest(edits.get(name) ?? text)])
        ])
    );
}

// Only the lockfile crosses the job boundary. Reconstruct project edits from the committed sources at publish time.
export function nativeArtifact(root: string, validated: ValidatedUpdate, context: Record<string, string | undefined>) {
    const { lockfile, scheme, strategy } = selection();
    const relative = (files: ReadonlyMap<string, string>) =>
        new Map(Array.from(files, ([name, text]) => [path.relative(root, name), text]));
    const metadata = relative(validated.metadata);
    const content = JSON.stringify({
        version: 1,
        context,
        lockfile,
        scheme,
        strategy,
        metadata: [...metadata.keys()],
        base: snapshot(validated.original, metadata, new Map()),
        validated: snapshot(validated.lock, metadata, relative(validated.projects)),
        resolved: validated.lock.toString('utf8')
    });
    if (Buffer.byteLength(content) > MAX_ARTIFACT_BYTES) throw new Error('Native proposal exceeds the size limit.');
    return { content, sha256: digest(content) };
}

function readArtifact({ repository, sha, ref, runId, attempt }: NativeContext, selected: ReturnType<typeof selection>) {
    const file = path.resolve(core.getInput('native_proposal_path'));
    const temp = process.env.RUNNER_TEMP;
    const root = temp && isInside(temp, file) ? temp : process.cwd();
    const content = readRegularText(safePath(root, file, 'file'), MAX_ARTIFACT_BYTES, true);
    if (digest(content) !== core.getInput('native_proposal_sha256')) {
        throw new Error('Pass native_proposal_sha256 directly from the trusted update job.');
    }
    let data;
    try {
        data = JSON.parse(content);
    } catch {
        throw new Error('Invalid native proposal JSON.');
    }
    const { lockfile, scheme, strategy } = selected;
    if (
        data?.version !== 1 ||
        !Object.entries({ repository, sha, ref, runId, attempt }).every(
            ([key, value]) => data.context?.[key] === value
        ) ||
        data.lockfile !== lockfile ||
        data.scheme !== scheme ||
        data.strategy !== strategy
    ) {
        throw new Error('Native proposal does not match this workflow run, selection or strategy.');
    }
    const metadata: string[] = data.metadata;
    const resolved: string = data.resolved;
    if (
        !Array.isArray(metadata) ||
        metadata.length !== new Set(metadata).size ||
        metadata.some(
            (file) =>
                typeof file !== 'string' ||
                hasControlCharacters(file) ||
                file.includes('\\') ||
                file.split('/').some((part) => !part || /^(?:\.{1,2}|\.git)$/i.test(part)) ||
                !/(?:\.xcodeproj\/project\.(?:pbxproj|xcproj)|\.xcworkspace\/contents\.xcworkspacedata|\/xcshareddata\/xcschemes\/[^/]+\.xcscheme)$/.test(
                    file
                )
        ) ||
        typeof resolved !== 'string' ||
        Buffer.byteLength(resolved) > MAX_LOCKFILE_BYTES ||
        !parseProject(resolved, 'xcproj')
    ) {
        throw new Error('Native proposal contains invalid metadata paths or an ambiguous lockfile.');
    }
    return { metadata, resolved, base: data.base, validated: data.validated };
}

function selectedProjects({ container, scheme }: ReturnType<typeof selection>, metadata: ReadonlyMap<string, string>) {
    let projects = [container];
    const remaining = new Set(metadata.keys());
    if (scheme) {
        const workspace = path.join(container, 'contents.xcworkspacedata');
        remaining.delete(workspace);
        const root = '/repository';
        const refs = workspaceReferences(path.join(root, container), metadata.get(workspace) ?? '', (target) => target);
        if (!refs.complete || refs.unsupportedReferences || !refs.projects.length) {
            throw new Error('Cannot verify all projects in the committed workspace.');
        }
        projects = refs.projects.map((project) => path.relative(root, project));
        let shared = false;
        for (const owner of [container, ...projects]) {
            if (remaining.delete(path.join(owner, 'xcshareddata', 'xcschemes', scheme + '.xcscheme'))) shared = true;
        }
        if (!shared) throw new Error('Missing committed shared scheme.');
    }
    const files = new Map<string, string>();
    for (const project of projects) {
        const name = ['project.pbxproj', 'project.xcproj']
            .map((file) => path.join(project, file))
            .find((file) => remaining.delete(file));
        if (!name) throw new Error('Missing committed Xcode project.');
        files.set(name, metadata.get(name)!);
    }
    if (remaining.size) throw new Error('Native proposal includes files outside the selected projects.');
    return files;
}

export async function verifyNativeProposal(context: NativeContext): Promise<NativeProposal> {
    const selected = selection();
    const { lockfile, strategy } = selected;
    const artifact = readArtifact(context, selected);
    const { baseTree, files: committed } = await readGitHubFiles(context, context.sha, [
        lockfile,
        ...artifact.metadata
    ]);
    const original = committed.get(lockfile)!;
    const metadata = new Map(artifact.metadata.map((name) => [name, committed.get(name)!]));
    if (snapshot(original, metadata, new Map()) !== artifact.base || !parseProject(original, 'xcproj')) {
        throw new Error('The checkout used for the native update differs from the committed base.');
    }
    const projects = selectedProjects(selected, metadata);
    const before = parsePackages(original.replace(/^\uFEFF/, ''));
    const after = parsePackages(artifact.resolved.replace(/^\uFEFF/, ''));
    const diff = comparePackages(before, after);
    const policy = readUpdatePolicy();
    assertUpdatePolicy(policy, diff);
    const lines = new Set<string>();
    for (const [identity, pin] of diff.packages) {
        if (pin.status !== 'unchanged') {
            lines.add(
                identity +
                    ': ' +
                    (pin.before?.version ?? 'added') +
                    ' → ' +
                    (pin.after?.version ?? 'removed') +
                    pinChangeNote(pin)
            );
        }
    }
    const edits = strategy
        ? planRequirementEdits(strategy, projects, before, after, policy?.ignored, (name, from, to) =>
              lines.add(name + ' requirement: ' + from + ' → ' + to)
          )
        : new Map<string, string>();
    const resolved = diff.changeCount ? artifact.resolved : original;
    if (snapshot(resolved, metadata, edits) !== artifact.validated) {
        throw new Error('The proposed files do not match the result validated by Xcode.');
    }
    if (diff.changeCount) edits.set(lockfile, resolved);
    return {
        baseTree,
        lockfile,
        files: Array.from(edits, ([path, content]) => ({ path, content })),
        summary: [...lines].join('\n')
    };
}
