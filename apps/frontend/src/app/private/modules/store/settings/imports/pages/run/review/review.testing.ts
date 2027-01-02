import { type Provider, signal } from '@angular/core';

import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { IMPORT_ENABLED_SCOPE, IMPORT_EXISTING_CHOICES } from '../../../../../../../../shared/constants/import-decisions';
import type { ImportDecisionView } from '../../../../../../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../../../../../../shared/pipes/currency';
import { importThousands } from '../../../constants/copy/common';
import type {
  ImportReviewColumns,
  ImportReviewRow,
  ImportReviewTable,
  ImportReviewView,
  ImportRowErrorGroup,
  ImportRowsPage,
} from '../../../services/review.api';
import { importRunViewFixture, importSourceFixture } from '../../../state/import-run.testing';

/** Data and stand-ins for the specs of «Revisar». Only spec files import it; it never reaches a bundle. */

/** Reads `permissions` on every question, so a case may change it before opening the screen. */
export const importAuthStub = (permissions: () => readonly string[]): Provider => ({
  provide: AuthFacade,
  useValue: { isOwner: () => false, hasPermission: (name: string) => permissions().includes(name) },
});

/** What the shell and «Revisar» read from the session and the settings of the store. */
export const importReviewProviders = (
  permissions: () => readonly string[] = () => ['store:imports:use'],
): Provider[] => [
  importAuthStub(permissions),
  { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
  {
    provide: CurrencyFormatService,
    useValue: {
      currencySymbol: signal('$'),
      currencyPosition: signal('before'),
      currencyFormatStyle: signal('dot_comma'),
      currencyDecimals: signal(0),
      loadCurrency: () => Promise.resolve(),
      format: (value: string | number) => '$' + importThousands(Number(value)),
    },
  },
];

/** The phase that lets choose what to do with the repeated rows (u6-29), only for the cases of a `describe`. */
export function useImportChoices(): void {
  const scope = IMPORT_ENABLED_SCOPE as { existing_choices: readonly string[] };
  const before = scope.existing_choices;
  beforeEach(() => (scope.existing_choices = [...IMPORT_EXISTING_CHOICES]));
  afterEach(() => (scope.existing_choices = before));
}

/** A row that repeats a product by its SKU, still without choosing. */
export const importRepeatedFixture = (n: number, patch: Partial<ImportReviewRow> = {}): ImportReviewRow =>
  importRowFixture(n, {
    action: 'skip',
    status: 'warning',
    match: { by: 'sku', value: `SKU-${n}`, existing_id: 100 + n, label: `Producto ${n}` },
    issues: [{ field: 'sku', code: 'existing_record', message: `Ya existe: mismo SKU SKU-${n}. No se carga y el registro queda igual.`, severity: 'warning' }],
    existing_choice: 'keep',
    existing_choices: [...IMPORT_EXISTING_CHOICES],
    changes: [{ field: 'base_price', before: '900', after: '1000' }],
    ...patch,
  });

export const importCountsFixture = (patch: Partial<ImportReviewTable['counts']>): ImportReviewTable['counts'] => ({
  total: 0,
  create: 0,
  update: 0,
  skip: 0,
  error: 0,
  warning: 0,
  excluded: 0,
  ...patch,
});

export const importTableFixture = (patch: Partial<ImportReviewTable> = {}): ImportReviewTable => ({
  table_id: '10',
  source_id: 1,
  locator: 'Productos',
  target: 'products',
  movement: 'create',
  source_system: null,
  decided_by: 'rule',
  extracted_by: 'sheet',
  layout: 'grid',
  counts: importCountsFixture({ total: 3, create: 3 }),
  existing: { existing: 0, possible: 0, other_store: 0 },
  notices: [],
  ...patch,
});

export const importReviewFixture = (patch: Partial<ImportReviewView> = {}): ImportReviewView => ({
  ...importRunViewFixture({
    status: 'ready',
    revision: 5,
    can_confirm: true,
    can_extend: false,
    expires_at: '2099-12-09T20:40:00.000Z',
  }),
  sources: [importSourceFixture()],
  tables: [importTableFixture()],
  decisions: [],
  missing_permissions: [],
  ...patch,
});

export const importColumnsFixture = (patch: Partial<ImportReviewColumns> = {}): ImportReviewColumns => ({
  table_id: '10',
  revision: 5,
  columns: [
    { column: '0', header: 'Producto', samples: ['Camisa Azul', 'Camisa Roja'], field: 'name', decided_by: 'rule' },
    { column: '1', header: 'Código', samples: ['CA-1', 'CR-1'], field: 'sku', decided_by: 'rule' },
    { column: '2', header: 'Valor', samples: ['45.000'], field: 'base_price', decided_by: 'rule' },
  ],
  derived_columns: [],
  required_missing: [],
  fields: [
    { key: 'name', label: 'Nombre', required: true },
    { key: 'sku', label: 'SKU', required: true },
    { key: 'base_price', label: 'Precio', required: false },
    { key: 'barcode', label: 'Código de barras', required: false },
  ],
  ...patch,
});

export const importRowFixture = (n: number, patch: Partial<ImportReviewRow> = {}): ImportReviewRow => ({
  row_ref: `Productos!${n}`,
  row_number: n,
  row_version: 1,
  action: 'create',
  status: 'valid',
  excluded: false,
  edited: false,
  cells: [
    { column: '0', value: `Producto ${n}` },
    { column: '1', value: `SKU-${n}` },
    { column: '2', value: '1000' },
  ],
  issues: [],
  ...patch,
});

/** The reasons as the server counts them; `counts`: by field, the rows of the other pages too. */
export function importErrorGroupsFixture(rows: readonly ImportReviewRow[], counts: Readonly<Record<string, number>> = {}): ImportRowErrorGroup[] {
  const groups = new Map<string, ImportRowErrorGroup>();
  for (const row of rows) {
    for (const issue of row.issues.filter(({ severity }) => severity === 'error')) {
      const apart = issue.code === 'account_missing';
      const field = issue.field ?? null;
      const key = [issue.code, field, apart ? issue.message : ''].join('|');
      const known = groups.get(key);
      if (known) known.count += 1;
      else groups.set(key, { code: issue.code, field, message: issue.message, count: 1, ...(apart ? { cells: row.cells } : {}) });
    }
  }
  return [...groups.values()].map((group) => ({ ...group, count: counts[group.field ?? ''] ?? group.count }));
}

export const importRowsFixture = (rows: ImportReviewRow[], patch: Partial<ImportRowsPage> = {}): ImportRowsPage => ({
  table_id: '10',
  revision: 5,
  page: 1,
  page_size: 50,
  total: rows.length,
  rows,
  error_groups: importErrorGroupsFixture(rows),
  ...patch,
});

export const importDecisionFixture = (patch: Partial<ImportDecisionView> = {}): ImportDecisionView => ({
  id: '90',
  kind: 'duplicate',
  table_id: '10',
  column: null,
  impact: 'low',
  status: 'open',
  chosen: null,
  chosen_by: null,
  suggested: null,
  suggested_by: null,
  options: [
    { value: 'keep_last', label: 'Quedarme con la última' },
    { value: 'keep_first', label: 'Quedarme con la primera' },
  ],
  requires_typed_confirmation: false,
  ...patch,
});

/**
 * The page of the test with the size of a screen: it lives in an iframe, so its
 * media queries and positions are the ones a person has. The page of Karma also
 * links the raw styles of other screens (one of them makes `.block` scroll),
 * which the app never does: they stay off meanwhile.
 */
export async function onImportScreen(width: number, height: number, run: () => void | Promise<void>): Promise<void> {
  const frame = window.frameElement as HTMLElement | null;
  if (!frame) throw new Error('This case measures the screen: it needs the iframe of Karma');
  const before = frame.getAttribute('style');
  const painted = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));
  const foreign = Array.from(document.styleSheets).filter((sheet) => sheet.href && !/\/styles[^/]*\.css/.test(sheet.href) && !sheet.disabled);
  foreign.forEach((sheet) => (sheet.disabled = true));
  frame.style.width = `${width}px`;
  frame.style.height = `${height}px`;
  frame.style.border = '0';
  frame.style.maxWidth = 'none';
  await painted();
  expect(window.innerWidth).withContext('width of the screen').toBe(width);
  try {
    await run();
  } finally {
    foreign.forEach((sheet) => (sheet.disabled = false));
    frame.setAttribute('style', before ?? '');
    await painted();
  }
}
