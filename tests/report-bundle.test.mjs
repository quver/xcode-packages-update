import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const { upload } = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock('@codecov/bundle-analyzer', () => ({ createAndUploadReport: upload }));

const argv = process.argv;

beforeEach(() => {
    vi.resetModules();
    upload.mockReset();
    vi.stubEnv('CODECOV_TOKEN', undefined);
});

afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

test('requires a token before uploading bundle analysis', async () => {
    await expect(import('../scripts/report-bundle.mjs')).rejects.toThrow('CODECOV_TOKEN is required');
    expect(upload).not.toHaveBeenCalled();
});

test('uploads bundle analysis with the configured token', async () => {
    vi.stubEnv('CODECOV_TOKEN', 'fixture-token');
    await import('../scripts/report-bundle.mjs');
    expect(upload).toHaveBeenCalledWith(['dist'], {
        bundleName: 'xcode-packages-update',
        dryRun: false,
        enableBundleAnalysis: true,
        gitService: 'github',
        telemetry: false,
        uploadToken: 'fixture-token'
    });
});

test('prints the dry-run report without passing the upload token', async () => {
    const report = { bundles: [] };
    upload.mockResolvedValue(report);
    vi.stubEnv('CODECOV_TOKEN', 'fixture-token');
    process.argv = [...argv, '--dry-run'];
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await import('../scripts/report-bundle.mjs');
    expect(upload).toHaveBeenCalledOnce();
    expect(upload.mock.calls[0][1]).toMatchObject({ dryRun: true });
    expect(upload.mock.calls[0][1]).not.toHaveProperty('uploadToken');
    expect(log).toHaveBeenCalledWith(report);
});
