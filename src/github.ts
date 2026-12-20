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
    accept = 'application/vnd.github+json'
) {
    return fetch(`https://api.github.com/repos/${repository}/${resource}`, {
        method: body === undefined ? 'GET' : 'POST',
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
