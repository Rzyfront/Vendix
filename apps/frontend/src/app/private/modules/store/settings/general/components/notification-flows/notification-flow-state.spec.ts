import {
  applyReloadedFlows,
  boundSettingWrites,
  bulkFlowScope,
  flowsSavedSince,
  lockedFlowHint,
  mergeReloadedFlows,
  notificationFlowBulkPatch,
  optimisticFlow,
  protectedFlowKeys,
  savedParamsKey,
  savedRecipientsKey,
  savedWhatsappVariablesKey,
  whatsappEnableBlocker,
  whatsappVariablesSaveBlocker,
  withFlowSamples,
} from './notification-flow-state';
import { NotificationFlow, NotificationFlowsView } from './notification-flows.interface';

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
    template_source: 'flow',
    email_note: null,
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

    it('a flow whose templates each product picks only needs the connection (r5 H1)', () => {
      expect(
        whatsappEnableBlocker(customer({ template_source: 'product', whatsapp_template: null }), usable),
      ).toBeNull();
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

  // r3 H13: without the list nothing can be said about the template.
  describe('whatsappEnableBlocker sin la lista de plantillas', () => {
    it('pide reintentar en vez de decir que no está aprobada', () => {
      const f = flow({ audience: 'customer', whatsapp_template: { template_id: 7, enabled: false } });
      expect(whatsappEnableBlocker(f, new Set(), false)).toBe(
        'No se pudieron cargar las plantillas de WhatsApp. Reintenta para activarlo.',
      );
      expect(whatsappEnableBlocker(f, new Set(), true)).toBe(
        'La plantilla no está aprobada o Vendix no puede enviarla. Elige otra.',
      );
    });
  });

  // r3 H2: «No se puede guardar con variables sin asignar».
  describe('whatsappVariablesSaveBlocker', () => {
    const slots = (...assigned: boolean[]) => assigned.map((a) => ({ assigned: a }));

    it('con WhatsApp activo no deja guardar variables sin dato', () => {
      const on = flow({ audience: 'customer', whatsapp_enabled: true });
      expect(whatsappVariablesSaveBlocker(on, slots(true, false))).toContain('la variable que falta');
      expect(whatsappVariablesSaveBlocker(on, slots(false, false))).toContain('las 2 variables que faltan');
      expect(whatsappVariablesSaveBlocker(on, slots(true, true))).toBeNull();
    });

    it('con WhatsApp apagado deja guardar una asignación parcial', () => {
      expect(whatsappVariablesSaveBlocker(flow({ whatsapp_enabled: false }), slots(false))).toBeNull();
    });
  });

  // r3 H12: a reload never overwrites a flow still being saved.
  describe('mergeReloadedFlows', () => {
    const view = (flows: NotificationFlow[]): NotificationFlowsView => ({
      audience: 'admin',
      modules: [],
      flows,
      whatsapp_connected: false,
      default_sound_id: null,
    });

    it('conserva lo que muestra la pantalla para los avisos que se están guardando', () => {
      const shown = view([flow({ key: 'a', in_app: false }), flow({ key: 'b', in_app: false })]);
      const reloaded = view([flow({ key: 'a', in_app: true }), flow({ key: 'b', in_app: true })]);
      const merged = mergeReloadedFlows(shown, reloaded, new Set(['a']));
      expect(merged.flows.map((f) => [f.key, f.in_app])).toEqual([
        ['a', false],
        ['b', true],
      ]);
    });

    it('sin guardados en curso usa la lectura nueva tal cual', () => {
      const reloaded = view([flow({ key: 'a' })]);
      expect(mergeReloadedFlows(view([]), reloaded, new Set())).toBe(reloaded);
      expect(mergeReloadedFlows(null, reloaded, new Set(['a']))).toBe(reloaded);
    });
  });

  // r5 H3: a read that started before a save finished never overwrites it.
  describe('flowsSavedSince / protectedFlowKeys', () => {
    it('only flows saved after the read started are protected', () => {
      const savedAt = new Map([
        ['old', 2],
        ['during', 7],
      ]);
      expect([...flowsSavedSince(savedAt, 5)]).toEqual(['during']);
      expect([...flowsSavedSince(savedAt, 1)].sort()).toEqual(['during', 'old']);
      expect(flowsSavedSince(savedAt, 9).size).toBe(0);
    });

    it('a stale read keeps the saved flow on the merge', () => {
      const view = (flows: NotificationFlow[]): NotificationFlowsView => ({
        audience: 'admin',
        modules: [],
        flows,
        whatsapp_connected: false,
        default_sound_id: null,
      });
      const shown = view([flow({ key: 'a', in_app: false }), flow({ key: 'b', in_app: false })]);
      const staleRead = view([flow({ key: 'a', in_app: true }), flow({ key: 'b', in_app: true })]);
      const keep = protectedFlowKeys(new Set(['b']), new Map([['a', 8]]), 5);
      expect([...keep].sort()).toEqual(['a', 'b']);
      expect(mergeReloadedFlows(shown, staleRead, keep).flows.map((f) => f.in_app)).toEqual([false, false]);
    });
  });

  // r6 H1/H2: every applied read copies the bound settings to the page.
  describe('boundSettingWrites / applyReloadedFlows', () => {
    const view = (flows: NotificationFlow[]): NotificationFlowsView => ({
      audience: 'admin',
      modules: [],
      flows,
      whatsapp_connected: false,
      default_sound_id: null,
    });
    const lowStock = (enabled: boolean) =>
      flow({ key: 'low_stock', enabled, enabled_setting: 'notifications.low_stock_alerts' });

    it('copia el interruptor ligado y los parámetros del aviso', () => {
      expect(boundSettingWrites(flow({ key: 'ap', params: [{ ...PARAM, value: 5 }] }))).toEqual([
        ['notifications.ap_due_soon_days', 5],
      ]);
      expect(boundSettingWrites(lowStock(false))).toEqual([['notifications.low_stock_alerts', false]]);
      expect(boundSettingWrites(flow())).toEqual([]);
    });

    it('acción de grupo, recarga fallida y «Volver a cargar»: la página toma el valor del servidor', () => {
      // The group action saved low_stock off at tick 3; the reload after it failed.
      const shown = view([lowStock(true)]);
      const savedAt = new Map([['low_stock', 3]]);
      // «Volver a cargar» starts its read at tick 5 and the server answers off.
      const keep = protectedFlowKeys(new Set(), savedAt, 5);
      const applied = applyReloadedFlows(shown, view([lowStock(false)]), keep);
      expect(applied.view.flows[0].enabled).toBe(false);
      expect(applied.bound).toEqual([['notifications.low_stock_alerts', false]]);
    });

    it('un aviso guardado después de empezar la lectura no copia el valor viejo', () => {
      const shown = view([lowStock(false)]);
      const keep = protectedFlowKeys(new Set(), new Map([['low_stock', 8]]), 5);
      const applied = applyReloadedFlows(shown, view([lowStock(true)]), keep);
      expect(applied.view.flows[0].enabled).toBe(false);
      expect(applied.bound).toEqual([]);
    });
  });

  describe('notificationFlowBulkPatch (S1.12)', () => {
    it('cada acción por grupo envía solo su cambio', () => {
      expect(notificationFlowBulkPatch('enable', 'x')).toEqual({ enabled: true });
      expect(notificationFlowBulkPatch('disable', 'x')).toEqual({ enabled: false });
      expect(notificationFlowBulkPatch('in_app_on', 'x')).toEqual({ in_app: true });
      expect(notificationFlowBulkPatch('in_app_off', 'x')).toEqual({ in_app: false });
      expect(notificationFlowBulkPatch('email_on', 'x')).toEqual({ email_enabled: true });
      expect(notificationFlowBulkPatch('email_off', 'x')).toEqual({ email_enabled: false });
      expect(notificationFlowBulkPatch('sound', 'none')).toEqual({ sound: 'none' });
    });
  });
});

