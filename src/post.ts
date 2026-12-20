import { recoverLockfile } from './lockfile-recovery.js';

export async function run(): Promise<void> {
    recoverLockfile();
}
