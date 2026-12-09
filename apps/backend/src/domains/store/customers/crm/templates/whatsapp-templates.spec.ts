import { readFileSync } from 'fs';
import { join } from 'path';
import {
  WA_TEMPLATE_SCOPE_GROUPS,
  WA_TEMPLATE_TOKENS,
  WaTemplateDesign,
  buildWaTemplateSendParameters,
  fromWaTemplateComponents,
  normalizeWaTemplateBindings,
  waTemplateSendBlocker,
  normalizeWaTemplateStatus,
  waTemplateRejectionLabel,
  toWaTemplateComponents,
  validateWaTemplate,
  waTemplateUnsupportedFormat,
} from './whatsapp-templates';
import { EMAIL_TEMPLATE_VARIABLE_GROUPS } from '../../../../../email/services/email-template-variables';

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

    it('validates an AUTHENTICATION template against its preset only', () => {
      const d = valid();
      d.category = 'AUTHENTICATION';
      expect(fields(d)).toEqual(['authentication']);
      d.authentication = { security_recommendation: true, code_expiration_minutes: 91, button_text: '' };
      expect(fields(d)).toEqual([
        'authentication.code_expiration_minutes',
        'authentication.button_text',
      ]);
      d.authentication = { security_recommendation: true, code_expiration_minutes: 10, button_text: 'Copiar código' };
      expect(fields(d)).toEqual([]);
    });

    it('requires the file of a media header', () => {
      const d = valid();
      d.header = { format: 'IMAGE' };
      expect(fields(d)).toContain('header.media');
      d.header = { format: 'IMAGE', media_handle: '4::aW1n', media_key: 'organizations/1/stores/2/whatsapp-templates/a.png' };
      expect(fields(d)).not.toContain('header.media');
    });
  });

  describe('media and authentication components', () => {
    it('sends the upload handle of a media header and reads it back', () => {
      const design: WaTemplateDesign = {
        ...valid(),
        header: { format: 'VIDEO', media_handle: '4::dmlk', media_key: 'k.mp4' },
      };
      const components = toWaTemplateComponents(design);
      expect(components[0]).toEqual({
        type: 'HEADER',
        format: 'VIDEO',
        example: { header_handle: ['4::dmlk'] },
      });
      expect(JSON.stringify(components)).not.toContain('k.mp4');
      expect(fromWaTemplateComponents(design, components).header).toEqual({
        format: 'VIDEO',
        media_handle: '4::dmlk',
      });
    });

    it('builds Meta one-time-code preset for AUTHENTICATION', () => {
      const design: WaTemplateDesign = {
        ...valid(),
        category: 'AUTHENTICATION',
        authentication: { security_recommendation: true, code_expiration_minutes: 5, button_text: 'Copiar' },
      };
      const components = toWaTemplateComponents(design);
      expect(components).toEqual([
        { type: 'BODY', add_security_recommendation: true },
        { type: 'FOOTER', code_expiration_minutes: 5 },
        { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copiar' }] },
      ]);
      expect(fromWaTemplateComponents(design, components).authentication).toEqual(design.authentication);
      expect(waTemplateSendBlocker(components)).toContain('autenticación');
    });
  });

  describe('send parameters with business tokens', () => {
    const components = toWaTemplateComponents({
      name: 'pedido_listo',
      language: 'es',
      category: 'UTILITY',
      header: { format: 'TEXT', text: 'Pedido {{1}}', example: 'ORD-1' },
      body: { text: 'Hola {{1}}, tu pedido de {{2}} está listo.', examples: ['Ana', '$ 10.000'] },
      footer: null,
      buttons: [
        { type: 'URL', text: 'Ver', url: 'https://tienda.com/p/{{1}}', example: 'https://tienda.com/p/ORD-1' },
        { type: 'COPY_CODE', example: 'PROMO10' },
      ],
    });
    const data: Record<string, string> = {
      'customer.first_name': 'María',
      'order.number': 'ORD-77',
      'order.total': '$ 185.900',
    };
    const resolve = (token: string) => data[token];

    it('fills header, body and buttons with the recipient data', () => {
      const params = buildWaTemplateSendParameters(
        components,
        { header: 'order.number', body: ['customer.first_name', 'order.total'], buttons: ['order.number', 'promotion.code'] },
        resolve,
      );
      expect(params.header_text).toBe('ORD-77');
      expect(params.body).toEqual(['María', '$ 185.900']);
      expect(params.buttons).toEqual([
        { index: 0, sub_type: 'url', value: 'ORD-77' },
        // No promotion data: the catalog fallback, never an empty parameter.
        { index: 1, sub_type: 'copy_code', value: 'TIENDA' },
      ]);
    });

    it('uses the example for fixed texts and the older body-only bindings', () => {
      const params = buildWaTemplateSendParameters(components, ['{first_name}', ''], resolve);
      expect(params.body).toEqual(['María', '$ 10.000']);
      expect(params.header_text).toBe('ORD-1');
      expect(params.buttons[0]).toEqual({ index: 0, sub_type: 'url', value: 'ORD-1' });
    });

    it('normalizes the legacy tokens', () => {
      expect(normalizeWaTemplateBindings(['{last_name}', '{store_name}'])).toEqual({
        header: '',
        body: ['customer.last_name', 'store.name'],
        buttons: [],
      });
    });

    it('lets Vendix send header variables, dynamic links and coupons', () => {
      expect(waTemplateSendBlocker(components)).toBeNull();
      expect(
        waTemplateSendBlocker([{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'x' }]),
      ).toContain('sin archivo');
      expect(
        waTemplateSendBlocker([{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'x' }], { hasMediaFile: true }),
      ).toBeNull();
      expect(waTemplateSendBlocker([{ type: 'CAROUSEL' }])).toContain('carrusel');
    });
  });

  describe('components conversion', () => {
    it('round-trips a full design', () => {
      const design: WaTemplateDesign = {
        name: 'promo_verano',
        language: 'es_CO',
        category: 'UTILITY',
        header: { format: 'TEXT', text: 'Hola {{1}}', example: 'Ana' },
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
      // QUI-1199 r7 H23: Meta's generic code is explained, not shown raw.
      expect(waTemplateRejectionLabel('OTHER')).toBe('Meta no detalló el motivo; revisa el contenido contra sus políticas.');
      expect(waTemplateRejectionLabel('none')).toBe('Meta no detalló el motivo; revisa el contenido contra sus políticas.');
      expect(waTemplateRejectionLabel(null)).toBe('');
    });
  });
});

