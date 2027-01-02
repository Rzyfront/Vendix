import { computeNitDv } from '@common/utils/nit.util';
import {
  changeOf,
  decideHomonyms,
  decideProductGroup,
  decideRow,
  documentForms,
  nameKey,
  phoneKey,
  sameDocument,
  type ExistingCandidate,
  type ExistingKey,
  type HomonymRow,
} from './import-existing.core';

/**
 * u6-20 · reglas de los repetidos (odd/tasks/importador-universal.md §18.4.1).
 *
 * Como dueño de una tienda, quiero que el importador me diga qué ya tengo y
 * por qué, para subir mi lista completa sin duplicar ni cambiar nada.
 */

const record = (id: number, extra: Partial<ExistingCandidate> = {}): ExistingCandidate => ({ id, label: `R${id}`, here: true, active: true, ...extra });
const key = (by: ExistingKey['by'], value: string, ...candidates: ExistingCandidate[]): ExistingKey => ({ by, field: by, value, candidates });

describe('comparable values', () => {
  it('a phone is the same with or without the country code, separators or spaces', () => {
    for (const phone of ['+57 300 123 4567', '573001234567', '300-123-4567', '0057 300 1234567']) expect(phoneKey(phone)).toBe('3001234567');
    expect(phoneKey('6012345678')).toBe('6012345678');
    expect(phoneKey('sin teléfono')).toBeNull();
  });

  it('a name is compared without accents, capitals nor double spaces; «ñ» is another letter', () => {
    expect(nameKey('  JOSÉ   Pérez ')).toBe(nameKey('jose perez'));
    expect(nameKey('Peña')).not.toBe(nameKey('Pena'));
    expect(nameKey('Pen\u0303a')).toBe(nameKey('Peña'));
    expect(nameKey('   ')).toBeNull();
  });

  it('a NIT is the same with its verification digit, without it or glued; a cédula never loses a digit', () => {
    const bare = { number: '900123456', type: null };
    const dv = computeNitDv('900123456');
    for (const number of [`900.123.456-${dv}`, `900123456${dv}`, '900 123 456']) {
      expect(sameDocument(bare, { number, type: 'NIT' })).toBe(true);
      expect(sameDocument({ number, type: null }, { number: '900123456', type: 'NIT' })).toBe(true);
    }
    expect(documentForms({ number: '1118860776', type: 'CC' })).toEqual(['1118860776', `1118860776${computeNitDv('1118860776')}`]);
    expect(documentForms({ number: 'AB-1', type: 'CE' })).toEqual(['ab1']);
    expect(sameDocument({ number: '123', type: 'CC' }, { number: '123', type: 'CE' })).toBe(false);
    expect(sameDocument({ number: null, type: null }, { number: null, type: null })).toBe(false);
  });
});

describe('NIT of a natural person', () => {
  const id = '79123456';
  const dv = computeNitDv(id);
  const wrong = String((Number(dv) + 1) % 10);
  const same = (a: [string, string | null], b: [string, string | null]) => {
    const [x, y] = [a, b].map(([number, type]) => ({ number, type }));
    expect(sameDocument(x, y)).toBe(sameDocument(y, x));
    return sameDocument(x, y);
  };

  it('is its cédula plus the digit: same document with either type, or none', () => {
    for (const type of ['NIT', 'CC', null]) {
      expect(same([`79.123.456-${dv}`, type], [id, null])).toBe(true);
      expect(same([`79.123.456-${dv}`, type], [id, 'CC'])).toBe(true);
      expect(same([id, type], [id, 'NIT'])).toBe(true);
    }
    expect(same([`${id}${dv}`, 'NIT'], [id, 'CC'])).toBe(true);
    expect(same([`${id}${dv}`, 'NIT'], [id, null])).toBe(true);
  });

  it('a number with no hyphen nor type, or of a cédula, never loses its last digit', () => {
    expect(same([`${id}${dv}`, null], [id, null])).toBe(false);
    expect(same([`${id}${dv}`, 'CC'], [id, 'NIT'])).toBe(false);
    expect(same([`${id}-${wrong}`, 'CC'], [id, 'CC'])).toBe(false);
    expect(same([`${id}${wrong}`, 'NIT'], [id, 'CC'])).toBe(false);
    expect(same([id, 'CE'], [id, 'NIT'])).toBe(false);
  });
});

