Fixtures for `src/testing/permission-decorator-scan.spec.ts`. The real-tree scan
skips every `__fixtures__` directory, so these fake permissions never reach the
CI guard. `src/testing/**` is already excluded from `tsconfig.build.json`.
