import { createAndUploadReport } from '@codecov/bundle-analyzer';

const dryRun = process.argv.includes('--dry-run');
const uploadToken = process.env.CODECOV_TOKEN;

if (!dryRun && !uploadToken) {
    throw new Error('CODECOV_TOKEN is required to upload bundle analysis.');
}

const report = await createAndUploadReport(['dist'], {
    bundleName: 'xcode-packages-update',
    dryRun,
    enableBundleAnalysis: true,
    gitService: 'github',
    telemetry: false,
    ...(dryRun ? {} : { uploadToken })
});

if (dryRun) console.log(report);
