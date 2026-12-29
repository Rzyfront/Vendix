import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { freezeDate } from '../../../../../testing/freeze-date';
import { WhatsappTemplatesService } from '../templates/whatsapp-templates.service';
import { CrmInboxTemplatesController } from './crm-inbox-templates.controller';
import { CrmInboxTemplatesService } from './crm-inbox-templates.service';

const row = (id: number, components: unknown[], variable_bindings: unknown = [], header_media: unknown = null) => ({
  id,
  name: `plantilla_${id}`,
  language: 'es_CO',
  category: 'MARKETING',
  status: 'APPROVED',
  is_active: true,
  components,
  variable_bindings,
  header_media,
});
const BODY = (text: string, ...examples: string[]) => ({
  type: 'BODY',
  text,
  ...(examples.length ? { example: { body_text: [examples] } } : {}),
});

function setup(rows: ReturnType<typeof row>[], conversation: Record<string, unknown> = {}, connected = true) {
  const prisma = {
    social_channels: { findFirst: jest.fn(async () => (connected ? { id: 5 } : null)) },
    crm_message_templates: { findMany: jest.fn(async () => rows) },
  };
  const templates = new WhatsappTemplatesService(
    prisma as never,
    {} as never,
    {} as never,
    { getPresignedUrl: jest.fn(async (key: string) => `https://signed/${key}`) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const conversations = {
    findOne: jest.fn(async () => ({
      customer: { id: 7, first_name: 'Ana', last_name: 'Pérez' },
      contact_name: '🔥 Anita',
      contact_address: '+573001112233',
      contact_hidden_phone: false,
      ...conversation,
    })),
  };
  const tokens = {
    resolve: jest.fn(async (_store: number, refs: { customer_id?: number | null }) => ({
      customer: refs.customer_id ? { first_name: 'Ana', full_name: 'Ana Pérez' } : {},
      store: { name: 'Mi Tienda' },
    })),
  };
  const service = new CrmInboxTemplatesService(conversations as never, templates, tokens as never);
  return { service, prisma, conversations, tokens };
}

describe('QUI-1337 · plantillas que ofrece la Bandeja', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 10, user_id: 2 } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('la lista pide el mismo permiso que responder, ninguno de Plantillas', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, CrmInboxTemplatesController.prototype.list)).toEqual([
      'store:crm_inbox:manage',
    ]);
  });

  it('solo pide las aprobadas y activas del canal conectado', async () => {
    const { service, prisma } = setup([]);
    await expect(service.list(4)).resolves.toMatchObject({ connected: true, hidden_count: 0, templates: [] });
    expect(prisma.crm_message_templates.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { social_channel_id: 5, status: 'APPROVED', is_active: true } }),
    );
  });

  it('sin WhatsApp conectado lo dice', async () => {
    const { service } = setup([], {}, false);
    await expect(service.list(4)).resolves.toMatchObject({ connected: false, templates: [] });
  });

  it('una conversación que no puede ver no da la lista', async () => {
    const { service, conversations, prisma } = setup([]);
    conversations.findOne.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.CRM_INBOX_001));
    await expect(service.list(4)).rejects.toMatchObject({ errorCode: 'CRM_INBOX_001' });
    expect(prisma.crm_message_templates.findMany).not.toHaveBeenCalled();
  });

  it('pone lo conocido, deja vacío lo desconocido y nunca envía el ejemplo de Meta como dato', async () => {
    const { service } = setup([
      row(
        1,
        [
          { type: 'HEADER', format: 'TEXT', text: 'Para {{1}}', example: { header_text: ['María'] } },
          BODY('Hola {{1}}, tu pedido {{2}} de {{3}} llega {{4}}. {{5}} fin', 'María', 'ORD-1', 'Demo', 'hoy', 'x'),
          { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Ok' }, { type: 'URL', text: 'Ver', url: 'https://t.co/{{1}}', example: ['https://t.co/abc'] }] },
        ],
        { header: 'customer.full_name', body: ['customer.first_name', 'order.number', 'store.name', ''], buttons: [] },
      ),
    ]);
    const { templates } = await service.list(4);
    expect(templates[0].fields).toEqual([
      { key: 'header', label: 'Encabezado · Cliente: Nombre completo', example: 'María', value: 'Ana Pérez' },
      { key: 'body.0', label: 'Variable 1 · Cliente: Nombre', example: 'María', value: 'Ana' },
      { key: 'body.1', label: 'Variable 2 · Orden: Número', example: 'ORD-1', value: '' },
      { key: 'body.2', label: 'Variable 3 · Tienda: Nombre', example: 'Demo', value: 'Mi Tienda' },
      // Fixed text chosen in Plantillas.
      { key: 'body.3', label: 'Variable 4', example: 'hoy', value: 'hoy' },
      // Nothing configured: a hint only.
      { key: 'body.4', label: 'Variable 5', example: 'x', value: '' },
      { key: 'button.1', label: 'Final del enlace «Ver»', example: 'abc', value: '' },
    ]);
  });

  it('sin cliente vinculado usa el nombre del perfil de WhatsApp, sin emojis', async () => {
    const { service, tokens } = setup(
      [row(1, [BODY('Hola {{1}}, escríbenos.', 'María')], ['customer.first_name'])],
      { customer: null },
    );
    const { templates } = await service.list(4);
    expect(tokens.resolve).toHaveBeenCalledWith(10, { customer_id: null });
    expect(templates[0].fields[0].value).toBe('Anita');
  });

  it('QUI-1495: dice cuándo sale una de publicidad enviada ahora', async () => {
    freezeDate('2026-10-25T15:00:00Z');
    const { service } = setup([]);
    expect((await service.list(4)).advertising_waits_until).toEqual(new Date('2026-10-26T12:00:00Z'));
    freezeDate('2026-10-26T15:00:00Z');
    expect((await service.list(4)).advertising_waits_until).toBeNull();
    jest.useRealTimers();
  });

  it('las que Vendix no puede enviar se cuentan aparte', async () => {
    const { service } = setup([
      row(1, [{ type: 'HEADER', format: 'IMAGE' }, BODY('Hola')]),
      row(2, [BODY('Hola {{nombre}}, bienvenido')]),
      row(3, [{ type: 'HEADER', format: 'IMAGE' }, BODY('Hola')], [], { format: 'IMAGE', s3_key: 'a.png' }),
    ]);
    const result = await service.list(4);
    expect(result.hidden_count).toBe(2);
    expect(result.templates.map((t) => t.id)).toEqual([3]);
    expect(result.templates[0].design.header?.media_url).toBe('https://signed/a.png');
  });

  it('carrusel: un campo por variable de cada tarjeta', async () => {
    const card = (text: string) => ({
      components: [
        { type: 'HEADER', format: 'IMAGE' },
        BODY(text, 'Café'),
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Lo quiero' }] },
      ],
    });
    const { service } = setup([
      row(1, [BODY('Mira:'), { type: 'CAROUSEL', cards: [card('Lleva {{1}} hoy'), card('Solo hoy')] }], [], {
        cards: [{ s3_key: 'a.png' }, { s3_key: 'b.png' }],
      }),
    ]);
    const { templates } = await service.list(4);
    expect(templates[0].fields).toEqual([
      { key: 'card.0.body.0', label: 'Tarjeta 1, variable 1', example: 'Café', value: '' },
    ]);
  });
});
