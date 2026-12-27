import type { ImportExistingVerdict } from './import-existing.types';
import { applyExistingChoice, chosenValue, choicesFor, importDefaultMovement, mappedFields, sameChanges, shownFieldChanges, type ImportShownStock } from './import-existing-choice';
import { decideHomonyms, existingVerdict, possibleVerdict } from './import-existing.core';

/**
 * u6-17 · qué hace la persona con cada repetido (odd/tasks/importador-universal.md §18.4.3).
 *
 * Como dueño que vuelve a subir su lista, quiero elegir si actualizo,
 * reemplazo, creo aparte o dejo como está cada repetido.
 */
type Skip = Extract<ImportExistingVerdict, { kind: 'skip' }>;
const ALL = ['keep', 'update', 'replace', 'create_separate'] as const;
const sku = { by: 'sku' as const, field: 'sku', value: 'CAFE-1' };
const verdict = (record: { here?: boolean; active?: boolean; undone?: boolean } = {}, through?: 'product_row') =>
  existingVerdict(sku, { id: 7, here: true, active: true, ...record }, through) as Skip;

describe('applyExistingChoice', () => {
  it('«Dejar como está» es lo de siempre: no se carga', () => {
    expect(applyExistingChoice(verdict(), 'keep')).toMatchObject({ action: 'skip', existing_id: 7, issue: { message: verdict().issue.message } });
  });

  it('«Actualizar» y «Reemplazar» cambian ese registro, y el motivo no dice que no se carga', () => {
    for (const choice of ['update', 'replace'] as const) {
      const out = applyExistingChoice(verdict(), choice);
      expect(out).toMatchObject({ action: 'update', matched_by: 'sku', existing_id: 7 });
      expect(out.issue.message).toContain('mismo SKU CAFE-1');
      expect(out.issue.message).not.toContain('No se carga');
    }
  });

  it('«Crear aparte» con la llave en uso la pide cambiar, y dice cuándo es de otra fila del producto', () => {
    expect(applyExistingChoice(verdict(), 'create_separate')).toMatchObject({ action: 'error', issue: { field: 'sku', code: 'separate_key_in_use', severity: 'error' } });
    expect(applyExistingChoice(verdict({}, 'product_row'), 'create_separate').issue.message).toContain('otra fila de este mismo producto');
  });

  it('«Posible repetido»: es el mismo, o aparte con un documento propio', () => {
    const possible = possibleVerdict('cliente', 'first_name', 'Ana', { id: 3 }) as Skip;
    expect(applyExistingChoice(possible, 'update')).toMatchObject({ action: 'update', matched_by: 'name', existing_id: 3 });
    expect(applyExistingChoice(possible, 'create_separate')).toMatchObject({ action: 'error', issue: { field: 'document_number', code: 'separate_key_required' } });
  });

  it('la misma persona dos veces en el archivo no tiene registro que cambiar', () => {
    const row = (id: number) => ({ id, row_ref: `1:s:${id}`, row_number: id, names: ['ana'], phone: '300', strong: false, table_id: 1n, sheet: null });
    const twin = decideHomonyms([row(1), row(2)]).get(2) as Skip;
    expect(applyExistingChoice(twin, 'update').action).toBe('skip');
    expect(applyExistingChoice(twin, 'create_separate').action).toBe('error');
  });

  it('lo que archivó una persona no se toca; lo que archivó un deshacer se reactiva y lo dice', () => {
    const person = applyExistingChoice(verdict({ active: false }), 'update');
    expect(person.action).toBe('skip');
    expect(person.issue.message).toContain('actívalo primero');
    const undone = applyExistingChoice(verdict({ active: false, undone: true }), 'replace');
    expect(undone.action).toBe('update');
    expect(undone.issue.message).toContain('Se reactiva');
  });

  it('cliente de otra tienda: solo se vincula, y el motivo no dice nada de esa persona', () => {
    const away = verdict({ here: false });
    expect(applyExistingChoice(away, 'update')).toMatchObject({ action: 'update', matched_by: 'other_store', existing_id: null });
    expect(applyExistingChoice(away, 'replace').action).toBe('skip');
    expect(applyExistingChoice(away, 'create_separate').action).toBe('error');
    for (const choice of ALL) expect(JSON.stringify(applyExistingChoice(away, choice))).not.toContain('CAFE-1');
  });
});

