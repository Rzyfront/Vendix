import {
  flowChannelActive,
  flowGroupCounter,
  flowKeywordHits,
  flowMatchesCriteria,
  groupFlows,
  hasFlowCriteria,
  isFlowModuleActive,
} from './notification-flow-finder';
import { NotificationFlow, NotificationFlowModule } from './notification-flows.interface';

function flow(overrides: Partial<NotificationFlow>): NotificationFlow {
  return {
    key: 'k',
    audience: 'admin',
    module: 'sales',
    name: 'Nueva orden',
    description: 'Cuando entra una venta.',
    keywords: [],
    channels: { in_app: true, email: true, whatsapp: false },
    delivery: 'broadcast',
    default_recipients: 'all_staff',
    lock: null,
    module_keys: [],
    templates: true,
    template_source: 'flow',
    email_note: null,
    default_email: true,
    variables: [],
    required_tokens: [],
    params: [],
    enabled_setting: null,
    takes_sound: true,
    enabled: true,
    in_app: true,
    sound: 'default',
    email_enabled: false,
    email_template: null,
    whatsapp_enabled: false,
    whatsapp_template: null,
    whatsapp_variables: null,
    recipients: null,
    needs_attention: false,
    attention_reason: null,
    attention_since: null,
    ...overrides,
  };
}

const MODULES: NotificationFlowModule[] = [
  { key: 'sales', label: 'Ventas y órdenes', module_keys: ['orders'] },
  { key: 'purchasing', label: 'Compras y proveedores', module_keys: ['purchases'] },
  { key: 'restaurant', label: 'Restaurante', module_keys: ['restaurant_ops'] },
];

const FLOWS = [
  flow({ key: 'new_order', name: 'Nueva orden', keywords: ['venta'] }),
  flow({
    key: 'order_cancelled',
    name: 'Orden cancelada',
    description: 'Cuando se anula una orden.',
    email_enabled: true,
  }),
  flow({
    key: 'ap_due',
    module: 'purchasing',
    name: 'Cuota por vencer',
    description: 'Pago pendiente.',
    keywords: ['proveedor', 'cuentas por pagar'],
    enabled: false,
  }),
  flow({
    key: 'waiter_call',
    module: 'restaurant',
    name: 'Llamado al mesero',
    description: 'Un cliente llama desde la mesa.',
    module_keys: ['restaurant_ops'],
    needs_attention: true,
  }),
];

const keys = (list: NotificationFlow[]) => list.map((f) => f.key);

