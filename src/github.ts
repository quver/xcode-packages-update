export interface GitHubCredentials {
    repository: string;
    token: string;
}

export function validateCredentials({ repository, token }: GitHubCredentials): void {
    if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repository)) throw new Error('Invalid GitHub repository.');
    if (!token || /\s/.test(token)) throw new Error('A GitHub token is required.');
}

export function isId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** All publication requests target the selected GitHub.com repository and never follow redirects. */
export function githubRequest(
    { repository, token }: GitHubCredentials,
    resource: string,
    signal: AbortSignal,
    body?: unknown,
    accept = 'application/vnd.github+json',
    method = body === undefined ? 'GET' : 'POST'
) {
    return fetch(`https://api.github.com/repos/${repository}/${resource}`, {
        method,
        redirect: 'error',
        signal,
        headers: {
            Accept: accept,
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'xcode-packages-update',
            'X-GitHub-Api-Version': '2026-03-10'
        },
        body: JSON.stringify(body)
    });
}

/** Read the actual byte stream. GitHub may omit Content-Length or compress the body. */
export async function readBody(response: Response, limit: number, preserveBom = false): Promise<string> {
    if (!response.body) throw new Error();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBom });
    let text = '';
    for await (const chunk of response.body) {
        limit -= chunk.byteLength;
        if (limit < 0) throw new Error();
        text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
}

interface RequestOptions {
    method?: 'GET' | 'POST' | 'PATCH';
    body?: object;
    allow?: number[];
    rawBytes?: number;
}

/** Only an explicitly allowed HTTP status can represent an absent resource or a concurrent write. */
export async function nativeRequest<T>(
    credentials: GitHubCredentials,
    resource: string,
    { method = 'GET', body, allow, rawBytes }: RequestOptions = {}
): Promise<T | undefined> {
    let response: Response;
    try {
        const accept = rawBytes === undefined ? undefined : 'application/vnd.github.raw+json';
        response = await githubRequest(credentials, resource, AbortSignal.timeout(15_000), body, accept, method);
        if (response.status === (method === 'POST' ? 201 : 200)) {
            const text = await readBody(response, rawBytes ?? 8 * 1024 * 1024, rawBytes !== undefined);
            return rawBytes === undefined ? JSON.parse(text) : (text as T);
        }
        await response.body?.cancel();
    } catch {
        throw new Error('GitHub did not return a readable response within the native update request limits.');
    }
    if (allow?.includes(response.status)) return;
    const hint =
        response.status === 403
            ? ' Grant contents: write and pull-requests: write. For GITHUB_TOKEN enable “Allow GitHub Actions to create and approve pull requests”.'
            : '';
    throw new Error('Native update request failed (HTTP ' + response.status + ').' + hint);
}
