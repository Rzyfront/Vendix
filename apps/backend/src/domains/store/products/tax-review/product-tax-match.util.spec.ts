import { matchTaxCategory } from './product-tax-match.util';
import { officialTable } from '../../../../testing/product-tax.test-helper';

/** Se empareja contra la tabla real de QUI-1208, no contra una de juguete. */
describe('matchTaxCategory (QUI-1209)', () => {
  const table = officialTable();
  const match = (name: string, product_type = 'physical') =>
    matchTaxCategory({ name, product_type }, table);

  it('la tabla de la migración se lee completa', () => {
    expect(table).toHaveLength(63);
    expect(table.every((row) => row.tax)).toBe(true);
  });

  it.each([
    ['Queso campesino 500 g', 'QUESO_FRESCO'],
    ['Leche entera Alpina 1L', 'LECHE'],
    ['Huevos de gallina x30', 'HUEVOS'],
  ])('%s: confianza alta', (name, code) => {
    const found = match(name);
    expect(found?.suggestion.category.code).toBe(code);
    expect(found?.confidence).toBe('alta');
  });

  it('ignora tildes, mayúsculas y plurales', () => {
    expect(match('QUESOS CAMPESINOS')?.suggestion.category.code).toBe(
      'QUESO_FRESCO',
    );
  });

  it.each(['Leche condensada', 'Helado de leche', 'Crema de leche'])(
    '%s no se da por leche: nunca queda con confianza suficiente',
    (name) => {
      expect(['baja', undefined]).toContain(match(name)?.confidence);
    },
  );

  it('un servicio nunca recibe la categoría de un artículo', () => {
    expect(match('Leche entera', 'service')).toBeNull();
  });

  it('un nombre que la tabla no conoce no se inventa', () => {
    expect(match('Zxqwv 3000')).toBeNull();
    expect(match('')).toBeNull();
  });
});
