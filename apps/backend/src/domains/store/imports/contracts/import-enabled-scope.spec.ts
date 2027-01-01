import * as canonical from '../../../../../../../libs/shared-types/import-decisions';
import * as screen from '../../../../../../frontend/src/app/shared/constants/import-decisions';
import {
  IMPORT_ENABLED_SCOPE,
  IMPORT_EXISTING_CHOICES,
  IMPORT_EXISTING_MOVEMENTS,
  IMPORT_LIMITS,
  IMPORT_MAX_ROWS,
  importFileExtension,
  importFormatEnabled,
  importFormatOffMessage,
  importMovementEnabled,
} from './import-decisions';
import {
  IMPORT_ARCHIVE_KINDS,
  IMPORT_DEFERRED_KINDS,
  IMPORT_MOVEMENT_KINDS,
  IMPORT_ROW_OUTCOMES,
  IMPORT_TARGET_KEYS,
  IMPORT_TARGET_MOVEMENTS,
  importTargetEnabled,
} from './imports-contract';

/** u6-00 · §16.1 and §18.4: the one gate of the importer, with the values of O2 (u6-29) plus employees and the comparison report (QUI-1471). */
describe('IMPORT_ENABLED_SCOPE (O2 + QUI-1471)', () => {
  it('has the four choices, the undo, «Importar» in inventory adjustments and the comparison report; nothing else', () => {
    expect(IMPORT_ENABLED_SCOPE).toEqual({
      formats: ['xlsx', 'xls', 'csv', 'tsv', 'txt'],
      max_rows: 10_000,
      launch_targets: ['products', 'customers', 'inventory_adjustments'],
      existing_choices: ['keep', 'update', 'replace', 'create_separate'],
      classifier: false,
      free_text: false,
      undo: true,
      large_files: false,
      reconciliation: true,
    });
  });

  it('says the same in the three mirrors: server, screen and libs', () => {
    expect(canonical.IMPORT_ENABLED_SCOPE).toEqual(IMPORT_ENABLED_SCOPE);
    expect(screen.IMPORT_ENABLED_SCOPE).toEqual(IMPORT_ENABLED_SCOPE);
  });

  it('is a subset of what the importer knows', () => {
    IMPORT_ENABLED_SCOPE.formats.forEach((f) => expect(IMPORT_LIMITS.acceptedExtensions).toContain(f));
    IMPORT_ENABLED_SCOPE.launch_targets.forEach((t) => {
      expect(IMPORT_TARGET_KEYS).toContain(t);
      expect(IMPORT_DEFERRED_KINDS).not.toHaveProperty(t);
    });
    IMPORT_ENABLED_SCOPE.existing_choices.forEach((c) => expect(IMPORT_EXISTING_CHOICES).toContain(c));
    // Two different caps: rows read and rows to load.
    expect(IMPORT_ENABLED_SCOPE.max_rows).toBeLessThan(IMPORT_MAX_ROWS);
  });

  it('switches on exactly five targets', () => {
    expect(IMPORT_TARGET_KEYS.filter(importTargetEnabled)).toEqual([
      'suppliers', 'customers', 'employees', 'products', 'inventory_adjustments',
    ]);
  });

  it('keeps every accounting target off until the accounting sign-off (QUI-1471)', () => {
    for (const key of [
      'chart_of_accounts', 'expenses', 'receivables_opening', 'payables_opening', 'opening_balances', 'journal_entries',
      'wallets_opening', 'layaway_opening', 'bank_statement',
    ] as const) {
      expect(importTargetEnabled(key)).toBe(false);
    }
  });

  it('keeps the five targets of O6 off (u6-01b)', () => {
    for (const key of ['locations', 'inventory_batches', 'wallets_opening', 'layaway_opening', 'bookings_opening'] as const) {
      expect(IMPORT_TARGET_KEYS).toContain(key);
      expect(importTargetEnabled(key)).toBe(false);
      expect(IMPORT_ENABLED_SCOPE.launch_targets).not.toContain(key);
    }
  });

  it('lets change what the store has; with only «keep» it only creates', () => {
    IMPORT_EXISTING_MOVEMENTS.forEach((m) => expect(IMPORT_MOVEMENT_KINDS).toContain(m));
    const on = (target: 'products' | 'customers' | 'suppliers' | 'inventory_adjustments', scope = IMPORT_ENABLED_SCOPE) =>
      IMPORT_TARGET_MOVEMENTS[target].filter((m) => importMovementEnabled(m, scope));
    for (const target of ['products', 'customers', 'suppliers', 'inventory_adjustments'] as const) {
      expect(on(target)).toEqual(IMPORT_TARGET_MOVEMENTS[target]);
    }
    const b1 = { ...IMPORT_ENABLED_SCOPE, existing_choices: ['keep'] as const };
    for (const target of ['products', 'customers', 'suppliers'] as const) expect(on(target, b1)).toEqual(['create']);
    expect(on('inventory_adjustments', b1)).toEqual(['initial_stock']);
  });

  it('knows a format by the extension and names the ones that are off', () => {
    expect(importFileExtension('Lista de precios.XLSX')).toBe('xlsx');
    expect(importFileExtension('sin_extension')).toBe('');
    expect(importFormatEnabled('CSV')).toBe(true);
    for (const off of ['pdf', 'png', 'heic', 'json', 'xml', 'zip', 'docx', 'ods', 'ofx', ''])
      expect(importFormatEnabled(off)).toBe(false);
    expect(importFormatOffMessage('pdf')).toBe('Todavía no leemos PDF. Expórtalo a Excel o CSV y súbelo');
    expect(importFormatOffMessage('JPG')).toBe('Todavía no leemos fotos. Expórtalo a Excel o CSV y súbelo');
    expect(importFormatOffMessage('exe')).toBe('Todavía no leemos este tipo de archivo. Expórtalo a Excel o CSV y súbelo');
    // Every accepted extension has its own name.
    IMPORT_LIMITS.acceptedExtensions.forEach((e) => expect(importFormatOffMessage(e)).not.toContain('este tipo'));
  });

  it('lists the historical data of §18.3 and the hidden sheet as data without a module', () => {
    expect(IMPORT_ARCHIVE_KINDS).toEqual(
      expect.arrayContaining([
        'historical_sales', 'purchases_history', 'payments_history', 'credit_notes', 'inventory_movements',
        'cash_sessions', 'lodging_reservations', 'commissions', 'settled_receivables', 'hidden_sheet',
      ]),
    );
    expect(new Set(IMPORT_ARCHIVE_KINDS).size).toBe(IMPORT_ARCHIVE_KINDS.length);
  });

  it('closes the outcomes of a row', () => {
    expect(IMPORT_ROW_OUTCOMES).toEqual([
      'created', 'updated', 'unchanged', 'existing', 'excluded', 'error', 'pending', 'out_of_scope', 'discarded',
    ]);
  });
});
