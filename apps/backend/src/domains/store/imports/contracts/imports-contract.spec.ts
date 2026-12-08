import { readFileSync } from 'fs';
import { join } from 'path';
import { BULK_IMPORT_ENTITIES } from '../../bulk-import/bulk-import.types';
import type {
  BulkImportApplyRowResult,
  BulkImportEntity,
} from '../../bulk-import/bulk-import.types';
import {
  IMPORT_ANALYZE_QUEUE,
  IMPORT_DECIDERS,
  IMPORT_HIGH_IMPACT_MOVEMENTS,
  IMPORT_JOB_TYPE,
  IMPORT_MOVEMENT_KINDS,
  IMPORT_PERMISSIONS,
  IMPORT_PROGRESS_EVENT,
  IMPORT_RUN_ACTIVE_STATUSES,
  IMPORT_RUN_STATUSES,
  IMPORT_RUN_TERMINAL_STATUSES,
  IMPORT_TARGET_KEYS,
  IMPORTS_PANEL_UI_FALLBACK,
  IMPORTS_PANEL_UI_KEY,
  IMPORTS_S3_PREFIX,
  importAnalyzeActiveKey,
  importApplyLockKey,
  importClassifierDailyKey,
  importClassifierGlobalKey,
  importQuotaKey,
  importRunRequestId,
  importRunsHourlyKey,
  importSourceS3Key,
  isImportMovementKind,
  isImportRunStatus,
  isImportTargetKey,
} from './imports-contract';
import type {
  ImportProgressEvent,
  ImportRunItem,
  RevertOutcome,
} from './imports-contract';
import {
  CLASSIFIER_SAMPLE_ROWS,
  IMPORT_LEGACY_FLAGS,
  IMPORT_LIMITS,
  IMPORT_MAX_ROWS,
  ORIGINAL_FILE_RETENTION_DAYS,
  UNDO_WINDOW_DAYS,
  VEX_CHAT_CONFIRM_MAX_ROWS,
  importLegacyFlagKey,
} from './import-decisions';
import type {
  Extractor,
  ImportJobSnapshot,
  ImportTargetHandler,
} from './import-target-handler.types';

// Two shared files, three byte-identical copies each (no executable package is
// shared between Nest and Angular; same pattern as ai-attachments.ts).
const REPO_ROOT = join(__dirname, '../../../../../../..');
const SHARED_FILES = [
  {
    canonical: 'libs/shared-types/imports-contract.ts',
    mirrors: [
      'apps/backend/src/domains/store/imports/contracts/imports-contract.ts',
      'apps/frontend/src/app/shared/constants/imports-contract.ts',
    ],
  },
  {
    canonical: 'libs/shared-types/import-decisions.ts',
    mirrors: [
      'apps/backend/src/domains/store/imports/contracts/import-decisions.ts',
      'apps/frontend/src/app/shared/constants/import-decisions.ts',
    ],
  },
];