describe('choicesFor', () => {
  it('ofrece solo lo que vale para la fila y lo que esta fase enciende', () => {
    expect(choicesFor({ matched_by: null }, ALL)).toEqual([]);
    expect(choicesFor({ matched_by: 'sku', existing_id: 7 }, ALL)).toEqual([...ALL]);
    expect(choicesFor({ matched_by: 'other_store' }, ALL)).toEqual(['keep', 'update', 'create_separate']);
    expect(choicesFor({ matched_by: 'name', existing_id: null }, ALL)).toEqual(['keep', 'create_separate']);
    expect(choicesFor({ matched_by: 'sku', existing_id: 7 }, ['keep'])).toEqual(['keep']);
    expect(choicesFor({ matched_by: 'sku', existing_id: 7 })).toEqual([...ALL]);
  });
});

describe('chosenValue', () => {
  const scope = { mapped: mappedFields([{ field: 'phone' }, { field: 'name' }, { field: null }, null]) };
  const value = (choice: 'update' | 'replace', field: string, cell?: unknown, required = false) => chosenValue({ choice, data: { [field]: cell } }, field, scope, { required });

  it('una celda vacía solo limpia con «Reemplazar», nunca un obligatorio ni una columna que el archivo no trae', () => {
    for (const empty of ['', '  ', null, undefined]) {
      expect(value('update', 'phone', empty)).toBeUndefined();
      expect(value('replace', 'phone', empty)).toBeNull();
      expect(value('replace', 'name', empty, true)).toBeUndefined();
      expect(value('replace', 'email', empty)).toBeUndefined();
    }
    expect(value('update', 'phone', '300')).toBe('300');
    expect(value('update', 'phone', 0)).toBe(0);
  });
});

describe('lo que mostró la vista previa', () => {
  it('se compara sin importar el orden; un antes distinto ya no es lo mismo', () => {
    const [a, b] = [{ field: 'name', before: 'A', after: 'B' }, { field: 'phone', before: null, after: '1' }];
    expect(sameChanges([a, b], [b, a])).toBe(true);
    expect(sameChanges([a, b], [a])).toBe(false);
    expect(sameChanges([a], [{ ...a, before: 'Z' }])).toBe(false);
  });

  it('el conteo se ve como cambio de alto impacto, con su bodega', () => {
    const stock: ImportShownStock = { sku: 'A', product_id: 1, variant_id: null, location_id: 1, location: 'Principal', before: 4, after: 9 };
    expect(shownFieldChanges({ changes: [], stock })).toEqual([{ field: 'stock_quantity', before: '4', after: '9', high_impact: true, location: 'Principal' }]);
  });
});

describe('importDefaultMovement (u6-29)', () => {
  const ALL_MOVEMENTS = ['create', 'update', 'upsert'] as const;

  it('donde se elige cada repetido, la tabla que nadie decidió solo crea', () => {
    for (const target of ['products', 'customers', 'suppliers']) expect(importDefaultMovement(target, ALL_MOVEMENTS)).toBe('create');
  });

  it('los demás módulos siguen igual', () => {
    expect(importDefaultMovement('employees', ALL_MOVEMENTS)).toBe('upsert');
    expect(importDefaultMovement('price_tier_overrides', ['create', 'update'])).toBe('create');
    expect(importDefaultMovement('chart_of_accounts', ['chart_upsert'])).toBe('chart_upsert');
    expect(importDefaultMovement('products', [])).toBeUndefined();
  });
});
