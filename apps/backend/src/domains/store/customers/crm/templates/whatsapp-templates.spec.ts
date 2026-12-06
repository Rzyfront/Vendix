import { readFileSync } from 'fs';
import { join } from 'path';
import {
  WaTemplateDesign,
  fromWaTemplateComponents,
  normalizeWaTemplateStatus,
  waTemplateRejectionLabel,
  toWaTemplateComponents,
  validateWaTemplate,
} from './whatsapp-templates';

// Three byte-identical copies (no executable shared package between runtimes).
const REPO_ROOT = join(__dirname, '../../../../../../../..');
const COPIES = [
  { name: 'shared-types', path: 'libs/shared-types/whatsapp-templates.ts' },
  {
    name: 'backend',
    path: 'apps/backend/src/domains/store/customers/crm/templates/whatsapp-templates.ts',
  },
  {
    name: 'frontend',
    path: 'apps/frontend/src/app/shared/constants/whatsapp-templates.ts',
  },
];

const valid = (): WaTemplateDesign => ({
  name: 'promo_verano',
  language: 'es',
  category: 'MARKETING',
  header: null,
  body: { text: 'Hola {{1}}, tienes una oferta en {{2}}.', examples: ['Ana', 'Vendix'] },
  footer: null,
  buttons: [],
});

const fields = (design: WaTemplateDesign) =>
  validateWaTemplate(design).map((issue) => issue.field);

describe('whatsapp-templates shared contract', () => {
  it('the three copies are byte-identical', () => {
    const [canonical, ...rest] = COPIES.map((c) =>
      readFileSync(join(REPO_ROOT, c.path)),
    );
    rest.forEach((buf, i) => {
      expect({
        copy: COPIES[i + 1].name,
        equal: buf.equals(canonical),
      }).toEqual({ copy: COPIES[i + 1].name, equal: true });
    });
  });

  describe('validateWaTemplate', () => {
    it('accepts a valid template', () => {
      expect(validateWaTemplate(valid())).toEqual([]);
    });

    it('rejects a body over 1024 characters', () => {
      const d = valid();
      d.body = { text: 'a'.repeat(1025), examples: [] };
      expect(fields(d)).toContain('body.text');
    });

    it('rejects a header over 60 characters', () => {
      const d = valid();
      d.header = { text: 'a'.repeat(61) };
      expect(fields(d)).toContain('header.text');
    });

    it('rejects variables in the footer', () => {
      const d = valid();
      d.footer = { text: 'Gracias {{1}}' };
      expect(fields(d)).toContain('footer.text');
    });

    it('rejects non-sequential variables', () => {
      const d = valid();
      d.body = { text: 'Hola {{1}}, tu código {{3}} aquí.', examples: ['a', 'b', 'c'] };
      expect(fields(d)).toContain('body.text');
    });

    it('requires an example for every variable', () => {
      const d = valid();
      d.body.examples = ['Ana'];
      expect(fields(d)).toContain('body.examples.1');
    });

    it('rejects a body that starts with a variable', () => {
      const d = valid();
      d.body = { text: '{{1}} te saluda, hasta pronto.', examples: ['Ana'] };
      expect(fields(d)).toContain('body.text');
    });

    it('rejects 11 buttons', () => {
      const d = valid();
      d.buttons = Array.from({ length: 11 }, (_, i) => ({
        type: 'QUICK_REPLY' as const,
        text: `b${i}`,
      }));
      expect(validateWaTemplate(d)).toContainEqual(
        expect.objectContaining({ field: 'buttons' }),
      );
    });

    it('rejects 3 URL buttons', () => {
      const d = valid();
      d.buttons = [1, 2, 3].map((n) => ({
        type: 'URL' as const,
        text: `u${n}`,
        url: `https://vendix.com/${n}`,
      }));
      expect(fields(d)).toContain('buttons');
    });

    it('rejects interleaved quick replies', () => {
      const d = valid();
      d.buttons = [
        { type: 'QUICK_REPLY', text: 'a' },
        { type: 'URL', text: 'b', url: 'https://vendix.com' },
        { type: 'QUICK_REPLY', text: 'c' },
      ];
      expect(fields(d)).toContain('buttons');
    });

    it('rejects a COPY_CODE example over 15 characters', () => {
      const d = valid();
      d.buttons = [{ type: 'COPY_CODE', example: 'A'.repeat(16) }];
      expect(fields(d)).toContain('buttons.0.example');
    });

    it('rejects a bad name', () => {
      const d = valid();
      d.name = 'Promo Verano';
      expect(fields(d)).toContain('name');
    });

    it('rejects the AUTHENTICATION category', () => {
      const d = valid();
      d.category = 'AUTHENTICATION';
      expect(fields(d)).toContain('category');
    });
  });

  describe('components conversion', () => {
    it('round-trips a full design', () => {
      const design: WaTemplateDesign = {
        name: 'promo_verano',
        language: 'es_CO',
        category: 'UTILITY',
        header: { text: 'Hola {{1}}', example: 'Ana' },
        body: { text: 'Pedido {{1}} listo en {{2}}.', examples: ['123', 'Vendix'] },
        footer: { text: 'Gracias' },
        buttons: [
          { type: 'QUICK_REPLY', text: 'Ok' },
          { type: 'URL', text: 'Ver', url: 'https://vendix.com/{{1}}', example: 'https://vendix.com/9' },
          { type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+573001234567' },
        ],
      };
      const components = toWaTemplateComponents(design);
      expect(components[1]).toMatchObject({
        type: 'BODY',
        example: { body_text: [['123', 'Vendix']] },
      });
      expect(
        fromWaTemplateComponents(
          { name: design.name, language: design.language, category: design.category },
          components,
        ),
      ).toEqual(design);
    });
  });

  describe('normalizeWaTemplateStatus', () => {
    it.each([
      ['APPROVED', 'APPROVED'],
      ['rejected', 'REJECTED'],
      ['PAUSED', 'PAUSED'],
      ['DISABLED', 'DISABLED'],
      ['PENDING_DELETION', 'DISABLED'],
      ['PENDING', 'PENDING'],
      ['IN_APPEAL', 'PENDING'],
      ['REINSTATED', 'APPROVED'],
      ['FLAGGED', 'APPROVED'],
      [undefined, 'PENDING'],
    ])('%s -> %s', (input, expected) => {
      expect(normalizeWaTemplateStatus(input)).toBe(expected);
    });
  });

  describe('waTemplateRejectionLabel', () => {
    it('translates known Meta codes and keeps unknown ones', () => {
      expect(waTemplateRejectionLabel('INVALID_FORMAT')).toContain('formato no es válido');
      expect(waTemplateRejectionLabel('NEW_CODE')).toBe('NEW_CODE');
      expect(waTemplateRejectionLabel(null)).toBe('');
    });
  });
});
