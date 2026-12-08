/**
 * QUI-1199 (E-P7, D12) · Contrato de las variables que declara cada provider.
 *
 * Antes el nombre visible no era la ruta que lee el compilador
 * (`{{order.order_number}}` mostraba lo que en realidad es `document.number`):
 * copiar el nombre del catálogo en una plantilla personalizada imprimía vacío.
 * Ahora, en los 17 formatos, el nombre visible es la ruta real y esa ruta
 * existe en el catálogo único del formato.
 */
import { print_format_type_enum } from '@prisma/client';
import { allPrintFormatProviders } from '../../../../../testing/print-format-providers';
import { buildPrintVariableCatalog } from '../../../templates/variables/print-variables.catalog';
import { findInvalidPrintVariables } from '../../../templates/variables/template-variables.validator';

const providers = allPrintFormatProviders();
const ROW_PATH = /^(.+?)\[\]\.(.+)$/;

describe('Variables de los providers de impresión (D12: nombre = ruta real)', () => {
  it('hay un provider por cada uno de los 17 formatos', () => {
    expect([...providers.keys()].sort()).toEqual(Object.values(print_format_type_enum).sort());
  });

  describe.each([...providers.entries()])('%s', (formatType, provider) => {
    const tokens = provider.getAvailableTokens();
    const catalog = buildPrintVariableCatalog(formatType, tokens);

    it('declara al menos una variable, sin rutas repetidas', () => {
      const paths = tokens.map((token) => token.path);
      expect(paths.length).toBeGreaterThan(0);
      expect(new Set(paths).size).toBe(paths.length);
    });

    it.each(tokens.map((token) => [token.path, token]))('%s: el nombre visible es {{ruta}} y tiene texto y ejemplo', (_path, token) => {
      expect(token.token).toBe(`{{${token.path}}}`);
      expect(token.description.trim()).not.toBe('');
      expect(token.example.trim()).not.toBe('');
    });

    it.each(tokens.map((token) => [token.path]))('%s: la ruta es válida en una plantilla del formato', (path) => {
      const row = ROW_PATH.exec(path);
      const text = row ? `{{#each ${row[1]}}}{{${row[2]}}}{{/each}}` : `{{${path}}}`;
      expect(findInvalidPrintVariables(catalog, 'custom_template', text)).toEqual([]);
    });
  });
});
