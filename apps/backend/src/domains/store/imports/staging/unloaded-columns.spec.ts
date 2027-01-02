import { SHOPIFY_2024 } from '../classify/catalog/profiles/shopify.2024';
import { damagedCodeIssues, longNumberOf, withWholeCodes } from './damaged-codes';
import { fieldReadings, foreignMoneyIssues, rowData } from './staging-layout';
import type { StagingColumnMapEntry } from './staging.types';
import { unloadedColumns, unloadedNotices, withOtherPhone } from './unloaded-columns';

/**
 * QUI-1471 · Como dueño que trae su negocio, quiero que lo que mi archivo dice
 * y Vendix no guarda se vea en la fila, para no perder un celular ni descubrir
 * después que un proveedor quedó como cliente.
 */
const entry = (column_index: number, header: string, field: string | null = null, decided_by = 'rule') => ({ column_index, header, field, decided_by }) as unknown as StagingColumnMapEntry;

const said = (target: string, cells: Record<string, string>, data: Record<string, unknown> = {}, decided_by = 'rule') => {
  const headers = Object.keys(cells);
  const unloaded = unloadedColumns(headers.map((header, i) => entry(i, header, null, decided_by)));
  const values = Object.fromEntries(headers.map((header, i) => [String(i), cells[header]]));
  return unloadedNotices({ target, values, unloaded }, data, { cleared: false }).map(({ message }) => message);
};

describe('QUI-1471 · columnas que se reconocen y no tienen dónde guardarse', () => {
  const unloaded = unloadedColumns([entry(0, 'Teléfono 1', 'phone'), entry(1, 'Celular')]);
  const row = (phone: string, celular: string) => ({ target: 'customers', values: { '0': phone, '1': celular }, unloaded });

  it('«Celular» llena el teléfono de la fila que no trae «Teléfono 1», aunque otra sí lo traiga', () => {
    expect(withOtherPhone({ full_name: 'Ana' }, row('', '300 123 4567'), false)).toEqual({ full_name: 'Ana', phone: '+573001234567' });
    expect(unloadedNotices(row('', '300 123 4567'), {}, { cleared: false })).toEqual([{ field: 'phone', code: 'value_from_other_column', message: 'El teléfono lo tomamos de «Celular».', severity: 'warning' }]);
  });

  it('con los dos, queda «Teléfono 1» y la fila dice qué celular no se guarda', () => {
    const both = row('6012345678', '3001234567');
    expect(withOtherPhone({ phone: '+576012345678' }, both, false)).toEqual({ phone: '+576012345678' });
    expect(unloadedNotices(both, {}, { phone: '+576012345678', cleared: false })[0].message).toBe('«Celular» dice «3001234567» y no se guarda: queda el teléfono +576012345678. Cámbialo si prefieres el otro.');
    expect(unloadedNotices(row('3001234567', '300 123 4567'), {}, { phone: '+573001234567', cleared: false })).toEqual([]);
  });

  it('lo que la persona decidió manda: ni la celda que vació ni la columna que dejó por fuera', () => {
    expect(withOtherPhone({}, row('', '3001234567'), true)).toEqual({});
    expect(unloadedNotices(row('', '3001234567'), {}, { cleared: true })).toEqual([]);
    expect(said('customers', { 'Tipo de contacto': 'Proveedor' }, {}, 'user')).toEqual([]);
  });

  it('«Tipo de contacto: Proveedor» se dice en la fila del cliente', () => {
    expect(said('customers', { 'Tipo de contacto': 'Proveedor' })).toEqual(['«Tipo de contacto» dice «Proveedor»: esta tabla se carga en Clientes. Si no va ahí, excluye la fila y súbela en Proveedores.']);
    expect(said('customers', { 'Tipo de contacto': 'Cliente, Proveedor' })).toEqual(['«Tipo de contacto» dice «Cliente, Proveedor»: aquí solo queda en Clientes. Súbela también en Proveedores.']);
    expect(said('suppliers', { 'Tipo de contacto': 'Cliente' })).toHaveLength(1);
    expect(said('customers', { 'Tipo de contacto': 'Cliente' })).toEqual([]);
  });

  it.each([
    ['products', { Estado: 'Inactivo' }, 1],
    ['products', { Estado: 'Activo' }, 0],
    ['products', { Status: 'draft' }, 1],
    ['products', { Published: 'false' }, 1],
    ['products', { Published: '-1' }, 1],
    ['products', { Published: '1' }, 0],
    ['products', { 'Option1 Value': 'Rojo' }, 1],
    ['products', { 'Option1 Value': 'Default Title' }, 0],
    ['products', { 'Variation Name': 'Regular' }, 0],
    ['products', { 'Variant Compare At Price': '60000' }, 1],
    ['products', { 'Tax status': 'taxable' }, 1],
    ['products', { 'Tax status': 'none' }, 0],
    ['products', { Referencia: 'REF-1' }, 0],
    ['customers', { 'Accepts Email Marketing': 'no' }, 1],
    ['customers', { 'Accepts Email Marketing': 'yes' }, 0],
    ['customers', { Estado: 'Antioquia' }, 0],
    ['employees', { Estado: 'Retirado' }, 1],
  ] as const)('%s · %j avisa %i veces', (target, cells, times) => {
    expect(said(target, cells as Record<string, string>)).toHaveLength(times);
  });

  it('«Variant Grams» de Shopify entra como peso en kilos', () => {
    const column = SHOPIFY_2024.sheets[0].columns.find(({ header }) => header === 'Variant Grams');
    expect(rowData({ '0': '200' }, [{ ref: '0', field: column?.field ?? null, header: 'Variant Grams' }], fieldReadings([{ key: 'weight', type: 'number', unit: 'kg' }] as never))).toEqual({ weight: '0.2' });
  });
});

