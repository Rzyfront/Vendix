/**
 * QUI-1199 (r1 H13, D96) · The catalog of a format offers what its provider
 * fills, no more and no less.
 *
 * Historia: como dueño de una tienda, en el panel de variables de un formato
 * veo solo las variables que ese formato imprime con dato; ninguna sale vacía.
 */
import { print_format_type_enum } from '@prisma/client';
import { allPrintFormatProviders } from '../../../../testing/print-format-providers';
import { PrintTemplateCompilerService } from '../../print-formats/services/print-template-compiler.service';
import { buildPrintVariableCatalog } from './print-variables.catalog';
import { findInvalidPrintVariables } from './template-variables.validator';

/** The data blocks of the model only some providers fill. */
const BLOCKS = ['customer', 'supplier', 'fiscal'] as const;

/**
 * Blocks the REAL document of a format carries but its made-up sample does
 * not: the credit note maps `fiscal` from the invoice row
 * (`fiscal-document-print.mapper.ts`), its sample is a plain document.
 */
const FILLED_ONLY_BY_THE_REAL_DOCUMENT: Partial<Record<print_format_type_enum, string[]>> = {
  credit_note: ['fiscal'],
};

/**
 * Roots of `custom_variables` the real document sets (read from its
 * `fetchDocumentData`) but the made-up sample of the provider does not.
 */
const REAL_ONLY_CUSTOM_ROOTS: Partial<Record<print_format_type_enum, string[]>> = {
  pos_sale_ticket: ['refunds', 'credit'],
  sales_order_invoice: ['refunds'],
  quotation: ['contract_presentation'],
  kitchen_ticket: ['kds_name', 'kds_station_type', 'daily_number', 'business_date', 'ready_at', 'table_zone', 'order_number', 'guests_count'],
  transfer_note: ['origin_location_code', 'destination_location_code', 'completed_date', 'approval_status'],
  withholding_practiced: ['related_invoice_number', 'related_invoice_date', 'counterparty_tax_id'],
  withholding_suffered: ['related_invoice_number', 'related_invoice_date', 'counterparty_tax_id'],
};

/** A SKU-keyed map: it is data for the sections, not a value to print. */
const NOT_PRINTABLE_ROOTS = new Set(['ordered_qty_by_sku']);

const isFilled = (value: unknown): boolean =>
  value !== undefined && value !== null && (typeof value !== 'object' || Object.keys(value).length > 0);

describe('Catálogo de impresión = lo que llena el provider de cada formato', () => {
  const providers = allPrintFormatProviders();
  const compiler = new PrintTemplateCompilerService();

  describe.each(Object.values(print_format_type_enum))('%s', (formatType) => {
    const provider = providers.get(formatType)!;
    const catalog = buildPrintVariableCatalog(formatType, provider.getAvailableTokens());
    const variables = catalog.groups.flatMap((group) => group.variables);
    const offered = (prefix: string) => variables.some((variable) => variable.key.startsWith(prefix));
    let sample: Record<string, any>;

    beforeAll(async () => {
      sample = (await provider.getSampleData(1)) as unknown as Record<string, any>;
    });

    it.each(BLOCKS)('el bloque %s se ofrece solo si el provider lo llena', (block) => {
      const real = FILLED_ONLY_BY_THE_REAL_DOCUMENT[formatType] ?? [];
      const filled = isFilled(sample[block]) || real.includes(block);
      expect(offered(`${block}.`)).toBe(filled);
    });

    it('ninguna variable del bloque ofrecido sale vacía con el ejemplo del provider', () => {
      for (const block of BLOCKS) {
        if (!offered(`${block}.`) || !isFilled(sample[block])) continue;
        // The block exists in the sample: some variable of the block prints.
        const printed = variables
          .filter((variable) => variable.key.startsWith(`${block}.`) && !variable.collection)
          .map((variable) => compiler.compile(`{{${variable.key}}}`, sample).compiled)
          .filter((text) => text.length > 0);
        expect(printed.length).toBeGreaterThan(0);
      }
    });

    it('lo que el provider pone en custom_variables es válido', () => {
      for (const root of Object.keys(sample.custom_variables ?? {})) {
        if (NOT_PRINTABLE_ROOTS.has(root)) continue;
        const path = `custom_variables.${root}`;
        const text = Array.isArray(sample.custom_variables[root]) ? `{{#each ${path}}}x{{/each}}` : `{{${path}}}`;
        expect({ root, issues: findInvalidPrintVariables(catalog, 'custom_template', text).map((i) => i.key) }).toEqual({
          root,
          issues: [],
        });
      }
    });

    it('lo que el catálogo ofrece en custom_variables lo llena el provider', () => {
      const real = REAL_ONLY_CUSTOM_ROOTS[formatType] ?? [];
      const roots = new Set(Object.keys(sample.custom_variables ?? {}));
      const offeredRoots = variables
        .filter((variable) => variable.key.startsWith('custom_variables.'))
        .map((variable) => variable.key.slice('custom_variables.'.length).split(/[.[]/)[0]);
      for (const root of offeredRoots) {
        expect({ root, filled: roots.has(root) || real.includes(root) }).toEqual({ root, filled: true });
      }
    });

    it('un typo de custom_variables no se guarda', () => {
      expect(
        findInvalidPrintVariables(catalog, 'custom_template', '{{custom_variables.no_existe_en_ningun_provider}}').map((i) => i.key),
      ).toEqual(['custom_variables.no_existe_en_ningun_provider']);
    });
  });
});
