import {
  applyReloadedFlows,
  boundSettingWrites,
  bulkActionApplies,
  bulkConfirmMessage,
  bulkFlowScope,
  bulkResultMessage,
  flowCanChooseRecipients,
  flowPlayedSound,
  flowRecipientsResetLabel,
  flowRecipientsText,
  hasFlowDraft,
  pruneFlowDraft,
  savedTemplateLabel,
  templateListState,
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

describe('notification flow state (QUI-1196)', () => {
  describe('optimisticFlow', () => {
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

  describe('draft keys', () => {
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

  describe('whatsappEnableBlocker', () => {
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

    it('a flow whose templates each product picks only needs the connection', () => {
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

  describe('withFlowSamples', () => {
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

  // without the list nothing can be said about the template.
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

  // «No se puede guardar con variables sin asignar».
  describe('whatsappVariablesSaveBlocker', () => {
    const slots = (...assigned: boolean[]) => assigned.map((a) => ({ assigned: a }));

    it('no deja guardar variables sin dato, con WhatsApp activo o apagado', () => {
      expect(whatsappVariablesSaveBlocker(slots(true, false))).toContain('la variable que falta');
      expect(whatsappVariablesSaveBlocker(slots(false, false))).toContain('las 2 variables que faltan');
      expect(whatsappVariablesSaveBlocker(slots(true, true))).toBeNull();
    });
  });

  // a reload never overwrites a flow still being saved.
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

  // a read that started before a save finished never overwrites it.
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

  // every applied read copies the bound settings to the page.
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

describe('lockedFlowHint', () => {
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

describe('bulkFlowScope', () => {
  it('takes only the flows of the group whose module is active in the store', () => {
    const flows = [
      flow({ key: 'a', module: 'sales' }),
      flow({ key: 'b', module: 'sales', module_keys: ['scheduled_orders'] }),
      flow({ key: 'c', module: 'inventory' }),
    ];
    const scope = bulkFlowScope(flows, 'sales', (f) => f.key !== 'b');
    expect(scope).toEqual({ flow_keys: ['a'], inactive: 1, unaffected: 0 });
  });

  it('an empty group sends no key', () => {
    expect(bulkFlowScope([flow({ key: 'a', module: 'sales' })], 'other', () => true)).toEqual({
      flow_keys: [],
      inactive: 0,
      unaffected: 0,
    });
  });

  it('with an action, counts only the flows it changes: no lock when switching off, the channel, the sound', () => {
    const flows = [
      flow({ key: 'a', module: 'sales', takes_sound: true }),
      flow({ key: 'locked', module: 'sales', lock: { kind: 'mandatory', reason: 'x' }, takes_sound: false }),
      flow({ key: 'no_bell', module: 'sales', channels: { in_app: false, email: true, whatsapp: false }, takes_sound: false }),
    ];
    expect(bulkFlowScope(flows, 'sales', () => true, 'disable')).toEqual({
      flow_keys: ['a', 'no_bell'],
      inactive: 0,
      unaffected: 1,
    });
    expect(bulkFlowScope(flows, 'sales', () => true, 'sound').flow_keys).toEqual(['a']);
    expect(bulkFlowScope(flows, 'sales', () => true, 'in_app_off').flow_keys).toEqual(['a']);
    expect(bulkFlowScope(flows, 'sales', () => true, 'whatsapp_off').flow_keys).toEqual([]);
  });

  it('a group already in the target state offers and counts nothing', () => {
    const on = [
      flow({ key: 'a', module: 'sales', enabled: true, in_app: true, email_enabled: true, sound: 'bell' }),
      flow({ key: 'b', module: 'sales', enabled: true, in_app: true, email_enabled: true, sound: 'bell' }),
    ];
    for (const action of ['enable', 'in_app_on', 'email_on'] as const) {
      expect(bulkFlowScope(on, 'sales', () => true, action)).toEqual({ flow_keys: [], inactive: 0, unaffected: 2 });
    }
    expect(bulkFlowScope(on, 'sales', () => true, 'sound', 'bell').flow_keys).toEqual([]);
    expect(bulkFlowScope(on, 'sales', () => true, 'sound', 'chime').flow_keys).toEqual(['a', 'b']);
    expect(bulkFlowScope(on, 'sales', () => true, 'disable').flow_keys).toEqual(['a', 'b']);

    const off = [
      flow({ key: 'a', module: 'sales', enabled: false, in_app: false, email_enabled: false }),
      flow({ key: 'b', module: 'sales', enabled: true, in_app: true, email_enabled: false }),
    ];
    expect(bulkFlowScope(off, 'sales', () => true, 'enable').flow_keys).toEqual(['a']);
    expect(bulkFlowScope(off, 'sales', () => true, 'disable').flow_keys).toEqual(['b']);
    expect(bulkFlowScope(off, 'sales', () => true, 'in_app_on').flow_keys).toEqual(['a']);
    expect(bulkFlowScope(off, 'sales', () => true, 'email_off').flow_keys).toEqual([]);
    expect(bulkFlowScope(off, 'sales', () => true, 'email_on').flow_keys).toEqual(['a', 'b']);
  });

  it('a customer lock keeps its email on; a staff lock lets its email go off', () => {
    const customer = flow({ key: 'c', module: 'm', audience: 'customer', lock: { kind: 'mandatory', reason: 'x' } });
    const staff = flow({ key: 's', module: 'm', audience: 'admin', lock: { kind: 'critical', reason: 'x' } });
    expect(bulkActionApplies({ ...customer, email_enabled: true }, 'email_off')).toBe(false);
    expect(bulkActionApplies({ ...staff, email_enabled: true }, 'email_off')).toBe(true);
  });

  describe('template lists while loading', () => {
    it('tells loading from failed and loaded', () => {
      expect(templateListState(false, false)).toBe('loading');
      expect(templateListState(false, true)).toBe('failed');
      expect(templateListState(true, false)).toBe('loaded');
    });

    it('does not call a saved template missing before the list arrives', () => {
      expect(savedTemplateLabel(undefined, 'loading')).toBe('Cargando plantillas…');
      expect(savedTemplateLabel(undefined, 'failed')).toBe('Plantilla guardada (no se pudo cargar la lista)');
      expect(savedTemplateLabel(undefined, 'loaded')).toBe('Plantilla guardada (ya no existe)');
      expect(savedTemplateLabel('Aviso', 'loaded')).toBe('Aviso (inactiva)');
    });

    it('does not compute a WhatsApp blocker from a list still loading', () => {
      const f = flow({ audience: 'customer', whatsapp_template: { template_id: 7, enabled: false } });
      expect(whatsappEnableBlocker(f, new Set(), true, true)).toBe('Cargando plantillas…');
      // Without a template the answer does not depend on the list.
      expect(whatsappEnableBlocker(flow({ audience: 'customer' }), new Set(), true, true)).toContain(
        'Elige una plantilla',
      );
      // Products pick their own template: only the connection matters.
      expect(
        whatsappEnableBlocker(flow({ audience: 'customer', template_source: 'product' }), new Set(), true, true),
      ).toBeNull();
    });
  });

  describe('who receives a notice', () => {
    it('live notices are not stored nor limited', () => {
      const f = flow({ delivery: 'live', channels: { in_app: true, email: false, whatsapp: false } });
      expect(flowRecipientsText(f)).toBe(
        'Aparece en los paneles del personal abiertos en ese momento; no se guarda ni se puede limitar a algunos roles o personas.',
      );
      expect(flowCanChooseRecipients(f)).toBe(false);
    });

    it('targeted notices that are not locked take copies', () => {
      const f = flow({ delivery: 'targeted', default_recipients: 'flow_owner' });
      expect(flowRecipientsText(f)).toBe(
        'Le llega a la persona relacionada con el aviso (por ejemplo, el responsable de la tarea o quien atiende la mesa). Además, puedes enviar una copia a estos roles o personas:',
      );
      expect(flowCanChooseRecipients(f)).toBe(true);
      expect(flowRecipientsResetLabel(f)).toBe('Quitar las copias');
      expect(flowRecipientsResetLabel(flow({}))).toBe('Volver a todo el personal');
    });

    it('locked targeted notices keep today text; unlocked store_admins offers copies', () => {
      const locked = flow({
        delivery: 'targeted',
        default_recipients: 'store_admins',
        lock: { kind: 'critical', reason: 'x' },
      });
      expect(flowCanChooseRecipients(locked)).toBe(false);
      expect(flowRecipientsText(locked)).toBe('Les llega a los dueños y administradores de la tienda. No se cambia aquí.');

      const pqr = flow({
        delivery: 'targeted',
        default_recipients: 'store_admins',
        lock: null,
      });
      expect(flowCanChooseRecipients(pqr)).toBe(true);
      expect(flowRecipientsText(pqr)).toBe(
        'Les llega a los dueños y administradores de la tienda. Además, puedes enviar una copia a estos roles o personas:',
      );
    });

    it('broadcast keeps today text and selectors', () => {
      expect(flowCanChooseRecipients(flow({}))).toBe(true);
      expect(flowRecipientsText(flow({}))).toContain('Sin elegir roles ni personas');
      expect(flowCanChooseRecipients(flow({ lock: { kind: 'critical', reason: 'x' } }))).toBe(false);
      expect(flowRecipientsText(flow({ lock: { kind: 'critical', reason: 'x' } }))).toContain('con candado');
    });

    it('the email-only critical notice reaches the staff with an email', () => {
      const f = flow({ delivery: 'email_only', channels: { in_app: false, email: true, whatsapp: false } });
      expect(flowRecipientsText(f)).toBe('Con el correo encendido, le llega a todo el personal de la tienda con correo.');
      expect(flowCanChooseRecipients(f)).toBe(false);
    });

    it('a notice with no bell and no email is mailed by Vendix to the organization', () => {
      const f = flow({ channels: { in_app: false, email: false, whatsapp: false } });
      expect(flowRecipientsText(f)).toBe('Vendix lo envía al correo de la cuenta de la organización.');
    });
  });

  describe('Apagar WhatsApp por grupo', () => {
    it('sends only whatsapp_enabled false', () => {
      expect(notificationFlowBulkPatch('whatsapp_off', 'default')).toEqual({ whatsapp_enabled: false });
    });
  });

  describe('flow drafts (survive collapse and filters)', () => {
    it('keeps slices that differ from the saved flow and drops matching or stale slices', () => {
      const saved = flow({
        params: [PARAM],
        whatsapp_template: { template_id: 30, enabled: false },
        whatsapp_variables: [{ key: 'body.0', example: 'Ana', token: '', assigned: false }],
      });
      const draft = {
        recipients: { savedKey: savedRecipientsKey(saved), role_ids: [3], user_ids: [] },
        params: { savedKey: savedParamsKey(saved), values: { days: 7 } },
        variables: { savedKey: savedWhatsappVariablesKey(saved), values: { 'body.0': 'customer.first_name' } },
      };
      expect(hasFlowDraft(draft, saved)).toBe(true);
      expect(pruneFlowDraft(draft, saved)).toEqual(draft);

      // Saving params on the server drops only the params slice; recipients and variables stay.
      const afterParams = { ...saved, params: [{ ...PARAM, value: 7 }] };
      expect(pruneFlowDraft(draft, afterParams)).toEqual({
        recipients: draft.recipients,
        variables: draft.variables,
      });

      // Reverting edits back to saved drops the draft completely.
      expect(
        pruneFlowDraft(
          { recipients: { savedKey: savedRecipientsKey(saved), role_ids: [], user_ids: [] } },
          saved,
        ),
      ).toBeNull();
    });
  });

  describe('bulk messages (singular/plural and hidden flows)', () => {
    it('uses singular for one flow and omits hidden-flows clause when none are hidden', () => {
      const msg = bulkConfirmMessage({
        actionLabel: 'Activar todos',
        groupLabel: 'Ventas',
        activeCount: 1,
        hiddenActiveCount: 0,
        inactiveCount: 0,
      });
      expect(msg).toContain('al único aviso de «Ventas» que cambia.');
      expect(msg).not.toContain('ocultan la búsqueda');
    });

    it('mentions hidden flows only when search or filters hide part of the group', () => {
      const msg = bulkConfirmMessage({
        actionLabel: 'Desactivar todos',
        groupLabel: 'Ventas',
        activeCount: 4,
        hiddenActiveCount: 2,
        inactiveCount: 1,
      });
      expect(msg).toContain('a los 4 avisos de «Ventas» que cambian. Los 2 avisos que ocultan la búsqueda o los filtros no cambian.');
      expect(bulkConfirmMessage({ actionLabel: 'Desactivar todos', groupLabel: 'Ventas', activeCount: 1, hiddenActiveCount: 1, inactiveCount: 0 })).toBe(
        'Se aplicará «Desactivar todos» al único aviso de «Ventas» que cambia. Un aviso que ocultan la búsqueda o los filtros no cambia.',
      );
      expect(msg).toContain('El aviso de un módulo no activo en la tienda no cambia.');
    });

    it('names the flows of the group the action does not change, and nothing when all change', () => {
      const base = { actionLabel: 'Desactivar todos', groupLabel: 'Ventas', activeCount: 2, hiddenActiveCount: 0, inactiveCount: 0 };
      expect(bulkConfirmMessage({ ...base, unaffectedCount: 1 })).toContain('Un aviso del grupo no cambia: ya está así, tiene candado o no tiene ese canal.');
      expect(bulkConfirmMessage({ ...base, unaffectedCount: 3 })).toContain('3 avisos del grupo no cambian');
      expect(bulkConfirmMessage(base)).toBe('Se aplicará «Desactivar todos» a los 2 avisos de «Ventas» que cambian.');
    });

    it('formats updated counts in singular and plural', () => {
      expect(bulkResultMessage(1, 0)).toBe('1 aviso actualizado');
      expect(bulkResultMessage(3, 0)).toBe('3 avisos actualizados');
      expect(bulkResultMessage(1, 2)).toBe('1 aviso actualizado; 2 sin cambio (candado o sin ese canal)');
    });
  });
});

describe('flowPlayedSound (S1.4: the screen shows what the bell plays)', () => {
  const catalog = [
    { id: 'chime', url: '/chime.mp3', name: 'Campanilla' },
    { id: 'ding', url: '/ding.mp3', name: 'Ding' },
  ];

  it('plays the flow sound, the store default for «Por defecto» and none for «Sin sonido»', () => {
    expect(flowPlayedSound('ding', 'chime', catalog)?.id).toBe('ding');
    expect(flowPlayedSound('default', 'chime', catalog)?.id).toBe('chime');
    expect(flowPlayedSound('none', 'chime', catalog)).toBeNull();
    expect(flowPlayedSound('default', null, catalog)).toBeNull();
  });

  it('a sound gone from the catalog falls back to the store default, as the bell does', () => {
    expect(flowPlayedSound('gone', 'chime', catalog)?.id).toBe('chime');
    expect(flowPlayedSound('gone', null, catalog)).toBeNull();
  });
});