describe('notification-flow-finder (QUI-1196 §6)', () => {
  it('searches name, description and keywords without accents', () => {
    expect(keys(FLOWS.filter((f) => flowMatchesCriteria(f, { search: 'cancel' })))).toEqual([
      'order_cancelled',
    ]);
    expect(keys(FLOWS.filter((f) => flowMatchesCriteria(f, { search: 'proveedor' })))).toEqual([
      'ap_due',
    ]);
    expect(keys(FLOWS.filter((f) => flowMatchesCriteria(f, { search: 'MESA' })))).toEqual([
      'waiter_call',
    ]);
    expect(keys(FLOWS.filter((f) => flowMatchesCriteria(f, { search: 'anulá' })))).toEqual([
      'order_cancelled',
    ]);
  });

  it('combines module, channel, status and attention filters', () => {
    expect(
      keys(FLOWS.filter((f) => flowMatchesCriteria(f, { module: 'sales', channel: 'email' }))),
    ).toEqual(['order_cancelled']);
    expect(keys(FLOWS.filter((f) => flowMatchesCriteria(f, { status: 'inactive' })))).toEqual([
      'ap_due',
    ]);
    expect(keys(FLOWS.filter((f) => flowMatchesCriteria(f, { attention: true })))).toEqual([
      'waiter_call',
    ]);
    expect(
      keys(FLOWS.filter((f) => flowMatchesCriteria(f, { attention: true, status: 'inactive' }))),
    ).toEqual([]);
  });

  it('counts a channel as active only while the flow is on', () => {
    expect(flowChannelActive(flow({ in_app: true }), 'in_app')).toBe(true);
    expect(flowChannelActive(flow({ enabled: false, in_app: true }), 'in_app')).toBe(false);
    expect(flowChannelActive(flow({ whatsapp_enabled: true }), 'whatsapp')).toBe(false);
    expect(
      flowChannelActive(
        flow({ channels: { in_app: false, email: false, whatsapp: true }, whatsapp_enabled: true }),
        'whatsapp',
      ),
    ).toBe(true);
  });

  it('does not count WhatsApp as active while the store is disconnected', () => {
    const on = flow({ channels: { in_app: false, email: false, whatsapp: true }, whatsapp_enabled: true });
    expect(flowChannelActive(on, 'whatsapp', true)).toBe(true);
    expect(flowChannelActive(on, 'whatsapp', false)).toBe(false);
    expect(flowChannelActive(flow({ in_app: true }), 'in_app', false)).toBe(true);
    expect(flowMatchesCriteria(on, { channel: 'whatsapp' }, false)).toBe(false);
    expect(flowMatchesCriteria(on, { channel: 'whatsapp' }, true)).toBe(true);
    expect(groupFlows(MODULES, [on], { channel: 'whatsapp' }, () => true, false)).toEqual([]);
  });

  it('knows when there is something to clear', () => {
    expect(hasFlowCriteria({})).toBe(false);
    expect(hasFlowCriteria({ search: '   ' })).toBe(false);
    expect(hasFlowCriteria({ attention: true })).toBe(true);
    expect(hasFlowCriteria({ module: 'sales' })).toBe(true);
  });

  it('follows the active modules of the store like the menu', () => {
    const restaurantOnly = (key: string) => key === 'restaurant_ops';
    expect(isFlowModuleActive({ module_keys: [] }, () => false)).toBe(true);
    expect(isFlowModuleActive({ module_keys: ['restaurant_ops'] }, restaurantOnly)).toBe(true);
    expect(isFlowModuleActive({ module_keys: ['orders'] }, restaurantOnly)).toBe(false);
  });

  it('groups in catalog order with the counter over the whole group', () => {
    const groups = groupFlows(MODULES, FLOWS, { search: 'orden' }, () => true);
    expect(groups.map((g) => g.key)).toEqual(['sales']);
    expect(keys(groups[0].flows)).toEqual(['new_order', 'order_cancelled']);
    expect(flowGroupCounter(groups[0])).toBe('2 de 2 activas');

    const all = groupFlows(MODULES, FLOWS, {}, (f) => f.module !== 'restaurant');
    expect(all.map((g) => g.key)).toEqual(['sales', 'purchasing', 'restaurant']);
    expect(flowGroupCounter(all[1])).toBe('0 de 1 activa');
    expect(all.find((g) => g.key === 'restaurant')?.inactive).toBe(true);
    // Shown with «Mostrar también módulos no activos»: switched on, but it sends nothing.
    expect(flowGroupCounter(all.find((g) => g.key === 'restaurant')!)).toBe('0 de 1 activa');
    expect(all.find((g) => g.key === 'sales')?.inactive).toBe(false);
  });

  // QUI-1196: a flow found only by a keyword shows which one matched.
  it('lists the keywords that matched when the name and description do not', () => {
    const delivery = flow({
      name: 'Pedido en camino',
      description: 'Cuando sale el repartidor.',
      keywords: ['Domicilio', 'envío', 'reparto'],
    });
    expect(flowKeywordHits(delivery, 'domicilio')).toEqual(['Domicilio']);
    expect(flowKeywordHits(delivery, 'envio')).toEqual(['envío']);
    expect(flowKeywordHits(delivery, 'camino')).toEqual([]);
    expect(flowKeywordHits(delivery, 'repart')).toEqual([]);
    expect(flowKeywordHits(delivery, '')).toEqual([]);
  });

  describe('search by words', () => {
    const due = flow({
      key: 'supplier_payment_due',
      name: 'Cuota a proveedor por vencer',
      description: 'Cuando una cuota de una cuenta por pagar está por vencer.',
      keywords: ['cxp'],
    });
    const cancelled = flow({ key: 'order_cancelled', name: 'Orden cancelada', keywords: ['anulada'] });

    it('finds a name with the words apart', () => {
      expect(flowMatchesCriteria(due, { search: 'cuota proveedor' })).toBe(true);
      expect(flowMatchesCriteria(due, { search: 'proveedor cuota' })).toBe(true);
      expect(flowMatchesCriteria(cancelled, { search: 'cuota proveedor' })).toBe(false);
    });

    it('needs every word, each in any field', () => {
      expect(flowMatchesCriteria(due, { search: 'proveedor cxp' })).toBe(true);
      expect(flowMatchesCriteria(due, { search: 'proveedor anulada' })).toBe(false);
      expect(flowMatchesCriteria(cancelled, { search: 'cancel anulada' })).toBe(true);
    });

    it('keeps the single-word examples of the ticket', () => {
      expect(flowMatchesCriteria(cancelled, { search: 'cancel' })).toBe(true);
      expect(flowMatchesCriteria(due, { search: 'proveedor' })).toBe(true);
    });

    it('shows keywords only when the words are not already in name and description', () => {
      expect(flowKeywordHits(due, 'cuota cxp')).toEqual(['cxp']);
      expect(flowKeywordHits(due, 'cuota proveedor')).toEqual([]);
    });
  });
});
