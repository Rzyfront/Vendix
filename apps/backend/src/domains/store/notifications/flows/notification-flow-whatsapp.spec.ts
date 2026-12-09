import { getNotificationFlow } from './notification-flow-catalog';
import {
  connectedWhatsappChannelWhere,
  waFlowProblem,
  waTemplateNumberConnected,
  waTemplateBindingsWithSlots,
  waTemplateFlowVariablesComplete,
  waTemplateUnassignedVariables,
  waTemplateVariableSlots,
} from './notification-flow-whatsapp';

const FLOW_TOKENS = new Set(['customer.first_name', 'order.number', 'order.tracking_url']);

const TEMPLATE = [
  { type: 'HEADER', format: 'TEXT', text: 'Pedido {{1}}', example: { header_text: ['ORD-1'] } },
  { type: 'BODY', text: 'Hola {{1}}, tu pedido {{2}} va en camino', example: { body_text: [['María', 'ORD-1']] } },
  {
    type: 'BUTTONS',
    buttons: [
      { type: 'URL', text: 'Seguir', url: 'https://tienda.com/{{1}}', example: ['https://tienda.com/abc'] },
      { type: 'QUICK_REPLY', text: 'Gracias' },
    ],
  },
];

describe('notification flow WhatsApp requirements (QUI-1196 · S1.8)', () => {
  it('every variable bound to data of the flow: nothing unassigned', () => {
    const bindings = {
      header: 'order.number',
      body: ['customer.first_name', 'order.number'],
      buttons: ['order.tracking_url', ''],
    };
    expect(waTemplateUnassignedVariables(TEMPLATE, bindings, FLOW_TOKENS)).toBe(0);
  });

  it('counts unbound variables (they would go out with the example as fixed text)', () => {
    const bindings = { header: '', body: ['customer.first_name', ''], buttons: [] };
    expect(waTemplateUnassignedVariables(TEMPLATE, bindings, FLOW_TOKENS)).toBe(3);
  });

  it('counts a variable bound to data this flow does not have', () => {
    const bindings = {
      header: 'order.number',
      body: ['customer.first_name', 'stay.room_number'],
      buttons: ['order.tracking_url'],
    };
    expect(waTemplateUnassignedVariables(TEMPLATE, bindings, FLOW_TOKENS)).toBe(1);
  });

  it('a template without variables needs no assignment; the older array shape is read', () => {
    expect(waTemplateUnassignedVariables([{ type: 'BODY', text: 'Gracias por tu compra' }], [], FLOW_TOKENS)).toBe(0);
    expect(
      waTemplateUnassignedVariables([{ type: 'BODY', text: 'Hola {{1}}' }], ['customer.first_name'], FLOW_TOKENS),
    ).toBe(0);
  });

  it('only a connected Meta Cloud number of the same store sends flow messages', () => {
    expect(connectedWhatsappChannelWhere(7)).toEqual({
      store_id: 7,
      channel_type: 'whatsapp',
      provider: 'meta_cloud',
      status: 'connected',
    });
  });
});

