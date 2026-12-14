import {
  WORKFLOW_LIMITS,
  WORKFLOW_TRIGGER_EVENTS,
  WorkflowTriggerDef,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import {
  RECORD_DATE_NEW_KEY,
  TRIGGER_AREAS,
  TRIGGER_ENTRIES,
  addTrigger,
  existingTriggerKey,
  findTriggerNode,
  flowTriggerNodes,
  removeTrigger,
  triggerBlockedReason,
  triggerEntry,
} from './trigger-library.utils';

describe('trigger-library.utils · entries (QUI-1252)', () => {
  it('offers the six general triggers and one entry per catalog event, each in a known area', () => {
    const general = TRIGGER_ENTRIES.filter((e) => e.area === 'general').map((e) => e.ref);
    expect(general).toEqual(['manual', 'public_form', 'schedule', 'webhook', 'email', 'record_date']);
    const events = TRIGGER_ENTRIES.filter((e) => e.kind === 'event').map((e) => e.event);
    expect([...events].sort()).toEqual([...WORKFLOW_TRIGGER_EVENTS].sort());
    const areas = new Set(TRIGGER_AREAS.map((a) => a.key));
    expect(TRIGGER_ENTRIES.every((e) => areas.has(e.area))).toBeTrue();
    expect(TRIGGER_ENTRIES.every((e) => e.label.length > 0 && e.description.length > 0 && e.icon.length > 0)).toBeTrue();
  });

  it('groups by area in the library order with Spanish names (WhatsApp right after the general ones, then Ventas)', () => {
    const areaOrder = [...new Set(TRIGGER_ENTRIES.map((e) => e.area))];
    expect(areaOrder.slice(0, 3)).toEqual(['general', 'whatsapp', 'sales']);
    expect(areaOrder).toEqual(TRIGGER_AREAS.map((a) => a.key).filter((k) => areaOrder.includes(k)));
    expect(triggerEntry('event:whatsapp.message_received')).toEqual(
      jasmine.objectContaining({ label: 'Mensaje de WhatsApp recibido', area: 'whatsapp', icon: 'message-circle' }),
    );
    expect(TRIGGER_ENTRIES.filter((e) => e.area === 'sales').map((e) => e.label)).toEqual([
      'Venta creada',
      'Venta pagada',
      'Venta cambió de estado',
    ]);
    expect(triggerEntry('event:customer.created')?.area).toBe('customers');
    expect(TRIGGER_ENTRIES.filter((e) => e.area === 'inventory').map((e) => e.event)).toEqual([
      'inventory.adjusted',
      'inventory.transferred',
      'stock.low',
    ]);
    expect(triggerEntry('event:cash_session.opened')?.area).toBe('cash');
  });

  it('«Venta pagada» says it fires when the POS collects the sale in full', () => {
    expect(triggerEntry('event:order.paid')?.description).toContain('POS');
  });
});

describe('trigger-library.utils · nodes of a flow', () => {
  it('always shows «Inicio manual» first, even without `triggers` (a person can start any flow)', () => {
    expect(flowTriggerNodes(undefined).map((n) => n.key)).toEqual(['manual']);
    expect(flowTriggerNodes([]).map((n) => [n.key, n.index, n.removable])).toEqual([['manual', -1, false]]);
  });

  it('gives each trigger a stable key and a one-line detail, in the order of `triggers[]`', () => {
    const triggers: WorkflowTriggerDef[] = [
      { kind: 'manual' },
      { kind: 'schedule', cron: '0 8 * * 1' },
      { kind: 'event', event: 'order.created' },
      { kind: 'schedule', cron: '0 8 * * *' },
      { kind: 'webhook' },
      { kind: 'record_date', field: 'vence', days_before: 30 },
    ];
    const nodes = flowTriggerNodes(triggers);
    expect(nodes.map((n) => [n.key, n.index])).toEqual([
      ['manual', 0],
      ['schedule:0', 1],
      ['event:order.created', 2],
      ['schedule:1', 3],
      ['webhook', 4],
      ['record_date:0', 5],
    ]);
    expect(nodes[1].detail).toBe('Cada lunes a las 08:00');
    expect(nodes[2].detail).toBe('Disparador · Ventas');
    expect(nodes[5].detail).toBe('30 días antes de «vence»');
    expect(findTriggerNode(triggers, 'event:order.created')?.entry.label).toBe('Venta creada');
    expect(findTriggerNode(triggers, 'event:order.paid')).toBeNull();
  });
});

describe('trigger-library.utils · edits keep the triggers[] model', () => {
  const base: WorkflowTriggerDef[] = [{ kind: 'manual' }];

  it('adds an event trigger with the same shape the panel writes and returns its key', () => {
    const result = addTrigger(base, 'event:whatsapp.message_received');
    expect(result).toEqual({
      status: 'added',
      triggers: [{ kind: 'manual' }, { kind: 'event', event: 'whatsapp.message_received' }],
      key: 'event:whatsapp.message_received',
    });
  });

  it('adds public form, webhook, email and schedules; a definition without triggers keeps its manual start', () => {
    expect(addTrigger(undefined, 'webhook')).toEqual({
      status: 'added',
      triggers: [{ kind: 'manual' }, { kind: 'webhook' }],
      key: 'webhook',
    });
    const first = addTrigger(base, 'schedule');
    expect(first).toEqual({
      status: 'added',
      triggers: [{ kind: 'manual' }, { kind: 'schedule', cron: '0 8 * * 1' }],
      key: 'schedule:0',
    });
    const second = addTrigger(first.status === 'added' ? first.triggers : [], 'schedule');
    expect(second.status === 'added' ? second.key : null).toBe('schedule:1');
    expect(addTrigger(base, 'public_form')).toEqual(jasmine.objectContaining({ status: 'added', key: 'public_form' }));
    expect(addTrigger(base, 'email')).toEqual(jasmine.objectContaining({ status: 'added', key: 'email' }));
  });

  it('never duplicates: an event, a singleton or the manual start already in the flow is selected instead', () => {
    const triggers: WorkflowTriggerDef[] = [{ kind: 'manual' }, { kind: 'event', event: 'order.paid' }, { kind: 'email' }];
    expect(addTrigger(triggers, 'event:order.paid')).toEqual({ status: 'exists', key: 'event:order.paid' });
    expect(addTrigger(triggers, 'email')).toEqual({ status: 'exists', key: 'email' });
    expect(addTrigger(undefined, 'manual')).toEqual({ status: 'exists', key: 'manual' });
    expect(existingTriggerKey(triggers, 'event:order.created')).toBeNull();
  });

  it('blocks a schedule past the validator limit and says why', () => {
    const full: WorkflowTriggerDef[] = [
      { kind: 'manual' },
      ...Array.from({ length: WORKFLOW_LIMITS.maxSchedules }, () => ({ kind: 'schedule' as const, cron: '0 8 * * 1' })),
    ];
    const reason = `Un flujo admite hasta ${WORKFLOW_LIMITS.maxSchedules} horarios programados.`;
    expect(triggerBlockedReason(full, 'schedule')).toBe(reason);
    expect(addTrigger(full, 'schedule')).toEqual({ status: 'blocked', reason });
    expect(triggerBlockedReason(base, 'schedule')).toBeNull();
  });

  it('a record date needs a collection and a date field first: it opens its configuration without writing', () => {
    expect(addTrigger(base, 'record_date')).toEqual({ status: 'configure', key: RECORD_DATE_NEW_KEY });
  });

  it('removes a trigger by key and keeps the manual start', () => {
    const triggers: WorkflowTriggerDef[] = [
      { kind: 'manual' },
      { kind: 'schedule', cron: '0 8 * * 1' },
      { kind: 'event', event: 'order.created', map: { reason: '{{event.order_number}}' } },
      { kind: 'schedule', cron: '0 9 * * *' },
    ];
    expect(removeTrigger(triggers, 'schedule:1')).toEqual(triggers.slice(0, 3));
    expect(removeTrigger(triggers, 'event:order.created')).toEqual([triggers[0], triggers[1], triggers[3]]);
    expect(removeTrigger(triggers, 'manual')).toEqual(triggers);
    expect(removeTrigger(triggers, 'webhook')).toEqual(triggers);
  });
});
