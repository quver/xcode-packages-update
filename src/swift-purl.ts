function encodePurlPart(part: string): string {
    return encodeURIComponent(part)
        .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
        .replace(/%3A/g, ':');
}

export function swiftCoordinates(source: URL | undefined, version: string | undefined) {
    // The Swift PURL namespace requires both a host and an owner. Keep endpoints
    // outside that format in the VCS reference rather than inventing a coordinate.
    if (!source || source.port || source.search || source.hash) return undefined;
    try {
        const repositoryPath = source.pathname.replace(/\/+$/, '').slice(1);
        const segments = repositoryPath.split('/').map(decodeURIComponent);
        if (segments.length < 2 || segments.some((segment) => !segment || segment.includes('/'))) return undefined;
        const name = segments.pop()!.replace(/\.git$/, '');
        if (!name) return undefined;

        const namespace = [source.hostname.toLowerCase(), ...segments];
        const coordinate = [...namespace, name].map(encodePurlPart).join('/');
        return {
            group: namespace.join('/'),
            name,
            purl: `pkg:swift/${coordinate}${version ? `@${encodePurlPart(version)}` : ''}`
        };
    } catch {
        return undefined;
    }
}