describe('decideRow', () => {
  const base = { noun: 'cliente' as const, name: { field: 'first_name', value: 'María' } };

  it('same key: «Ya existe», with the reason', () => {
    expect(decideRow({ ...base, keys: [key('document', '123', record(7))], homonyms: [] })).toMatchObject({
      kind: 'skip',
      matched_by: 'document',
      existing_id: 7,
      issue: { code: 'already_exists', message: expect.stringContaining('mismo documento 123'), match: { by: 'document', value: '123' } },
    });
  });

  it('an archived record also exists, and the reason says it is archived', () => {
    const verdict = decideRow({ ...base, keys: [key('email', 'a@b.co', record(7, { active: false }))], homonyms: [] });
    expect(verdict).toMatchObject({ kind: 'skip', existing_id: 7 });
    expect(verdict!.issue.message).toContain('está archivado');
  });

  it('a customer of another store says nothing of it', () => {
    const verdict = decideRow({ ...base, keys: [key('document', '123', record(7, { here: false }))], homonyms: [] });
    expect(verdict).toMatchObject({ kind: 'skip', matched_by: 'other_store', existing_id: null });
    expect(JSON.stringify(verdict)).not.toMatch(/123|R7/);
    expect(verdict!.issue).toMatchObject({ match: { by: 'document', other_store: true } });
  });

  it('two keys of two records: row error; two keys of one record: «Ya existe»', () => {
    expect(decideRow({ ...base, keys: [key('document', '1', record(1)), key('email', 'x', record(2))], homonyms: [] })).toMatchObject({
      kind: 'error',
      issue: { code: 'match_conflict', severity: 'error' },
    });
    expect(decideRow({ ...base, keys: [key('document', '1', record(1)), key('email', 'x', record(2), record(1))], homonyms: [] })).toMatchObject({ existing_id: 1 });
  });

  it('same name: possible without a key of its own, created with a notice when its key is new', () => {
    expect(decideRow({ ...base, keys: [], homonyms: [record(3)] })).toMatchObject({ kind: 'skip', matched_by: 'name', existing_id: 3, issue: { code: 'possible_duplicate' } });
    expect(decideRow({ ...base, keys: [key('email', 'nuevo@x.co')], homonyms: [record(3)] })).toMatchObject({ kind: 'warning', issue: { code: 'same_name_exists' } });
    expect(decideRow({ ...base, keys: [], homonyms: [] })).toBeNull();
  });
});

describe('decideProductGroup', () => {
  const row = (id: number, ...keys: ExistingKey[]) => ({ id, keys });
  const none = { name: null, homonyms: [] };
  const kinds = (verdicts: ReturnType<typeof decideProductGroup>) => Object.fromEntries([...verdicts].map(([id, v]) => [id, v.kind]));

  it('a new variant of a product that exists counts as «Ya existe»', () => {
    const out = decideProductGroup({ ...none, rows: [row(1, key('sku', 'P', record(9))), row(2, key('sku', 'P-XL'))] });
    expect(kinds(out)).toEqual({ 1: 'skip', 2: 'skip' });
    expect(out.get(2)).toMatchObject({ existing_id: 9, issue: { message: expect.stringContaining('variante de un producto que ya tienes') } });
  });

  it('a variant that exists takes its whole product; variants of two products are an error', () => {
    expect(kinds(decideProductGroup({ ...none, rows: [row(1, key('sku', 'NEW')), row(2, key('barcode', '1', record(9)))] }))).toEqual({ 1: 'skip', 2: 'skip' });
    const [head] = decideProductGroup({ ...none, rows: [row(1, key('sku', 'NEW')), row(2, key('barcode', '1', record(9)))] }).values();
    expect(head.issue.message).toBe('Ya existe: otra fila de este mismo producto ya está en tu tienda (mismo código de barras 1). No se carga y el registro queda igual.');
    expect(
      kinds(decideProductGroup({ ...none, rows: [row(1, key('sku', 'NEW')), row(2, key('sku', 'A', record(1))), row(3, key('sku', 'B', record(2)))] })),
    ).toEqual({ 1: 'error', 2: 'skip', 3: 'skip' });
    expect(kinds(decideProductGroup({ ...none, rows: [row(1, key('sku', 'P', record(1))), row(2, key('sku', 'B', record(2)))] }))).toEqual({ 1: 'skip', 2: 'error' });
  });

  it('only a variant matches and its two keys are of two products: the whole group is an error, never the product without it', () => {
    const crossed = row(2, key('sku', 'A', record(1)), key('barcode', '7', record(2)));
    expect(kinds(decideProductGroup({ ...none, rows: [row(1, key('sku', 'NEW')), crossed, row(3, key('sku', 'NEW-L'))] }))).toEqual({ 1: 'error', 2: 'error', 3: 'error' });
    expect(kinds(decideProductGroup({ ...none, rows: [row(1), crossed] }))).toEqual({ 1: 'error', 2: 'error' });
  });

  it('nothing matches: nothing to say; same name without a key: the whole product is possible', () => {
    expect(decideProductGroup({ ...none, rows: [row(1, key('sku', 'A')), row(2, key('sku', 'B'))] }).size).toBe(0);
    const out = decideProductGroup({ rows: [row(1), row(2)], name: { field: 'name', value: 'Camisa' }, homonyms: [record(4)] });
    expect([...out.values()].map((v) => v.kind === 'skip' && v.matched_by)).toEqual(['name', 'name']);
  });
});