describe('QUI-1132 · P2-3 · carrusel y oferta por tiempo limitado', () => {
  const card = (n: number, format: 'IMAGE' | 'VIDEO' = 'IMAGE') => ({
    header: { format, media_handle: `h${n}`, media_key: `org/stores/s/whatsapp-templates/c${n}.jpg` },
    body: { text: `Tarjeta ${n} para {{1}} hoy`, examples: ['Ana'] },
    buttons: [
      { type: 'QUICK_REPLY' as const, text: 'Me interesa' },
      { type: 'URL' as const, text: 'Ver', url: 'https://tienda.co/p/{{1}}', example: 'https://tienda.co/p/42' },
    ],
  });
  const carousel = (): WaTemplateDesign => ({
    ...valid(),
    format: 'CAROUSEL',
    carousel: { cards: [card(1), card(2)] },
  });
  const offer = (): WaTemplateDesign => ({
    ...valid(),
    header: { format: 'IMAGE', media_handle: 'h', media_key: 'org/stores/s/whatsapp-templates/o.jpg' },
    format: 'LIMITED_TIME_OFFER',
    limited_time_offer: { text: 'Solo hoy', has_expiration: true },
    buttons: [
      { type: 'COPY_CODE', example: 'NAVIDAD20' },
      { type: 'URL', text: 'Comprar', url: 'https://tienda.co' },
    ],
  });

  describe('carrusel', () => {
    it('un carrusel de 2 tarjetas con imagen, texto y botones es válido', () => {
      expect(validateWaTemplate(carousel())).toEqual([]);
    });

    it('se envía a Meta como cuerpo + CAROUSEL con HEADER, BODY y BUTTONS por tarjeta, y se relee igual', () => {
      const components = toWaTemplateComponents(carousel());
      expect(components).toEqual([
        { type: 'BODY', text: 'Hola {{1}}, tienes una oferta en {{2}}.', example: { body_text: [['Ana', 'Vendix']] } },
        {
          type: 'CAROUSEL',
          cards: [1, 2].map((n) => ({
            components: [
              { type: 'HEADER', format: 'IMAGE', example: { header_handle: [`h${n}`] } },
              { type: 'BODY', text: `Tarjeta ${n} para {{1}} hoy`, example: { body_text: [['Ana']] } },
              {
                type: 'BUTTONS',
                buttons: [
                  { type: 'QUICK_REPLY', text: 'Me interesa' },
                  { type: 'URL', text: 'Ver', url: 'https://tienda.co/p/{{1}}', example: ['https://tienda.co/p/42'] },
                ],
              },
            ],
          })),
        },
      ]);
      const back = fromWaTemplateComponents({ name: 'promo_verano', language: 'es', category: 'MARKETING' }, components);
      expect(back.format).toBe('CAROUSEL');
      expect(back.header).toBeNull();
      expect(back.carousel?.cards).toEqual([1, 2].map((n) => ({
        header: { format: 'IMAGE', media_handle: `h${n}` },
        body: { text: `Tarjeta ${n} para {{1}} hoy`, examples: ['Ana'] },
        buttons: card(n).buttons,
      })));
      expect(waTemplateUnsupportedFormat(components)).toBeNull();
    });

    it.each([
      ['una sola tarjeta', (d: WaTemplateDesign) => ({ ...d, carousel: { cards: [card(1)] } }), 'carousel.cards'],
      ['tarjetas imagen y video', (d: WaTemplateDesign) => ({ ...d, carousel: { cards: [card(1), card(2, 'VIDEO')] } }), 'carousel.cards.1.header'],
      [
        'botones distintos entre tarjetas',
        (d: WaTemplateDesign) => ({ ...d, carousel: { cards: [card(1), { ...card(2), buttons: [card(2).buttons[1], card(2).buttons[0]] }] } }),
        'carousel.cards.1.buttons',
      ],
      [
        'tarjeta sin archivo',
        (d: WaTemplateDesign) => ({ ...d, carousel: { cards: [card(1), { ...card(2), header: { format: 'IMAGE' as const } }] } }),
        'carousel.cards.1.header.media',
      ],
      [
        'texto de tarjeta de más de 160',
        (d: WaTemplateDesign) => ({ ...d, carousel: { cards: [card(1), { ...card(2), body: { text: 'x'.repeat(161), examples: [] } }] } }),
        'carousel.cards.1.body.text',
      ],
      ['categoría utilidad', (d: WaTemplateDesign) => ({ ...d, category: 'UTILITY' as const }), 'format'],
      ['con pie', (d: WaTemplateDesign) => ({ ...d, footer: { text: 'Gracias' } }), 'footer.text'],
      ['con botones generales', (d: WaTemplateDesign) => ({ ...d, buttons: [{ type: 'QUICK_REPLY' as const, text: 'Sí' }] }), 'buttons'],
    ])('rechaza %s', (_label, change, field) => {
      expect(fields(change(carousel()))).toContain(field);
    });

    it('un carrusel de productos del catálogo sigue sin diseñarse ni enviarse', () => {
      const product = [
        { type: 'BODY', text: 'Mira' },
        { type: 'CAROUSEL', cards: [{ components: [{ type: 'HEADER', format: 'PRODUCT' }] }] },
      ];
      expect(waTemplateUnsupportedFormat(product)).toContain('productos');
      expect(waTemplateSendBlocker(product, { cardMediaFiles: 5 })).toContain('productos');
    });

    it('no se envía si alguna tarjeta no tiene su archivo en Vendix', () => {
      const components = toWaTemplateComponents(carousel());
      expect(waTemplateSendBlocker(components, { cardMediaFiles: 1 })).toContain('tarjetas del carrusel sin archivo');
      expect(waTemplateSendBlocker(components, { cardMediaFiles: 2 })).toBeNull();
    });

    it('cada tarjeta recibe sus variables, la respuesta rápida su texto y el enlace su sufijo', () => {
      const params = buildWaTemplateSendParameters(
        toWaTemplateComponents(carousel()),
        {
          body: ['customer.first_name', ''],
          cards: [
            { body: ['customer.first_name'], buttons: ['', 'order.number'] },
            { body: [''], buttons: [] },
          ],
        },
        (token) => ({ 'customer.first_name': 'Luisa', 'order.number': 'A-77' })[token],
      );
      expect(params.body).toEqual(['Luisa', 'Vendix']);
      expect(params.carousel).toEqual([
        {
          card_index: 0,
          header_media: { type: 'image' },
          body: ['Luisa'],
          buttons: [
            { index: 0, sub_type: 'quick_reply', value: 'Me interesa' },
            { index: 1, sub_type: 'url', value: 'A-77' },
          ],
        },
        {
          card_index: 1,
          header_media: { type: 'image' },
          body: ['Ana'],
          buttons: [
            { index: 0, sub_type: 'quick_reply', value: 'Me interesa' },
            { index: 1, sub_type: 'url', value: '42' },
          ],
        },
      ]);
    });
  });

  describe('oferta por tiempo limitado', () => {
    it('una oferta con imagen, título, código y enlace es válida y va a Meta sin pie', () => {
      expect(validateWaTemplate(offer())).toEqual([]);
      const components = toWaTemplateComponents({ ...offer(), footer: { text: 'ignorado' } });
      expect(components.map((c) => c['type'])).toEqual(['HEADER', 'LIMITED_TIME_OFFER', 'BODY', 'BUTTONS']);
      expect(components[1]).toEqual({
        type: 'LIMITED_TIME_OFFER',
        limited_time_offer: { text: 'Solo hoy', has_expiration: true },
      });
      const back = fromWaTemplateComponents({ name: 'promo_verano', language: 'es', category: 'MARKETING' }, components);
      expect(back.format).toBe('LIMITED_TIME_OFFER');
      expect(back.limited_time_offer).toEqual({ text: 'Solo hoy', has_expiration: true });
      expect(waTemplateUnsupportedFormat(components)).toBeNull();
      expect(waTemplateSendBlocker(components, { hasMediaFile: true })).toBeNull();
    });

    it.each([
      ['título de más de 16', (d: WaTemplateDesign) => ({ ...d, limited_time_offer: { text: 'x'.repeat(17), has_expiration: true } }), 'limited_time_offer.text'],
      ['título con variable', (d: WaTemplateDesign) => ({ ...d, limited_time_offer: { text: 'Hoy {{1}}', has_expiration: true } }), 'limited_time_offer.text'],
      ['cuerpo de más de 600', (d: WaTemplateDesign) => ({ ...d, body: { text: 'x'.repeat(601), examples: [] } }), 'body.text'],
      ['encabezado de texto', (d: WaTemplateDesign) => ({ ...d, header: { format: 'TEXT' as const, text: 'Hola' } }), 'header'],
      ['cuenta regresiva sin código', (d: WaTemplateDesign) => ({ ...d, buttons: [d.buttons[1]] }), 'buttons'],
      ['código después del enlace', (d: WaTemplateDesign) => ({ ...d, buttons: [d.buttons[1], d.buttons[0]] }), 'buttons'],
      ['sin enlace', (d: WaTemplateDesign) => ({ ...d, buttons: [d.buttons[0]] }), 'buttons'],
      ['con pie', (d: WaTemplateDesign) => ({ ...d, footer: { text: 'Gracias' } }), 'footer.text'],
    ])('rechaza %s', (_label, change, field) => {
      expect(fields(change(offer()))).toContain(field);
    });

    it('sin cuenta regresiva el código es opcional', () => {
      expect(
        validateWaTemplate({
          ...offer(),
          limited_time_offer: { text: 'Solo hoy', has_expiration: false },
          buttons: [{ type: 'URL', text: 'Comprar', url: 'https://tienda.co' }],
        }),
      ).toEqual([]);
    });

    it('la oferta vence las horas configuradas después de cada envío (24 h si no se configuró)', () => {
      const components = toWaTemplateComponents(offer());
      const now = Date.UTC(2026, 11, 7, 12);
      expect(buildWaTemplateSendParameters(components, {}, () => '', { now }).limited_time_offer).toEqual({
        expiration_time_ms: now + 24 * 3_600_000,
      });
      const params = buildWaTemplateSendParameters(
        components,
        { buttons: ['', ''], offer_expiration_hours: 48 },
        () => '',
        { now },
      );
      expect(params.limited_time_offer).toEqual({ expiration_time_ms: now + 48 * 3_600_000 });
      expect(params.buttons).toEqual([{ index: 0, sub_type: 'copy_code', value: 'NAVIDAD20' }]);
      const noCountdown = toWaTemplateComponents({ ...offer(), limited_time_offer: { text: 'Solo hoy', has_expiration: false } });
      expect(buildWaTemplateSendParameters(noCountdown, {}, () => '', { now }).limited_time_offer).toBeUndefined();
    });
  });

  it('las vinculaciones de una plantilla estándar conservan su forma; las del carrusel y la oferta se leen', () => {
    expect(normalizeWaTemplateBindings({ header: '', body: ['customer.first_name'], buttons: [] })).toEqual({
      header: '',
      body: ['customer.first_name'],
      buttons: [],
    });
    expect(
      normalizeWaTemplateBindings({ cards: [{ body: ['customer.first_name'] }], offer_expiration_hours: 12 }),
    ).toEqual({
      header: '',
      body: [],
      buttons: [],
      cards: [{ body: ['customer.first_name'], buttons: [] }],
      offer_expiration_hours: 12,
    });
  });
});

