// The real MessagingService loads the SMS/Meta providers; the spec only needs
// the injection token.
jest.mock('../../../../../messaging/messaging.service', () => ({ MessagingService: class {} }));

import { RequestContextService } from '@common/context/request-context.service';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import type { WhatsappTemplatesGraphClient } from './whatsapp-templates-graph.client';
import {
  WA_TEMPLATE_TOKENS,
  buildWaTemplateSendParameters,
  waTemplateToken,
  type WaTemplateBindings,
  type WaTemplateDesign,
} from './whatsapp-templates';

/**
 * QUI-1199 (P14, criterio «cada plantilla existente fue verificada») · Cada
 * forma de plantilla de WhatsApp que el editor crea (por categoría, tipo de
 * encabezado y formato) recorre el servicio real: crear el borrador con sus
 * variables del catálogo, editar y guardar como versión, enviarla a Meta y,
 * una vez aprobada, armar el envío con los datos de ejemplo de cada variable
 * (sin parámetros vacíos). Las de autenticación se guardan y se envían a Meta,
 * pero Vendix no las usa en envíos (solo códigos de verificación) y lo dice.
 *
 * Historia: como dueño de tienda, cualquier plantilla de WhatsApp que creo en
 * Configuración → Plantillas → WhatsApp se guarda, pasa a revisión de Meta y,
 * aprobada, sale con los datos de cada cliente.
 */
const STORE = 10;
const FOLDER = 'organizations/org-2/stores/tienda-10/whatsapp-templates';

interface Shape {
  label: string;
  design: WaTemplateDesign;
  bindings: WaTemplateBindings;
  /** `null` = Vendix sends it once approved. */
  sendBlocker: string | null;
}

const base = (over: Partial<WaTemplateDesign>): WaTemplateDesign => ({
  name: 'plantilla',
  language: 'es',
  category: 'MARKETING',
  header: null,
  body: { text: 'Hola {{1}}, tu pedido {{2}} está listo.', examples: ['Ana', 'PED-100'] },
  footer: null,
  buttons: [],
  ...over,
});

const media = (format: 'IMAGE' | 'VIDEO' | 'DOCUMENT', file: string) => ({
  format,
  media_handle: `4::${file}`,
  media_key: `${FOLDER}/${file}`,
  filename: file,
});

const card = (n: number) => ({
  header: media('IMAGE', `c${n}.jpg`),
  body: { text: `Tarjeta ${n} para {{1}}`, examples: ['Ana'] },
  buttons: [{ type: 'QUICK_REPLY' as const, text: 'Me interesa' }],
});