describe('decideHomonyms', () => {
  const maria = (n: number, phone: string | null, strong = false, names = ['maria']): HomonymRow => ({ id: n, row_ref: `1:s:${n}`, row_number: n, names, phone, strong, table_id: 1n, sheet: null });

  it('another phone: both are created, with a notice; same or missing: possible duplicate of the first', () => {
    expect(decideHomonyms([maria(1, '300'), maria(2, '301')]).get(2)).toMatchObject({ kind: 'warning', issue: { code: 'same_name_in_file' } });
    for (const phone of ['300', null]) {
      expect(decideHomonyms([maria(2, phone), maria(1, '300')]).get(2)).toMatchObject({
        kind: 'skip',
        matched_by: 'name',
        existing_id: null,
        issue: { match: { by: 'name', same_file_row: '1:s:1' } },
      });
    }
  });

  it('the sheets of a file go in their order, and the reason names the other sheet', () => {
    const second: HomonymRow = { ...maria(1, '300'), id: 9, row_ref: '1:s2:1', table_id: 2n, sheet: 'Clientes 2' };
    const out = decideHomonyms([second, { ...maria(5, '300'), sheet: 'Clientes 1' }]);
    expect([...out.keys()]).toEqual([9]);
    expect(out.get(9)).toMatchObject({ issue: { message: expect.stringContaining('la fila 5 de «Clientes 1»'), match: { same_file_row: '1:s:5' } } });
  });

  it('across files, the reason names the other file', () => {
    const first: HomonymRow = { ...maria(5, '300'), sheet: 'Clientes', file: 'sede_norte.xlsx' };
    const second: HomonymRow = { ...maria(1, '300'), id: 9, row_ref: '2:s1:1', table_id: 2n, sheet: 'Clientes', file: 'sede_sur.xlsx' };
    const out = decideHomonyms([second, first]);
    expect([...out.keys()]).toEqual([9]);
    expect(out.get(9)).toMatchObject({ issue: { message: expect.stringContaining('fila 5 del archivo «sede_norte.xlsx», hoja «Clientes»') } });
  });

  it('only counts previous rows that are created, and a row with its own key is always created', () => {
    const out = decideHomonyms([maria(1, '300'), maria(2, null), maria(3, '301'), maria(4, '301'), maria(5, null, true)]);
    expect([2, 3, 4, 5].map((n) => out.get(n)?.kind)).toEqual(['skip', 'warning', 'skip', undefined]);
    expect(out.get(4)).toMatchObject({ issue: { match: { same_file_row: '1:s:3' } } });
  });
});

describe('changeOf', () => {
  it('an empty cell changes nothing; numbers, phones and lists are compared by what they mean', () => {
    expect(changeOf('name', 'A', '')).toEqual([]);
    expect(changeOf('base_price', '1000.00', 1000, 'number')).toEqual([]);
    expect(changeOf('base_price', '1000.00', 1500, 'number')).toEqual([{ field: 'base_price', before: '1000', after: '1500' }]);
    expect(changeOf('phone', '3001234567', '+57 300 123 4567', 'phone')).toEqual([]);
    expect(changeOf('category_names', ['Ropa', 'Hogar'], 'hogar, ROPA', 'list')).toEqual([]);
    expect(changeOf('barcode', null, '770')).toEqual([{ field: 'barcode', before: null, after: '770' }]);
  });

  it('«Reemplazar»: la celda vacía limpia el dato, y uno que ya estaba vacío no cambia', () => {
    expect(changeOf('phone', '3001234567', null, 'phone', true)).toEqual([{ field: 'phone', before: '3001234567', after: null }]);
    expect(changeOf('phone', null, null, 'phone', true)).toEqual([]);
  });
});