describe('QUI-1471 · un código que Excel dejó en «7,70123E+12»', () => {
  const fields = fieldReadings([{ key: 'barcode', type: 'string' }, { key: 'document_number', type: 'document' }, { key: 'base_price', type: 'money' }] as never);
  const columns = [{ ref: '0', field: 'barcode', header: 'Código de barras' }, { ref: '1', field: 'base_price', header: 'Precio' }];

  it('se lee completo si trae todas las cifras, y si no la fila lo pide', () => {
    expect(longNumberOf('7.701234567890E+12')).toBe('7701234567890');
    expect(longNumberOf('7,70123E+12')).toBeNull();
    expect(longNumberOf('SKU-7.70123E+12')).toBeUndefined();
    expect(withWholeCodes({ '0': '7.701234567890E+12' }, {}, columns, fields).values['0']).toBe('7701234567890');
    const cut = { '0': '7,70123E+12', '1': '1,5E+06' };
    expect(withWholeCodes(cut, {}, columns, fields)).toEqual({ values: { '0': '', '1': '1,5E+06' }, written: { '0': '' } });
    expect(damagedCodeIssues(cut, {}, columns, fields)).toEqual([
      { field: 'barcode', code: 'sheet_error', message: '«Código de barras» dice «7,70123E+12»: Excel recortó el número y le faltan cifras. Escríbelo completo o deja la celda vacía si no lo tienes.', severity: 'error' },
    ]);
  });

  it('un documento dañado no queda con otras cifras; el número que el libro sí guarda se usa', () => {
    const column = [{ ref: '0', field: 'document_number', header: 'NIT' }];
    expect(withWholeCodes({ '0': '90012309' }, { '0': '9,00123E+09' }, column, fields).values['0']).toBe('');
    expect(withWholeCodes({ '0': '9001234567' }, { '0': '9,00123E+09' }, column, fields, ['0']).values['0']).toBe('9001234567');
  });
});

describe('QUI-1471 · precios en otra moneda', () => {
  const fields = fieldReadings([{ key: 'base_price', label: 'Precio', type: 'money', required: false }, { key: 'name', label: 'Nombre', type: 'string', required: false }] as never);
  const columns = [{ ref: '0', field: 'base_price', header: 'Precio' }, { ref: '1', field: 'name', header: 'Nombre' }];
  const found = (price: string, currency = 'COP', written: Record<string, string> = {}) =>
    foreignMoneyIssues({ '0': price, '1': 'Cable USD 3.0' }, written, columns, fields, currency).map(({ message, severity }) => [severity, message]);

  it('«US$ 25.50» no entra como $25,50 pesos: la fila pide el valor en pesos', () => {
    const says = [['error', '«Precio» dice «US$ 25.50», en dólares, y tu tienda maneja pesos. Escribe el valor en pesos.']];
    expect(found('US$ 25.50')).toEqual(says);
    expect(found('25.5', 'COP', { '0': 'US$ 25.50' })).toEqual(says);
    expect(found('25 EUR')).toHaveLength(1);
  });

  it.each([['$ 25.500'], ['COP 25.500'], ['25500']])('«%s» es de la tienda', (price) => expect(found(price)).toEqual([]));
  it('una tienda en dólares recibe dólares', () => expect(found('US$ 25.50', 'USD')).toEqual([]));
});
