import { saysRate, taxNames, taxReader, type NamedTax } from './products-tax-names';

/**
 * QUI-1471 · Como dueño que trae sus productos de Siigo Pyme, quiero que «19»
 * en «Porcentaje IVA» quede como el IVA de mi tienda, para no vender sin
 * impuesto ni corregir fila por fila.
 */
const tax = (id: number, name: string, rate: number, tax_type = 'iva', store_id: number | null = 7): NamedTax => ({ id, name, store_id, tax_type, tax_rates: [{ rate: String(rate) }] });
const STORE = [tax(1, 'IVA 19%', 0.19), tax(2, 'IVA 5%', 0.05), tax(3, 'Impoconsumo 8%', 0.08, 'inc'), tax(4, 'Ventas', 0.19, 'iva', null)];

describe('QUI-1471 · el impuesto escrito como tarifa', () => {
  const read = taxReader(STORE);

  it.each([['19', 1], ['19%', 1], ['19,00', 1], ['19.00 %', 1], ['0,19', 1], ['0.19', 1], ['IVA 19', 1], ['19% IVA', 1], ['IVA 19%', 1], ['5', 2], ['INC 8%', 3], ['ventas', 4]])('«%s» es un impuesto de la tienda y no avisa', (written, id) => {
    expect(taxNames(written)).toEqual([written]);
    expect(read(written)).toEqual({ tax: expect.objectContaining({ id }) });
  });

  it('avisa cuando la tarifa es de un impuesto que no es IVA', () => {
    expect(read('8')).toEqual({ tax: expect.objectContaining({ id: 3 }), notice: 'El archivo dice «8»: se usa el impuesto «Impoconsumo 8%» de tu tienda. Cámbialo si es otro.' });
    expect(read('IVA 8%').error).toBe('Tu tienda no tiene un impuesto del 8 %: créalo en Impuestos o escribe el nombre del que va.');
  });

  it('pregunta cuando no hay ninguno o hay varios con esa tarifa', () => {
    expect(read('16').error).toBe('Tu tienda no tiene un impuesto del 16 %: créalo en Impuestos o escribe el nombre del que va.');
    expect(taxReader([...STORE, tax(9, 'IVA licores', 0.19)])('19%').tax).toBeNull();
    expect(taxReader([tax(8, 'General', 0.19), tax(9, 'IVA licores', 0.19)])('19%')).toEqual({ tax: null, error: 'Tu tienda tiene varios impuestos del 19 %: «General», «IVA licores». Escribe el nombre del que va.' });
    expect(read('Estampilla').error).toBe('El impuesto «Estampilla» no existe en la tienda: créalo en Impuestos o corrige el nombre.');
  });

  it('«0 %» nunca frena la fila: dice con qué queda', () => {
    expect(read('0')).toEqual({ tax: null, notice: 'El archivo dice «0» de impuesto: un producto nuevo entra sin impuesto y uno que ya tienes conserva el suyo.' });
    expect(taxReader([...STORE, tax(5, 'IVA 0%', 0)])('0%')).toEqual({ tax: expect.objectContaining({ id: 5 }), notice: 'El archivo dice «0%»: se usa «IVA 0%». Si el producto está excluido de IVA, cámbialo.' });
  });

  it('varios impuestos siguen separados por coma', () => {
    expect(taxNames('IVA 19%, Impoconsumo 8%')).toEqual(['IVA 19%', 'Impoconsumo 8%']);
    expect(taxNames('')).toEqual([]);
    expect([saysRate('19'), saysRate('Ventas')]).toEqual([true, false]);
  });
});
