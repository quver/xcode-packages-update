import path from 'node:path';
import { version } from '../package.json';
import { type GitHubCredentials, githubRequest, isId, validateCredentials } from './github.js';
import { MAX_LOCKFILE_BYTES, parsePackages } from './packages.js';
import { lockfilePath } from './project-paths.js';
import { parseProject } from './project-syntax.js';
import { parseRepositoryUrl } from './repository-url.js';
import { hasControlCharacters } from './safe-files.js';
import { swiftCoordinates } from './swift-purl.js';

interface Submission extends GitHubCredentials {
    ref: string;
    sha: string;
    runId: string;
    project: string;
    workspace: string;
}

const DETECTOR = {
    name: 'xcode-packages-update',
    version,
    url: 'https://github.com/quver/xcode-packages-update'
};

function manifestPath({ project, workspace }: Submission): string {
    if (Boolean(project) === Boolean(workspace)) {
        throw new Error('Dependency submission requires exactly one project_file or workspace_file.');
    }
    const input = project || workspace;
    if (
        hasControlCharacters(input) ||
        input.includes('\\') ||
        path.posix.isAbsolute(input) ||
        /^[a-z]:/i.test(input) ||
        /(?:^|\/)(?:\.\.|\.git)(?:\/|$)/i.test(input) ||
        path.posix.extname(input) !== (workspace ? '.xcworkspace' : '.xcodeproj')
    ) {
        throw new Error('Dependency submission requires a repository-relative Xcode project or workspace path.');
    }
    return lockfilePath(input, Boolean(workspace));
}

/** Read the actual byte stream. GitHub may omit Content-Length or compress the body. */
async function readBody(response: Response, limit: number): Promise<string> {
    if (!response.body) throw new Error();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    for await (const chunk of response.body) {
        limit -= chunk.byteLength;
        if (limit < 0) throw new Error();
        text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
}

async function request(options: Submission, resource: string, snapshot?: object): Promise<string> {
    const { operation, status, limit, accept } = snapshot
        ? { operation: 'submit the dependency snapshot', status: 201, limit: 64 * 1024, accept: undefined }
        : {
              operation: 'read the committed Package.resolved',
              status: 200,
              limit: MAX_LOCKFILE_BYTES,
              accept: 'application/vnd.github.raw+json'
          };
    const signal = AbortSignal.timeout(15_000);
    let response: Response;
    try {
        response = await githubRequest(options, resource, signal, snapshot, accept);
        if (response.status === status) return await readBody(response, limit);
        await response.body?.cancel();
    } catch {
        // Network errors and response text can contain credentials.
        throw new Error(`Could not ${operation}. GitHub did not return a readable response within the request limits.`);
    }
    throw new Error(`Could not ${operation} (HTTP ${response.status}).`);
}

const RELEASE = /^\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

function resolvedPackages(content: string) {
    // JSON.parse silently accepts duplicate keys. Reject ambiguous records before a manual
    // snapshot can take precedence over GitHub's other dependency discovery methods.
    if (!parseProject(content, 'xcproj')) throw new Error('The committed Package.resolved is invalid or ambiguous.');
    const packages = parsePackages(content);
    const resolved = new Map<string, { package_url: string }>();
    for (const pin of packages.values()) {
        const source = parseRepositoryUrl(pin.url);
        const release = pin.state?.version;
        const coordinate = swiftCoordinates(source, release);
        if (
            pin.kind !== 'remoteSourceControl' ||
            !coordinate ||
            !release ||
            !RELEASE.test(release) ||
            pin.state?.branch ||
            source?.password ||
            (source?.username && source.protocol !== 'ssh:')
        ) {
            throw new Error('Each committed pin must have a versioned Swift PURL. No snapshot was submitted.');
        }
        const name = `${coordinate.group}/${coordinate.name}`;
        const key = name.startsWith('github.com/') ? name.toLowerCase() : name;
        if (resolved.has(key)) throw new Error('Ambiguous Swift package coordinates. No snapshot was submitted.');
        resolved.set(key, { package_url: coordinate.purl });
    }
    return Object.fromEntries(resolved);
}

export async function submitDependencies(options: Submission): Promise<number> {
    validateCredentials(options);
    const { sha, ref, runId } = options;
    if (!/^[\da-f]{40}(?:[\da-f]{24})?$/.test(sha)) throw new Error('Expected a full GitHub commit SHA.');
    const name = manifestPath(options);
    const encoded = name.split('/').map(encodeURIComponent).join('/');
    const content = await request(options, `contents/${encoded}?ref=${sha}`);
    const resolved = resolvedPackages(content);
    const response = await request(options, 'dependency-graph/snapshots', {
        version: 0,
        sha,
        ref,
        scanned: new Date().toISOString(),
        detector: DETECTOR,
        job: { id: runId, correlator: `${DETECTOR.name}:${name}` },
        manifests: { [name]: { name, file: { source_location: name }, resolved } }
    });
    let result;
    try {
        result = JSON.parse(response);
    } catch {
        throw new Error('GitHub returned an unreadable dependency snapshot confirmation.');
    }
    if (!isId(result?.id) || result.result !== 'SUCCESS') {
        throw new Error('GitHub did not confirm a successful dependency snapshot.');
    }
    return result.id;
}
