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
  IMPORT_DEFERRED_KINDS,
  IMPORT_MOVEMENT_KINDS,
  IMPORT_ROW_OUTCOMES,
  IMPORT_TARGET_KEYS,
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_UNSUPPORTED_KINDS,
  importTargetEnabled,
} from './imports-contract';

/** u6-00 · §16.1 and §18.4: the one gate of the importer, with the values of B1. */
describe('IMPORT_ENABLED_SCOPE (B1)', () => {
  it('is born with the values of B1', () => {
    expect(IMPORT_ENABLED_SCOPE).toEqual({
      formats: ['xlsx', 'xls', 'csv', 'tsv', 'txt'],
      max_rows: 10_000,
      launch_targets: ['products', 'customers'],
      existing_choices: ['keep'],
      classifier: false,
      free_text: false,
      undo: false,
    });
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

  it('switches on exactly four targets', () => {
    expect(IMPORT_TARGET_KEYS.filter(importTargetEnabled)).toEqual([
      'suppliers', 'customers', 'products', 'inventory_adjustments',
    ]);
  });

  it('only creates: stock is only the initial stock', () => {
    IMPORT_EXISTING_MOVEMENTS.forEach((m) => expect(IMPORT_MOVEMENT_KINDS).toContain(m));
    const on = (target: 'products' | 'customers' | 'suppliers' | 'inventory_adjustments', scope = IMPORT_ENABLED_SCOPE) =>
      IMPORT_TARGET_MOVEMENTS[target].filter((m) => importMovementEnabled(m, scope));
    expect(on('products')).toEqual(['create']);
    expect(on('customers')).toEqual(['create']);
    expect(on('suppliers')).toEqual(['create']);
    expect(on('inventory_adjustments')).toEqual(['initial_stock']);
    // O2 opens them with its one line.
    const o2 = { ...IMPORT_ENABLED_SCOPE, existing_choices: IMPORT_EXISTING_CHOICES };
    expect(on('products', o2)).toEqual(IMPORT_TARGET_MOVEMENTS.products);
    expect(on('inventory_adjustments', o2)).toEqual(IMPORT_TARGET_MOVEMENTS.inventory_adjustments);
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
    expect(IMPORT_UNSUPPORTED_KINDS).toEqual(
      expect.arrayContaining([
        'historical_sales', 'purchases_history', 'payments_history', 'credit_notes', 'inventory_movements',
        'cash_sessions', 'lodging_reservations', 'commissions', 'settled_receivables', 'hidden_sheet',
      ]),
    );
    expect(new Set(IMPORT_UNSUPPORTED_KINDS).size).toBe(IMPORT_UNSUPPORTED_KINDS.length);
  });

  it('closes the outcomes of a row', () => {
    expect(IMPORT_ROW_OUTCOMES).toEqual([
      'created', 'updated', 'unchanged', 'existing', 'excluded', 'error', 'pending', 'out_of_scope', 'discarded',
    ]);
  });
});
