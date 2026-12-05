import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['tests/**/*.test.{ts,mjs}'],
        reporters: ['verbose', ['junit', { outputFile: 'reports/junit.xml' }]],
        coverage: {
            provider: 'v8',
            include: ['src/**/*.ts', 'scripts/**/*.mjs'],
            reporter: ['lcov', 'text-summary'],
            thresholds: {
                lines: 95,
                statements: 95,
                functions: 95,
                branches: 95
            }
        }
    }
});
