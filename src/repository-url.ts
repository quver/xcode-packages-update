/** Parses a remote Git location for artifact presentation and graph matching. */
export function parseRepositoryUrl(location: string): URL | undefined {
    if (/[\p{Cc}]/u.test(location)) return undefined;
    const scp = /^([\w.-]+)@([\w.-]+|\[[0-9a-f:]+\]):([^?#]+)$/i.exec(location);
    const url = scp ? `ssh://${scp[1]}@${scp[2]}/${scp[3].replace(/^\//, '')}` : location;
    if (!/^(?:https?|ssh|git):\/\//i.test(url)) return undefined;
    try {
        const parsed = new URL(url);
        return parsed.hostname ? parsed : undefined;
    } catch {
        return undefined;
    }
}

/** Remove private fields in place before sharing a repository URL. */
export function redactRepositoryUrl(parsed: URL | undefined): string | undefined {
    if (!parsed) return undefined;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
}

export function normalizeRepositoryPath(pathname: string): string {
    return pathname.replace(/\/+$/, '').replace(/\.git$/, '');
}

export function repositoryGraphKey(location: string): string | undefined {
    const parsed = parseRepositoryUrl(location);
    if (!parsed) return undefined;
    const authority = `${parsed.username ? `${parsed.username}@` : ''}${parsed.host.toLowerCase()}`;
    return `${parsed.protocol}//${authority}${normalizeRepositoryPath(parsed.pathname)}${parsed.search}${parsed.hash}`;
}