describe('QUI-1132 · catálogo de variables igual al resolver compartido (QUI-1131)', () => {
  const waKeys = new Set(WA_TEMPLATE_TOKENS.map((t) => t.token));

  it('ofrece en WhatsApp cada variable del correo, con ejemplo y respaldo no vacíos', () => {
    const emailKeys = EMAIL_TEMPLATE_VARIABLE_GROUPS.flatMap((g) => g.variables.map((v) => v.key));
    expect(emailKeys.filter((key) => !waKeys.has(key))).toEqual([]);
    for (const token of WA_TEMPLATE_TOKENS) {
      // Meta rejects empty parameters: every token falls back to readable text.
      expect(token.sample.trim()).not.toBe('');
      expect(token.fallback.trim()).not.toBe('');
      expect(token.token).toMatch(/^[a-z]+\.[a-z_]+$/);
    }
    expect(waKeys.size).toBe(WA_TEMPLATE_TOKENS.length);
  });

  it('r5 H11 · ambos catálogos publican las mismas variables: ninguna válida en un canal se rechaza en el otro', () => {
    const emailKeys = new Set(EMAIL_TEMPLATE_VARIABLE_GROUPS.flatMap((g) => g.variables.map((v) => v.key)));
    expect([...waKeys].filter((key) => !emailKeys.has(key))).toEqual([]);
    expect([...emailKeys].filter((key) => !waKeys.has(key))).toEqual([]);
  });

  it('cada lugar que envía ofrece los grupos de datos que el resolver le llena', () => {
    expect(WA_TEMPLATE_SCOPE_GROUPS.campaign).toEqual(['customer', 'promotion', 'store', 'extra']);
    expect(WA_TEMPLATE_SCOPE_GROUPS.order_event).toContain('booking');
    expect(WA_TEMPLATE_SCOPE_GROUPS.workflow_node).toContain('stay');
  });

  it('llena los parámetros de Meta con las variables nuevas y su respaldo cuando falta el dato', () => {
    const components = toWaTemplateComponents({
      ...valid(),
      body: { text: 'Hola {{1}}, tu entrega es el {{2}} en {{3}}', examples: ['Ana', 'lunes', 'la tarde'] },
    });
    const bindings = { header: '', body: ['booking.provider', 'order.scheduled_date', 'stay.room'], buttons: [] };
    const data: Record<string, string> = { 'booking.provider': 'Ana López', 'order.scheduled_date': '24 de diciembre' };
    const params = buildWaTemplateSendParameters(components, bindings, (token) => data[token] ?? '');
    expect(params.body).toEqual(['Ana López', '24 de diciembre', 'por asignar']);
  });
});
