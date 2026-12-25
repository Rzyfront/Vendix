import {
  WORKFLOW_EVENT_MODULES,
  WORKFLOW_LIMITS,
  WORKFLOW_TRIGGER_KEYS,
  WorkflowDefinitionV1,
  WorkflowTriggerDef,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import {
  TRIGGER_GROUPS,
  freeTriggerId,
  newTrigger,
  oncePerText,
  triggerBlockedReason,
  triggerDetail,
  withTriggerEvent,
  withTriggerIds,
} from './trigger-library.utils';

const options = TRIGGER_GROUPS.flatMap((g) => g.options);

describe('QUI-1258 · lista de eventos del disparador', () => {
  it('sale completa del registro, agrupada por módulo en su orden', () => {
    expect(options.map((o) => o.key).sort()).toEqual([...WORKFLOW_TRIGGER_KEYS].sort());
    const order = WORKFLOW_EVENT_MODULES.map((m) => m.label as string);
    expect(TRIGGER_GROUPS.map((g) => g.label)).toEqual(order.filter((l) => TRIGGER_GROUPS.some((g) => g.label === l)));
    expect(TRIGGER_GROUPS[0].options.map((o) => o.key)).toContain('manual');
    expect(TRIGGER_GROUPS.find((g) => g.label === 'Ventas')?.options.map((o) => o.label)).toEqual([
      'Venta creada',
      'Venta pagada',
      'Venta cambió de estado',
    ]);
  });

  it('cada evento y cada módulo tiene nombre, descripción e ícono registrado', () => {
    for (const o of options) {
      expect(o.label && o.description).withContext(o.key).toBeTruthy();
      expect(o.icon in ICON_REGISTRY).withContext(o.icon).toBeTrue();
    }
    for (const g of TRIGGER_GROUPS) expect(g.icon in ICON_REGISTRY).withContext(g.icon).toBeTrue();
  });
});

describe('QUI-1258 · edición de un disparador', () => {
  it('crea cada tipo con su configuración inicial', () => {
    expect(newTrigger('order.paid', 'a')).toEqual({ id: 'a', kind: 'event', event: 'order.paid' });
    expect(newTrigger('manual', 'a')).toEqual({ id: 'a', kind: 'manual' });
    expect(newTrigger('schedule', 'a')).toEqual({ id: 'a', kind: 'schedule', cron: '0 8 * * 1' });
    expect(newTrigger('record_date', 'a')).toEqual({ id: 'a', kind: 'record_date', field: '', days_before: 30 });
  });

  it('al cambiar el evento conserva identidad, lugar y etapa; suelta la configuración del anterior', () => {
    const before = { id: 'a', kind: 'event', event: 'order.paid', map: { total: '{{event.total}}' }, ui: { x: 5, y: 6 }, to: 'cobro' } as WorkflowTriggerDef;
    expect(withTriggerEvent(before, 'customer.created')).toEqual({
      id: 'a', kind: 'event', event: 'customer.created', ui: { x: 5, y: 6 }, to: 'cobro',
    });
    expect(withTriggerEvent(before, 'public_form')).toEqual({ id: 'a', kind: 'public_form', ui: { x: 5, y: 6 } });
    expect(withTriggerEvent(before, 'order.paid')).toBe(before);
  });

  it('no deja repetir un evento, salvo horarios (hasta su límite) y fechas; el propio no cuenta al cambiarlo', () => {
    const triggers = [newTrigger('order.paid', 'a'), newTrigger('record_date', 'b')];
    expect(triggerBlockedReason(triggers, 'order.paid')).toBe('Ya está en este flujo.');
    expect(triggerBlockedReason(triggers, 'order.paid', 'a')).toBeNull();
    expect(triggerBlockedReason(triggers, 'record_date')).toBeNull();
    expect(triggerBlockedReason(triggers, 'order.created')).toBeNull();
    const full = Array.from({ length: WORKFLOW_LIMITS.maxSchedules }, (_, i) => newTrigger('schedule', `h${i}`));
    expect(triggerBlockedReason(full.slice(1), 'schedule')).toBeNull();
    expect(triggerBlockedReason(full, 'schedule')).toContain(`hasta ${WORKFLOW_LIMITS.maxSchedules} horarios`);
  });

  it('da un id a los disparadores viejos o repetidos sin tocar los demás', () => {
    const def = {
      triggers: [{ kind: 'manual' }, { id: 'disparador_1', kind: 'webhook' }, { id: 'disparador_1', kind: 'email' }],
    } as unknown as WorkflowDefinitionV1;
    const ids = withTriggerIds(def).triggers!.map((t) => t.id);
    expect(ids[1]).toBe('disparador_1');
    expect(new Set(ids).size).toBe(3);
    const ready = withTriggerIds(def);
    expect(withTriggerIds(ready)).toBe(ready);
    expect(freeTriggerId(ready.triggers!)).toBe('disparador_4');
  });

  it('resume cada disparador en una línea y dice a quién compara la regla', () => {
    expect(triggerDetail(newTrigger('order.paid', 'a'))).toBe('Ventas');
    expect(triggerDetail(newTrigger('record_date', 'a'))).toBe('Elige la fecha');
    expect(triggerDetail({ kind: 'record_date', field: 'vence', days_before: 30 })).toBe('30 días antes de «vence»');
    expect(triggerDetail(newTrigger('schedule', 'a'))).not.toContain('hora de la tienda');
    expect(oncePerText(newTrigger('order.paid', 'a'))).toBe('la misma venta');
    expect(oncePerText(newTrigger('whatsapp.message_received', 'a'))).toBe('el mismo cliente ni el mismo chat');
    expect(oncePerText(newTrigger('manual', 'a'))).toBeNull();
  });
});