const SHAPES: Shape[] = [
  {
    label: 'Marketing · encabezado de texto con variable, pie y botones',
    design: base({
      name: 'promo_texto',
      header: { format: 'TEXT', text: 'Oferta de {{1}}', example: 'Tienda Demo' },
      footer: { text: 'Responde SALIR para no recibir más' },
      buttons: [
        { type: 'QUICK_REPLY', text: 'Me interesa' },
        { type: 'URL', text: 'Ver tienda', url: 'https://tienda.co/{{1}}', example: 'https://tienda.co/promo' },
      ],
    }),
    bindings: { header: 'store.name', body: ['customer.first_name', 'order.number'], buttons: ['', 'promotion.code'] },
    sendBlocker: null,
  },
  {
    label: 'Marketing · encabezado de imagen',
    design: base({ name: 'promo_imagen', header: media('IMAGE', 'promo.png') }),
    bindings: { header: '', body: ['customer.first_name', 'order.number'], buttons: [] },
    sendBlocker: null,
  },
  {
    label: 'Marketing · encabezado de video',
    design: base({ name: 'promo_video', header: media('VIDEO', 'promo.mp4') }),
    bindings: { header: '', body: ['customer.first_name', 'order.number'], buttons: [] },
    sendBlocker: null,
  },
  {
    label: 'Utilidad · encabezado de documento y botón de llamada',
    design: base({
      name: 'factura_pdf',
      category: 'UTILITY',
      header: media('DOCUMENT', 'factura.pdf'),
      buttons: [{ type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+573001234567' }],
    }),
    bindings: { header: '', body: ['customer.first_name', 'order.number'], buttons: [''] },
    sendBlocker: null,
  },
  {
    label: 'Utilidad · solo cuerpo',
    design: base({ name: 'pedido_listo', category: 'UTILITY' }),
    bindings: { header: '', body: ['customer.first_name', 'order.number'], buttons: [] },
    sendBlocker: null,
  },
  {
    label: 'Marketing · carrusel',
    design: base({
      name: 'promo_carrusel',
      body: { text: 'Hola {{1}}, mira lo nuevo.', examples: ['Ana'] },
      format: 'CAROUSEL',
      carousel: { cards: [card(1), card(2)] },
    }),
    bindings: {
      header: '',
      body: ['customer.first_name'],
      buttons: [],
      cards: [
        { body: ['customer.first_name'], buttons: [''] },
        { body: ['customer.first_name'], buttons: [''] },
      ],
    },
    sendBlocker: null,
  },
  {
    label: 'Marketing · oferta por tiempo limitado',
    design: base({
      name: 'promo_oferta',
      body: { text: 'Hola {{1}}, usa tu cupón.', examples: ['Ana'] },
      format: 'LIMITED_TIME_OFFER',
      limited_time_offer: { text: 'Solo hoy', has_expiration: true },
      buttons: [
        { type: 'COPY_CODE', example: 'NAVIDAD20' },
        { type: 'URL', text: 'Comprar', url: 'https://tienda.co' },
      ],
    }),
    bindings: { header: '', body: ['customer.first_name'], buttons: ['promotion.code', ''], offer_expiration_hours: 48 },
    sendBlocker: null,
  },
  {
    label: 'Autenticación · código de un solo uso',
    design: base({
      name: 'codigo_acceso',
      category: 'AUTHENTICATION',
      authentication: { security_recommendation: true, code_expiration_minutes: 10, button_text: 'Copiar código' },
    }),
    bindings: { header: '', body: [], buttons: [] },
    sendBlocker: 'Es de autenticación: solo sirve para enviar códigos de verificación.',
  },
];

function setup() {
  const rows = new Map<number, Record<string, any>>();
  const stamp = new Date('2026-12-08T00:00:00Z');
  const templates = {
    findFirst: jest.fn(async ({ where }) => (where?.id !== undefined ? rows.get(where.id) ?? null : null)),
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(async ({ data }) => {
      const row = {
        id: 30 + rows.size,
        status: 'DRAFT',
        is_active: true,
        meta_template_id: null,
        rejection_reason: null,
        submitted_at: null,
        synced_at: null,
        created_at: stamp,
        updated_at: stamp,
        ...data,
      };
      rows.set(row.id, row);
      return row;
    }),
    update: jest.fn(async ({ where, data }) => {
      const row = { ...rows.get(where.id), ...data };
      rows.set(where.id, row);
      return row;
    }),
    updateMany: jest.fn(async ({ where, data }) => {
      const row = rows.get(where.id);
      if (row && row.status === where.status) rows.set(where.id, { ...row, ...data });
      return { count: row ? 1 : 0 };
    }),
  };
  const prisma = {
    crm_message_templates: templates,
    crm_messages: { groupBy: jest.fn().mockResolvedValue([]) },
    withoutScope: () => ({
      stores: {
        findUnique: jest.fn().mockResolvedValue({ id: STORE, slug: 'tienda', organizations: { id: 2, slug: 'org' } }),
      },
    }),
    social_channels: {
      findFirst: jest.fn().mockResolvedValue({
        id: 5,
        store_id: STORE,
        channel_type: 'whatsapp',
        provider: 'meta_cloud',
        phone_number_id: 'pn-1',
        waba_id: 'waba-1',
        access_token_encrypted: 'enc',
      }),
    },
  };
  const messaging = {
    toResolvedChannel: jest.fn().mockResolvedValue({ id: 5, waba_id: 'waba-1', access_token: 'token', graph_version: 'v23.0' }),
    resolveMetaAppId: jest.fn().mockResolvedValue('app-1'),
  };
  const graph = {
    create: jest.fn().mockResolvedValue({ id: 'meta-1', status: 'PENDING', category: 'MARKETING' }),
    edit: jest.fn(),
    list: jest.fn().mockResolvedValue([]),
    uploadMedia: jest.fn(),
  };
  const versions = {
    record: jest.fn().mockResolvedValue(undefined),
    captureOriginal: jest.fn().mockResolvedValue(undefined),
    forget: jest.fn().mockResolvedValue(undefined),
  };
  const service = new WhatsappTemplatesService(
    prisma as never,
    messaging as never,
    graph as unknown as WhatsappTemplatesGraphClient,
    { getPresignedUrl: jest.fn().mockResolvedValue('https://s3/signed') } as never,
    {
      buildStorePath: (org: { slug: string; id: number }, store: { slug: string; id: number }) =>
        `organizations/${org.slug}-${org.id}/stores/${store.slug}-${store.id}`,
    } as never,
    versions as never,
    { whatsappUses: jest.fn().mockResolvedValue(new Map()), assertNotInUse: jest.fn() } as never,
    { emit: jest.fn() } as never,
  );
  return { service, rows, graph, versions };
}

const asStore = <T>(fn: () => Promise<T>) =>
  RequestContextService.runIsolated({ store_id: STORE, user_id: 3, is_super_admin: false, is_owner: false }, fn);

/** What the sender resolves for a recipient: the catalog sample of each token. */
const sampleOf = (token: string) => waTemplateToken(token)?.sample ?? null;

describe('Cada forma de plantilla de WhatsApp: crear, editar, guardar, enviar a Meta y usar (QUI-1199 P14)', () => {
  it('covers the three categories and every header type and format of the editor', () => {
    expect(new Set(SHAPES.map((s) => s.design.category))).toEqual(new Set(['MARKETING', 'UTILITY', 'AUTHENTICATION']));
    expect(new Set(SHAPES.map((s) => s.design.header?.format).filter(Boolean))).toEqual(
      new Set(['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT']),
    );
    expect(new Set(SHAPES.map((s) => s.design.format ?? 'STANDARD'))).toEqual(
      new Set(['STANDARD', 'CAROUSEL', 'LIMITED_TIME_OFFER']),
    );
    // Every token the shapes bind exists in the single catalog.
    const catalog = new Set(WA_TEMPLATE_TOKENS.map((t) => t.token));
    const bound = SHAPES.flatMap((s) => [
      s.bindings.header,
      ...s.bindings.body,
      ...s.bindings.buttons,
      ...(s.bindings.cards ?? []).flatMap((c) => [...c.body, ...c.buttons]),
    ]).filter(Boolean);
    expect(bound.filter((token) => !catalog.has(token))).toEqual([]);
  });

  it.each(SHAPES.map((s) => [s.label, s] as const))('%s', async (_label, shape) => {
    const { service, rows, graph, versions } = setup();

    // Crear: borrador en el canal conectado, con las variables elegidas.
    const created = await asStore(() => service.create({ design: shape.design, variable_bindings: shape.bindings }));
    const id = created.id as number;
    expect(rows.get(id)).toMatchObject({ store_id: STORE, social_channel_id: 5, status: 'DRAFT' });
    expect(created.design.name).toBe(shape.design.name);
    expect(versions.record).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'whatsapp', ref: String(id) }));

    // Editar y guardar: cambia el cuerpo (o la vigencia del código) y queda versión.
    const edited: WaTemplateDesign =
      shape.design.category === 'AUTHENTICATION'
        ? { ...shape.design, authentication: { ...shape.design.authentication!, code_expiration_minutes: 15 } }
        : { ...shape.design, body: { ...shape.design.body, text: `${shape.design.body.text} Gracias.` } };
    const updated = await asStore(() => service.update(id, { design: edited, variable_bindings: shape.bindings }));
    expect(updated.design).toMatchObject(
      shape.design.category === 'AUTHENTICATION'
        ? { authentication: expect.objectContaining({ code_expiration_minutes: 15 }) }
        : { body: expect.objectContaining({ text: edited.body.text }) },
    );
    expect(versions.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ channel: 'whatsapp', ref: String(id), before: expect.anything(), after: expect.anything() }),
    );

    // Enviar a Meta: pasa a revisión con el diseño guardado.
    await asStore(() => service.submit(id));
    expect(graph.create).toHaveBeenCalledWith(
      expect.objectContaining({ waba_id: 'waba-1' }),
      expect.objectContaining({ name: shape.design.name, category: shape.design.category }),
    );
    expect(rows.get(id)).toMatchObject({ status: 'PENDING', meta_template_id: 'meta-1' });

    // Aprobada por Meta (webhook): Vendix la usa en envíos, salvo autenticación.
    rows.set(id, { ...rows.get(id), status: 'APPROVED' });
    const approved = await asStore(() => service.get(id));
    expect(approved.send_blocker).toBe(shape.sendBlocker);
    if (shape.sendBlocker) return;

    const stored = rows.get(id)!;
    const params = buildWaTemplateSendParameters(stored.components, stored.variable_bindings, sampleOf, { now: 0 });
    const values = [
      params.header_text,
      ...params.body,
      ...params.buttons.map((b) => b.value),
      ...(params.carousel ?? []).flatMap((c) => [...c.body, ...c.buttons.map((b) => b.value)]),
    ].filter((v): v is string => v !== null);
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(value.trim()).not.toBe('');
      expect(value).not.toContain('{{');
    }
    expect(params.body[0]).toBe(sampleOf('customer.first_name'));
  });
});
