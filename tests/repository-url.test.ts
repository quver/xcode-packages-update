import { expect, test } from 'vitest';
import { repositoryGraphKey, parseRepositoryUrl, redactRepositoryUrl } from '../src/repository-url.js';

test.each(['https://host.test/team/\tproject', 'ssh:///team/project', 'ssh://[invalid/team/project'])(
    'omits invalid repository locations (%#) from links and graph matching',
    (location) => {
        expect(redactRepositoryUrl(parseRepositoryUrl(location))).toBeUndefined();
        expect(repositoryGraphKey(location)).toBeUndefined();
    }
);

test('matches equivalent SSH URLs while preserving the endpoint and account for graph inference', () => {
    const key = repositoryGraphKey('alice@Example.test:team/project.git');
    expect(key).toBe('ssh://alice@example.test/team/project');
    expect(repositoryGraphKey('ssh://alice@EXAMPLE.test/team/project/')).toBe(key);
    expect(repositoryGraphKey('ssh://bob@example.test/team/project')).not.toBe(key);
    expect(repositoryGraphKey('ssh://alice@example.test:2222/team/project')).not.toBe(key);
    expect(redactRepositoryUrl(parseRepositoryUrl('ssh://alice@example.test/team/project?token=sample#private'))).toBe(
        'ssh://example.test/team/project'
    );
});