describe('lockedFlowHint (r4 H3)', () => {
  const channels = (email: boolean) => ({ in_app: true, email, whatsapp: false });

  it('names only what a staff locked flow still lets change', () => {
    expect(lockedFlowHint({ audience: 'admin', takes_sound: true, channels: channels(true), templates: true })).toBe(
      'Puedes cambiar su sonido y su correo.',
    );
    expect(lockedFlowHint({ audience: 'admin', takes_sound: true, channels: channels(false), templates: false })).toBe(
      'Puedes cambiar su sonido.',
    );
    expect(lockedFlowHint({ audience: 'admin', takes_sound: false, channels: channels(false), templates: false })).toBe('');
  });

  it('offers the template of a locked customer email only when it takes one', () => {
    expect(lockedFlowHint({ audience: 'customer', takes_sound: false, channels: channels(true), templates: true })).toBe(
      'Puedes elegir la plantilla del correo.',
    );
    expect(lockedFlowHint({ audience: 'customer', takes_sound: false, channels: channels(true), templates: false })).toBe('');
  });
});

describe('bulkFlowScope (r4 H6)', () => {
  it('takes only the flows of the group whose module is active in the store', () => {
    const flows = [
      flow({ key: 'a', module: 'sales' }),
      flow({ key: 'b', module: 'sales', module_keys: ['scheduled_orders'] }),
      flow({ key: 'c', module: 'inventory' }),
    ];
    const scope = bulkFlowScope(flows, 'sales', (f) => f.key !== 'b');
    expect(scope).toEqual({ flow_keys: ['a'], inactive: 1 });
  });

  it('an empty group sends no key', () => {
    expect(bulkFlowScope([flow({ key: 'a', module: 'sales' })], 'other', () => true)).toEqual({
      flow_keys: [],
      inactive: 0,
    });
  });
});
