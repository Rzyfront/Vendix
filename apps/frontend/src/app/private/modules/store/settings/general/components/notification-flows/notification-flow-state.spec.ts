import {
  optimisticFlow,
  savedParamsKey,
  savedRecipientsKey,
  savedWhatsappVariablesKey,
  whatsappEnableBlocker,
  withFlowSamples,
} from './notification-flow-state';
import { NotificationFlow } from './notification-flows.interface';

function flow(overrides: Partial<NotificationFlow> = {}): NotificationFlow {
  return {
    key: 'new_order',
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
    variables: [],
    required_tokens: [],
    params: [],
    enabled_setting: null,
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

const PARAM = {
  key: 'days',
  label: 'Días',
  type: 'int' as const,
  min: 1,
  max: 30,
  default: 3,
  value: 3,
  setting: 'notifications.ap_due_soon_days',
};

describe('notification flow state (QUI-1196 r2)', () => {
  describe('optimisticFlow (H7)', () => {
    it('shows the chosen recipients and params at once', () => {
      const next = optimisticFlow(flow({ params: [PARAM] }), {
        recipients: { role_ids: [3], user_ids: [9] },
        params: { days: 7 },
      });
      expect(next.recipients).toEqual({ role_ids: [3], user_ids: [9] });
      expect(next.params[0].value).toBe(7);
    });

    it('back to today recipients with null', () => {
      const next = optimisticFlow(flow({ recipients: { role_ids: [3], user_ids: [] } }), { recipients: null });
      expect(next.recipients).toBeNull();
    });

    it('a new WhatsApp template drops the variables of the previous one', () => {
      const next = optimisticFlow(
        flow({ whatsapp_variables: [{ key: 'body.0', example: 'Ana', token: 'customer.first_name', assigned: true }] }),
        { whatsapp_template_id: 31 },
      );
      expect(next.whatsapp_template).toEqual({ template_id: 31, enabled: false });
      expect(next.whatsapp_variables).toBeNull();
    });
  });

  describe('draft keys (H7)', () => {
    it('another field saved (new copy of the flow) keeps the same recipients and params key', () => {
      const saved = flow({ recipients: { role_ids: [4, 3], user_ids: [9] }, params: [PARAM] });
      const afterEmail = { ...saved, email_enabled: true, recipients: { role_ids: [3, 4], user_ids: [9] } };
      expect(savedRecipientsKey(afterEmail)).toBe(savedRecipientsKey(saved));
      expect(savedParamsKey({ ...afterEmail, params: [{ ...PARAM }] })).toBe(savedParamsKey(saved));
    });

    it('changes when the saved value or the flow changes', () => {
      const saved = flow({ recipients: { role_ids: [3], user_ids: [] }, params: [PARAM] });
      expect(savedRecipientsKey({ ...saved, recipients: { role_ids: [3, 5], user_ids: [] } })).not.toBe(
        savedRecipientsKey(saved),
      );
      expect(savedParamsKey({ ...saved, params: [{ ...PARAM, value: 4 }] })).not.toBe(savedParamsKey(saved));
      expect(savedRecipientsKey({ ...saved, key: 'low_stock' })).not.toBe(savedRecipientsKey(saved));
    });

    it('WhatsApp variables key follows template and bindings', () => {
      const base = flow({
        whatsapp_template: { template_id: 30, enabled: false },
        whatsapp_variables: [{ key: 'body.0', example: 'Ana', token: '', assigned: false }],
      });
      const bound = {
        ...base,
        whatsapp_variables: [{ key: 'body.0', example: 'Ana', token: 'customer.first_name', assigned: true }],
      };
      expect(savedWhatsappVariablesKey({ ...base })).toBe(savedWhatsappVariablesKey(base));
      expect(savedWhatsappVariablesKey(bound)).not.toBe(savedWhatsappVariablesKey(base));
    });
  });

  describe('whatsappEnableBlocker (H6)', () => {
    const customer = (overrides: Partial<NotificationFlow>) =>
      flow({
        audience: 'customer',
        channels: { in_app: false, email: true, whatsapp: true },
        variables: [
          { token: 'customer.first_name', label: 'Nombre del cliente', sample: 'Ana' },
          { token: 'order.number', label: 'Número de orden', sample: 'ORD-1' },
        ],
        whatsapp_template: { template_id: 30, enabled: false },
        ...overrides,
      });
    const usable = new Set([30]);

    it('without template', () => {
      expect(whatsappEnableBlocker(customer({ whatsapp_template: null }), usable)).toContain('Elige una plantilla');
    });

    it('template no longer approved', () => {
      expect(whatsappEnableBlocker(customer({}), new Set())).toContain('no está aprobada');
    });

    it('variables without data of the notice', () => {
      const f = customer({
        whatsapp_variables: [
          { key: 'body.0', example: 'Ana', token: 'customer.first_name', assigned: true },
          { key: 'body.1', example: 'ORD-1', token: '', assigned: false },
        ],
      });
      expect(whatsappEnableBlocker(f, usable)).toBe('Falta asignar un dato del aviso a 1 variable de la plantilla.');
    });

    it('a required variable the template does not carry', () => {
      const f = customer({
        required_tokens: ['order.number'],
        whatsapp_variables: [{ key: 'body.0', example: 'Ana', token: 'customer.first_name', assigned: true }],
      });
      expect(whatsappEnableBlocker(f, usable)).toBe('La plantilla debe llevar: Número de orden.');
    });

    it('ready', () => {
      const f = customer({
        whatsapp_variables: [{ key: 'body.0', example: 'Ana', token: 'customer.first_name', assigned: true }],
      });
      expect(whatsappEnableBlocker(f, usable)).toBeNull();
    });
  });

  describe('withFlowSamples (H16)', () => {
    const variables = [
      { token: 'order.number', label: 'Número', sample: 'ORD-1001' },
      { token: 'customer.first_name', label: 'Nombre', sample: 'Ana <María>' },
    ];

    it('puts the samples of the notice and leaves the other tokens to the library preview', () => {
      expect(withFlowSamples('Pedido {{order.number}} de {{ store.name }}', variables, false)).toBe(
        'Pedido ORD-1001 de {{ store.name }}',
      );
    });

    it('escapes the samples inside the HTML body', () => {
      expect(withFlowSamples('<p>Hola {{customer.first_name}}</p>', variables, true)).toBe(
        '<p>Hola Ana &lt;María&gt;</p>',
      );
    });
  });
});
