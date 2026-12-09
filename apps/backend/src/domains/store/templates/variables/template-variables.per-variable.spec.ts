/**
 * QUI-1199 (S7) · Spec por variable: recorre TODO el catálogo de los tres
 * canales. Para cada variable comprueba que valida, que se renderiza con los
 * datos de ejemplo y con datos vacíos (texto alternativo, nunca la variable
 * literal) y, en impresión, que una plantilla que la usa pasa el guardado
 * (AJV del esquema y validación fiscal) en su formato.
 *
 * Los datos de ejemplo salen del propio catálogo: esto prueba la sintaxis, el
 * render y el guardado de cada variable, no que el papel real la llene. Eso lo
 * prueba `print-variables.real-print.spec.ts` contra cada provider (r6 H8).
 *
 * Historia: como dueño de tienda, cualquier variable que inserto desde el
 * panel se guarda y sale impresa o enviada con su dato.
 */
import { print_format_type_enum } from '@prisma/client';
import { allPrintFormatProviders } from '../../../../testing/print-format-providers';
import {
  buildSampleEmailTemplateData,
  escapeHtml,
  renderEmailTemplate,
} from '../../../../email/services/email-template-variables';
import { buildWaTemplateSendParameters } from '../../customers/crm/templates/whatsapp-templates';
import { validatePrintFormatDefinition } from '../../print-formats/schemas/ajv-instance';
import { normalizeDefinition } from '../../print-formats/schemas/definition-normalizer';
import { PrintFiscalValidatorService } from '../../print-formats/services/print-fiscal-validator.service';
import { PrintTemplateCompilerService } from '../../print-formats/services/print-template-compiler.service';
import { buildEmailVariableCatalog, buildWhatsappVariableCatalog } from './message-variables.catalog';
import { buildPrintSampleData, buildPrintVariableCatalog } from './print-variables.catalog';
import {
  findInvalidEmailVariables,
  findInvalidPrintVariables,
  findInvalidWhatsappBindings,
} from './template-variables.validator';
import type { TemplateVariable, TemplateVariableCatalog } from './template-variables.types';

const flatten = (catalog: TemplateVariableCatalog): TemplateVariable[] =>
  catalog.groups.flatMap((group) => group.variables);

/** How the editor inserts a variable: lists and row fields inside their block. */
function snippetOf(variable: TemplateVariable): string {
  if (variable.kind === 'list') return `{{#each ${variable.key}}}[fila]{{/each}}`;
  if (variable.collection) return `{{#each ${variable.collection}}}[${'{{'}${variable.key}}}]{{/each}}`;
  return `[{{${variable.key}}}]`;
}

/**
 * What every saved custom template of these formats must carry (fiscal DIAN
 * elements and the non-fiscal disclaimer of the POS ticket); all of them are
 * catalog variables too.
 */
const SAVE_REQUIREMENTS =
  '{{store.tax_id}} {{fiscal.cufe}} {{fiscal.qr_code_png_base64}} {{document.non_fiscal_disclaimer}}';

const PAPER = { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 10, copies: 1 };

describe('Cada variable de impresión, en cada formato', () => {
  const providers = allPrintFormatProviders();
  const compiler = new PrintTemplateCompilerService();
  const fiscal = new PrintFiscalValidatorService();

  describe.each(Object.values(print_format_type_enum))('%s', (formatType) => {
    const catalog = buildPrintVariableCatalog(formatType, providers.get(formatType)?.getAvailableTokens() ?? []);
    const sample = buildPrintSampleData(catalog);
    const variables = flatten(catalog);

    it('el formato tiene catálogo', () => {
      expect(variables.length).toBeGreaterThan(10);
    });

    it.each(variables.map((variable) => [variable.collection ? `${variable.collection}[].${variable.key}` : variable.key, variable]))(
      '%s',
      (_name, variable: TemplateVariable) => {
        const snippet = snippetOf(variable);

        // 1. Valida.
        expect(findInvalidPrintVariables(catalog, 'custom_template', snippet)).toEqual([]);

        // 2. Renderiza con datos de ejemplo: sale el dato, nunca la variable.
        const withSample = compiler.compile(snippet, sample).compiled;
        expect(withSample).not.toContain('{{');
        const rowsOf = (list: string) => compiler.resolvePath(sample, list) as unknown[];
        if (variable.kind === 'list') {
          expect(withSample).toBe('[fila]'.repeat(rowsOf(variable.key).length));
        } else if (variable.collection) {
          const rows = rowsOf(variable.collection).map(
            (_row, i) => `[${compiler.escapeHtml(variable.key === 'index' ? String(i + 1) : variable.sample)}]`,
          );
          expect(rows.length).toBeGreaterThan(0);
          expect(withSample).toBe(rows.join(''));
        } else {
          expect(withSample).toBe(`[${compiler.escapeHtml(variable.sample)}]`);
        }

        // 3. Renderiza sin datos: queda vacío, sin excepción.
        const empty = compiler.compile(snippet, {}).compiled;
        expect(empty).toBe(variable.kind === 'list' || variable.collection ? '' : '[]');

        // 4. Una plantilla del formato que la usa pasa el guardado.
        const definition = normalizeDefinition({
          paper: PAPER,
          sections: [],
          custom_template: `${SAVE_REQUIREMENTS} ${snippet}`,
        }) as Record<string, any>;
        expect(validatePrintFormatDefinition(definition).errors ?? []).toEqual([]);
        expect(() => fiscal.assertSaveCompliance(formatType, definition as never)).not.toThrow();
      },
    );
  });
});

describe('Cada variable de correo', () => {
  const sample = buildSampleEmailTemplateData();

  it.each(flatten(buildEmailVariableCatalog()).map((variable) => [variable.key, variable]))(
    '%s',
    (_key, variable: TemplateVariable) => {
      const template = { subject: `{{${variable.key}}}`, body_html: `<p>{{${variable.key}}}</p>`, body_text: `{{${variable.key}}}` };
      expect(
        findInvalidEmailVariables([
          { field: 'subject', text: template.subject },
          { field: 'body_html', text: template.body_html },
          { field: 'body_text', text: template.body_text },
        ]),
      ).toEqual([]);

      const rendered = renderEmailTemplate(template, sample);
      expect(rendered.subject).toBe(variable.sample);
      expect(rendered.body_html).toBe(`<p>${escapeHtml(variable.sample)}</p>`);

      const empty = renderEmailTemplate(template, {});
      expect(empty.subject).toBe(variable.fallback);
      expect(empty.body_html).toBe(`<p>${escapeHtml(variable.fallback ?? '')}</p>`);
    },
  );
});

describe('Cada variable de WhatsApp', () => {
  const components = [{ type: 'BODY', text: 'Hola {{1}}', example: { body_text: [['ejemplo']] } }];

  it.each(flatten(buildWhatsappVariableCatalog()).map((variable) => [variable.key, variable]))(
    '%s',
    (_key, variable: TemplateVariable) => {
      expect(findInvalidWhatsappBindings([{ field: 'variable_bindings.body.0', token: variable.key }])).toEqual([]);

      const bindings = { header: '', body: [variable.key], buttons: [] };
      const withData = buildWaTemplateSendParameters(components, bindings, (token) =>
        token === variable.key ? variable.sample : null,
      );
      expect(withData.body).toEqual([variable.sample]);

      const withoutData = buildWaTemplateSendParameters(components, bindings, () => null);
      expect(withoutData.body).toEqual([variable.fallback]);
      expect(variable.fallback?.trim()).toBeTruthy();
    },
  );
});
