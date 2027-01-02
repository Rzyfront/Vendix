import * as advertising from '../../../../messaging/advertising-window';
import {
  WorkflowAgentTemplatesService,
  filledTemplateText,
  sentTemplateValues,
  templateParameters,
  templateText,
} from './workflow-agent-templates.service';

/** QUI-1547 · Approved templates «Responder con IA» may answer with. */
const BOUND = { header: '', body: ['customer.first_name', 'order.number'], buttons: [] };
const row = (name: string, category = 'UTILITY', text = 'Hola {{1}}, escribe tu {{2}}.', bindings: unknown = BOUND) => ({
  template: { name, language: 'es_CO', category },
  components: [{ type: 'BODY', text, example: { body_text: [['María', 'pedido']] } }],
  variable_bindings: bindings,
  header_media: null,
});

function setup(rows: ReturnType<typeof row>[], chat: Record<string, unknown> | null, consent: string | null = null) {
  const prisma = {
    crm_conversations: { findFirst: jest.fn(async () => chat) },
    store_users: { findFirst: jest.fn(async () => ({ whatsapp_consent: consent })) },
  };
  const service = new WorkflowAgentTemplatesService(
    prisma as never,
    { listSendable: async () => ({ connected: true, rows }) } as never,
    { resolve: async () => ({}) } as never,
  );
  return { prisma, service };
}
const CHAT = { customer_id: null, contact_name: 'Ana Ríos', contact_address: '+573001112233' };

describe('QUI-1547 · WorkflowAgentTemplatesService', () => {
  beforeEach(() => jest.spyOn(advertising, 'advertisingWaitsUntil').mockReturnValue(null));
  afterEach(() => jest.restoreAllMocks());

  it('fills what the store knows with the WhatsApp profile and leaves the rest to the AI', async () => {
    const { service } = setup([row('saludo')], CHAT);
    const [template] = await service.list(3, 31);
    expect(template.fields.map((f) => [f.key, f.value])).toEqual([['body.0', 'Ana'], ['body.1', '']]);
    expect(templateText(template.design)).toBe('Hola {{1}}, escribe tu {{2}}.');
    const parameters = templateParameters(template, { 'body.1': 'dirección', 'body.9': 'x' });
    expect(parameters).toEqual([{ key: 'body.0', value: 'Ana' }, { key: 'body.1', value: 'dirección' }]);
    expect(filledTemplateText(template, parameters)).toBe('Hola Ana, escribe tu dirección.');
  });

  it('puts first the ones the rules name', async () => {
    const { service } = setup([row('a'), row('saludo_pedido')], CHAT);
    const names = (await service.list(3, 31, 'Saluda con saludo_pedido')).map((t) => t.name);
    expect(names).toEqual(['saludo_pedido', 'a']);
  });

  it('leaves advertising out at forbidden hours and for who asked not to receive it', async () => {
    const rows = [row('promo', 'MARKETING'), row('saludo')];
    const names = async (t: ReturnType<typeof setup>) => (await t.service.list(3, 31)).map((x) => x.name);
    await expect(names(setup(rows, CHAT))).resolves.toEqual(['promo', 'saludo']);
    await expect(names(setup(rows, { ...CHAT, customer_id: 9 }, 'opted_out'))).resolves.toEqual(['saludo']);
    jest.spyOn(advertising, 'advertisingWaitsUntil').mockReturnValue(new Date());
    await expect(names(setup(rows, CHAT))).resolves.toEqual(['saludo']);
  });

  it('a test of the step has no chat: no variable is known', async () => {
    // Synced from Meta: without bindings its examples are never sent as values.
    const { service, prisma } = setup([row('saludo'), row('de_meta', 'UTILITY', undefined, null)], CHAT);
    const templates = await service.list(3, null);
    expect(prisma.crm_conversations.findFirst).not.toHaveBeenCalled();
    expect(templates.flatMap((t) => t.fields.map((f) => f.value))).toEqual(['', '', '', '']);
  });

  it('review r21 (M6): unlinked WhatsApp contact who sent BAJA does not get MARKETING templates', async () => {
    const rows = [row('promo', 'MARKETING'), row('saludo')];
    const { service, prisma } = setup(rows, CHAT);
    (prisma as any).crm_messages = {
      findMany: jest.fn(async () => [{ body: 'BAJA', origin_key: 'whatsapp_keyword', sent_at: new Date(), created_at: new Date() }]),
    };
    const names = (await service.list(3, 31)).map((t) => t.name);
    expect(names).toEqual(['saludo']);
  });

  it('review r21 (m3): renders and reads carousel card body variables', () => {
    const design = {
      name: 'carrusel',
      language: 'es_CO',
      category: 'UTILITY' as const,
      header: null,
      body: { text: 'Hola {{1}}', examples: ['Ana'] },
      footer: null,
      buttons: [],
      carousel: {
        cards: [
          { header: { format: 'IMAGE' as const }, body: { text: 'Total {{1}}', examples: ['$50.000'] }, buttons: [] },
          { header: { format: 'IMAGE' as const }, body: { text: 'Envío {{1}}', examples: ['Gratis'] }, buttons: [] },
        ],
      },
    };
    const tpl = {
      name: 'carrusel',
      language: 'es_CO',
      design,
      fields: [
        { key: 'body.0', label: 'Variable 1', example: '', value: '' },
        { key: 'card.0.body.0', label: 'Tarjeta 1, variable 1', example: '', value: '' },
        { key: 'card.1.body.0', label: 'Tarjeta 2, variable 1', example: '', value: '' },
      ],
    };
    const rendered = filledTemplateText(tpl, [
      { key: 'body.0', value: 'Ana' },
      { key: 'card.0.body.0', value: '$50.000' },
      { key: 'card.1.body.0', value: 'Gratis' },
    ]);
    expect(rendered).toBe('Hola Ana\nTarjeta 1: Total $50.000\nTarjeta 2: Envío Gratis');
    expect(
      templateText(
        design,
        sentTemplateValues({ variables: ['Ana'], carousel: [{ body: ['$50.000'] }, { body: ['Gratis'] }] }),
      ),
    ).toBe(rendered);
  });
});
