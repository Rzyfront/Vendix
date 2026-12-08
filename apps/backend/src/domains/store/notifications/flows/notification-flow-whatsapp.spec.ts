import { connectedWhatsappChannelWhere, waTemplateUnassignedVariables } from './notification-flow-whatsapp';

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