// QUI-1196: the variables of the template are assigned from the flow.
describe('WhatsApp variables of a flow template', () => {
  it('lists the slots the sender fills, with Meta example and current binding', () => {
    const slots = waTemplateVariableSlots(TEMPLATE, { header: 'order.number', body: ['', 'order.number'] });
    expect(slots).toEqual([
      { key: 'header', example: 'ORD-1', token: 'order.number' },
      { key: 'body.0', example: 'María', token: '' },
      { key: 'body.1', example: 'ORD-1', token: 'order.number' },
      { key: 'button.0', example: 'abc', token: '' },
    ]);
  });

  it('has exactly the slots the unassigned count checks', () => {
    const bindings = { header: '', body: ['customer.first_name', ''], buttons: [] };
    const slots = waTemplateVariableSlots(TEMPLATE, bindings);
    const unassigned = slots.filter((slot) => !FLOW_TOKENS.has(slot.token)).length;
    expect(unassigned).toBe(waTemplateUnassignedVariables(TEMPLATE, bindings, FLOW_TOKENS));
  });

  it('assigning slots completes the template and keeps the other bindings', () => {
    const current = { header: 'order.number', body: ['customer.first_name'], buttons: [], offer_expiration_hours: 24 };
    const next = waTemplateBindingsWithSlots(current, { 'body.1': 'order.number', 'button.0': 'order.tracking_url' });
    expect(next).toEqual({
      header: 'order.number',
      body: ['customer.first_name', 'order.number'],
      buttons: ['order.tracking_url'],
      offer_expiration_hours: 24,
    });
    expect(waTemplateUnassignedVariables(TEMPLATE, next, FLOW_TOKENS)).toBe(0);
  });

  it('carousel cards: body variables and link suffixes per card', () => {
    const carousel = [
      { type: 'BODY', text: 'Mira esto' },
      {
        type: 'CAROUSEL',
        cards: [
          {
            components: [
              { type: 'HEADER', format: 'IMAGE' },
              { type: 'BODY', text: 'Hola {{1}}', example: { body_text: [['Ana']] } },
              { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Ver', url: 'https://t.co/{{1}}', example: ['https://t.co/x'] }] },
            ],
          },
        ],
      },
    ];
    expect(waTemplateVariableSlots(carousel, {}).map((slot) => slot.key)).toEqual([
      'card.0.body.0',
      'card.0.button.0',
    ]);
    const next = waTemplateBindingsWithSlots({}, { 'card.0.body.0': 'customer.first_name' });
    expect(next.cards).toEqual([{ body: ['customer.first_name'], buttons: [] }]);
  });
});

// One readiness rule for the screen, the sender and «Requiere atención».
describe('waFlowProblem', () => {
  const ORDER = getNotificationFlow('order_shipped')!;
  const template = (status: string, body: string[]) => ({
    status,
    components: [{ type: 'BODY', text: 'Hola {{1}}', example: { body_text: [['María']] } }],
    variable_bindings: { header: '', body, buttons: [] },
    header_media: null as unknown,
  });

  it('número, luego plantilla, luego variables', () => {
    expect(waFlowProblem(ORDER, false, template('REJECTED', ['']), true)).toBe('whatsapp_disconnected');
    expect(waFlowProblem(ORDER, true, template('REJECTED', ['']), true)).toBe('template_not_approved');
    expect(waFlowProblem(ORDER, true, null, true)).toBe('template_not_approved');
    expect(waFlowProblem(ORDER, true, template('APPROVED', ['']), true)).toBe('template_variables_unassigned');
    expect(waFlowProblem(ORDER, true, template('APPROVED', ['customer.first_name']), true)).toBeNull();
  });

  it('una plantilla aprobada que Vendix no puede enviar requiere atención', () => {
    const image = {
      ...template('APPROVED', ['customer.first_name']),
      components: [
        { type: 'HEADER', format: 'IMAGE' },
        { type: 'BODY', text: 'Hola {{1}}', example: { body_text: [['María']] } },
      ],
    };
    // The header file is not kept in Vendix: every send would fail.
    expect(waFlowProblem(ORDER, true, image, true)).toBe('template_not_sendable');
    expect(waFlowProblem(ORDER, true, { ...image, header_media: { s3_key: 'store/5/wa/header.png' } }, true)).toBeNull();
  });

  it('sin revisar variables (asignación de antes de los flujos), solo número y plantilla', () => {
    expect(waFlowProblem(ORDER, true, template('APPROVED', ['']), false)).toBeNull();
  });

  it('un dato que el flujo no tiene cuenta como sin asignar', () => {
    expect(waTemplateFlowVariablesComplete(ORDER, template('APPROVED', []).components, { body: ['stay.room_number'] })).toBe(false);
  });

  describe('r11 H8: the number of the template', () => {
    const own = { ...template('APPROVED', ['customer.first_name']), social_channel_id: 2 };

    it('a template of a connected number is ready', () => {
      expect(waFlowProblem(ORDER, new Set([2]), own, true)).toBeNull();
    });

    it('a template of a number the store no longer has connected counts as disconnected', () => {
      expect(waFlowProblem(ORDER, new Set([5]), own, true)).toBe('whatsapp_disconnected');
      expect(waFlowProblem(ORDER, new Set<number>(), own, true)).toBe('whatsapp_disconnected');
    });

    it('a plain yes/no keeps working as before', () => {
      expect(waTemplateNumberConnected(true, own)).toBe(true);
      expect(waTemplateNumberConnected(false, own)).toBe(false);
    });
  });
});