describe('imports contracts (ODD importador-universal T0.4/T0.5, S4 S7 S12)', () => {
  it.each(SHARED_FILES)(
    'the copies of $canonical are byte-identical',
    ({ canonical, mirrors }) => {
      const source = readFileSync(join(REPO_ROOT, canonical));
      mirrors.forEach((mirror) => {
        expect({
          mirror,
          equal: readFileSync(join(REPO_ROOT, mirror)).equals(source),
        }).toEqual({ mirror, equal: true });
      });
    },
  );

  it('shared files have no imports (pure data + pure functions)', () => {
    SHARED_FILES.forEach(({ canonical }) => {
      const text = readFileSync(join(REPO_ROOT, canonical), 'utf8');
      expect(text).not.toMatch(/^\s*import\s/m);
    });
  });

  it('pins the run statuses and splits them into active and terminal', () => {
    expect(IMPORT_RUN_STATUSES).toEqual([
      'uploaded',
      'analyzing',
      'needs_input',
      'ready',
      'applying',
      'completed',
      'partial',
      'failed',
      'cancelled',
      'reverting',
      'reverted',
      'expired',
    ]);
    const all = [
      ...IMPORT_RUN_ACTIVE_STATUSES,
      ...IMPORT_RUN_TERMINAL_STATUSES,
    ];
    expect([...all].sort()).toEqual([...IMPORT_RUN_STATUSES].sort());
    expect(new Set(all).size).toBe(all.length);
    expect(isImportRunStatus('ready')).toBe(true);
    expect(isImportRunStatus('done')).toBe(false);
  });

  it('pins the movement catalogue of §3.1 and its high-impact subset', () => {
    expect(IMPORT_MOVEMENT_KINDS).toEqual([
      'create',
      'update',
      'upsert',
      'initial_stock',
      'stock_count',
      'stock_adjustment',
      'price_update',
      'purchase',
      'document_lines',
      'opening_balance',
      'bank_statement',
    ]);
    IMPORT_HIGH_IMPACT_MOVEMENTS.forEach((m) =>
      expect(IMPORT_MOVEMENT_KINDS).toContain(m),
    );
    expect(IMPORT_HIGH_IMPACT_MOVEMENTS).toEqual(
      expect.arrayContaining([
        'initial_stock',
        'stock_count',
        'opening_balance',
        'price_update',
      ]),
    );
    expect(IMPORT_HIGH_IMPACT_MOVEMENTS).not.toContain('create');
    expect(isImportMovementKind('stock_count')).toBe(true);
    expect(isImportMovementKind('delete')).toBe(false);
  });

  it('target keys cover every legacy bulk-import entity', () => {
    // compile-time: a BulkImportEntity is always an ImportTargetKey
    const asTarget: readonly string[] = BULK_IMPORT_ENTITIES.map(
      (e: BulkImportEntity) => e,
    );
    asTarget.forEach((e) => expect(isImportTargetKey(e)).toBe(true));
    expect(IMPORT_TARGET_KEYS).toContain('inventory_adjustments');
    expect(IMPORT_TARGET_KEYS).toContain('service_stations');
    expect(new Set(IMPORT_TARGET_KEYS).size).toBe(IMPORT_TARGET_KEYS.length);
  });

  it('pins the deciders', () => {
    expect(IMPORT_DECIDERS).toEqual([
      'rule',
      'cache',
      'classifier',
      'llm',
      'user',
      'context',
    ]);
  });

  it('pins the unique names (queue, job type, permissions, panel_ui, S3, event)', () => {
    expect(IMPORT_ANALYZE_QUEUE).toBe('import-analyze');
    expect(IMPORT_JOB_TYPE).toBe('import');
    expect(IMPORT_PERMISSIONS).toEqual({
      use: 'store:imports:use',
      read: 'store:imports:read',
      revert: 'store:imports:revert',
    });
    expect(IMPORTS_PANEL_UI_KEY).toBe('settings_imports');
    expect(IMPORTS_PANEL_UI_FALLBACK).toEqual([
      'settings_imports',
      'settings_general',
      'settings',
    ]);
    expect(IMPORTS_S3_PREFIX).toBe('imports/');
    expect(IMPORT_PROGRESS_EVENT).toBe('import.progress');
  });

  it('builds S3 keys, Redis keys and run ids with the documented shapes', () => {
    const pid = '3f1c2b9e-0000-4000-8000-000000000001';
    expect(importSourceS3Key(7, 42, pid, 'abc123')).toBe(
      `imports/7/42/${pid}/abc123`,
    );
    expect(importAnalyzeActiveKey(42)).toBe('import:analyze:active:42');
    // Same shape as bulkJobLockKey(store, 'import') in bulk-upload-job.types.ts
    expect(importApplyLockKey(42)).toBe('bulk-upload:active:42:import');
    expect(importClassifierDailyKey(42, new Date('2026-12-07T23:59:59Z'))).toBe(
      'import:classifier:42:2026-12-07',
    );
    expect(importClassifierGlobalKey(new Date('2026-12-07T23:59:59Z'))).toBe(
      'import:classifier:global:2026-12',
    );
    expect(importRunsHourlyKey(42, new Date('2026-12-07T09:30:00Z'))).toBe(
      'import:runs:hourly:42:2026-12-07T09',
    );
    expect(importQuotaKey(pid)).toBe(`import:${pid}`);
    expect(importRunRequestId(pid)).toBe(`import-run-${pid}`);
  });

  it('pins the provisional decisions (Q2 Q5 Q6 Q7 Q8) and §8 limits', () => {
    expect(IMPORT_MAX_ROWS).toBe(50_000);
    expect(UNDO_WINDOW_DAYS).toBe(7);
    expect(ORIGINAL_FILE_RETENTION_DAYS).toBe(30);
    expect(VEX_CHAT_CONFIRM_MAX_ROWS).toBe(500);
    expect(CLASSIFIER_SAMPLE_ROWS).toBe(5);
    expect(IMPORT_LIMITS.maxFilesPerRun).toBe(10);
    expect(IMPORT_LIMITS.maxBytesByFormat.sheet).toBe(25 * 1024 * 1024);
    expect(IMPORT_LIMITS.maxBytesByFormat.pdf).toBe(120 * 1024 * 1024);
    expect(IMPORT_LIMITS.maxBytesByFormat.image).toBe(15 * 1024 * 1024);
    expect(IMPORT_LIMITS.maxBytesPerRun).toBe(150 * 1024 * 1024);
    expect(IMPORT_LIMITS.presignedUploadAboveBytes).toBe(5 * 1024 * 1024);
    expect(IMPORT_LIMITS.maxColumnsPerTable).toBe(200);
    expect(IMPORT_LIMITS.maxSheetsPerWorkbook).toBe(20);
    expect(IMPORT_LIMITS.maxAiPdfPagesPerRun).toBe(50);
    expect(IMPORT_LIMITS.maxAiImagesPerRun).toBe(20);
    expect(IMPORT_LIMITS.analysisTimeoutMs).toBe(10 * 60 * 1000);
    expect(IMPORT_LIMITS.applyTimeoutMs).toBe(60 * 60 * 1000);
    expect(IMPORT_LIMITS.unconfirmedStagingTtlHours).toBe(24);
    expect(IMPORT_LIMITS.maxConcurrentAnalysesPerStore).toBe(2);
    expect(IMPORT_LIMITS.maxConcurrentAppliesPerStore).toBe(1);
    expect(IMPORT_LIMITS.maxNewRunsPerHourPerStore).toBe(20);
    expect(IMPORT_LIMITS.stagingPageSize).toBe(200);
    expect(IMPORT_LIMITS.applyPageSize).toBe(100);
    expect(IMPORT_LIMITS.acceptedExtensions).toEqual(
      expect.arrayContaining([
        'xlsx',
        'csv',
        'docx',
        'json',
        'pdf',
        'heic',
        'zip',
      ]),
    );
  });

  it('registers one legacy flag per importer with the imports.legacy_<type> shape', () => {
    const keys = IMPORT_LEGACY_FLAGS.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    keys.forEach((k) => expect(k).toMatch(/^imports\.legacy_[a-z0-9_]+$/));
    expect(importLegacyFlagKey('products')).toBe('imports.legacy_products');
    const f1 = IMPORT_LEGACY_FLAGS.filter((f) => f.flagPhase === 'F1').map(
      (f) => f.type,
    );
    expect(f1).toEqual(
      expect.arrayContaining([
        'products',
        'customers',
        'employees',
        'inventory_adjustments',
        'customers_ai',
        'memberships_scan',
        'inventory_count_scan',
        'vex_bulk_import',
      ]),
    );
  });

  it('type contracts compose (compile-time check through ts-jest)', async () => {
    const snapshot: ImportJobSnapshot = {
      run_id: 1,
      public_id: 'p',
      store_id: 1,
      organization_id: 1,
      user_id: 1,
      roles: ['owner'],
      permissions: [IMPORT_PERMISSIONS.use],
      request_id: importRunRequestId('p'),
    };
    const item: ImportRunItem = {
      run_id: 1,
      store_id: 1,
      entity: 'products',
      entity_id: 9,
      action: 'updated',
      before: { price: 10 },
      after_hash: 'h',
      receipt: null,
      reverted_at: null,
    };
    const rowResult: BulkImportApplyRowResult = {
      row: 1,
      status: 'created',
      id: 9,
    };
    const handler: ImportTargetHandler = {
      key: 'products',
      entity: 'products',
      defaultUploadType: 'products',
      defaultApplyEndpoint: 'store/bulk-import/products/apply',
      requiredPermission: 'store:products:create',
      movements: ['create', 'update', 'upsert'],
      fields: [
        {
          key: 'sku',
          label: 'SKU',
          type: 'string',
          required: true,
          synonyms: ['codigo'],
        },
      ],
      relations: [
        {
          field: 'category',
          target: 'categories',
          target_field: 'name',
          cardinality: 'many_to_one',
          on_missing: 'ask_create',
        },
      ],
      dependsOn: [],
      matchKeys: [['sku'], ['barcode']],
      dryRun: async () => ({
        rows: [],
        issues: [],
        duplicates: [],
        pending_decisions: [],
      }),
      applyPage: async () => [rowResult],
      validateRows: async (rows) =>
        rows.map((r) => ({
          row_id: r.id,
          status: 'valid',
          action: 'create',
          issues: [],
        })),
      snapshotBefore: async (ids) =>
        Object.fromEntries(ids.map((id) => [id, {}])),
      computeAfterHashes: async (ids) =>
        Object.fromEntries(ids.map((id) => [id, 'hash'])),
      revert: async (): Promise<RevertOutcome> => ({ status: 'reverted' }),
    };
    const extractor: Extractor = {
      key: 'csv',
      formats: ['sheet'],
      canHandle: (file) => file.format === 'sheet',
      extract: async (file) => [
        {
          table_id: `${file.source_id}:0`,
          source_id: file.source_id,
          locator: 'Hoja1',
          headers: ['sku'],
          rows: [['A1']],
          confidence: 1,
        },
      ],
    };
    const event: ImportProgressEvent = {
      type: IMPORT_PROGRESS_EVENT,
      public_id: 'p',
      status: 'applying',
      stage: 'apply',
      percent: 50,
      counts: {
        total: 10,
        processed: 5,
        created: 4,
        updated: 1,
        failed: 0,
        skipped: 0,
      },
    };

    expect(snapshot.request_id).toBe('import-run-p');
    expect(await handler.revert(item)).toEqual({ status: 'reverted' });
    expect(await handler.snapshotBefore([9], ['price'])).toEqual({ 9: {} });
    expect(
      await extractor.extract(
        {
          source_id: 's1',
          file_name: 'a.csv',
          mime: 'text/csv',
          format: 'sheet',
          size_bytes: 3,
          buffer: Buffer.from('sku'),
        },
        { store_id: 1, locale: 'es-CO' },
      ),
    ).toHaveLength(1);
    expect(Object.keys(event)).not.toContain('file_name');
  });
});
