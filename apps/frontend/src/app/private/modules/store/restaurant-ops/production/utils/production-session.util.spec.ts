import type { ProductionSession } from '../interfaces/production-session.interface';
import {
  canProduceWith,
  sessionDateLabel,
  sessionGateKind,
  sessionGatePrompt,
  sessionElapsedSeconds,
  sessionHeadline,
  sessionPlantPrefix,
  sessionNeedsPlantPick,
  sessionStartPlantId,
  sessionSuppliesLabel,
} from './production-session.util';

function session(over: Partial<ProductionSession> = {}): ProductionSession {
  return {
    id: 1,
    store_id: 7,
    user_id: 11,
    user: { id: 11, first_name: 'Ana', last_name: 'Ruiz' },
    plant_id: null,
    plant: null,
    business_date: '2026-11-30',
    status: 'open',
    state: 'active',
    started_at: '2026-11-30T13:00:00.000Z',
    ended_at: null,
    closing_notes: null,
    consumption: { movement_count: 0, distinct_supplies: 0, supplies: [], orders_started: 0 },
    ...over,
  };
}

describe('production-session.util', () => {
  it('only an active session allows producing; expired, closed or none do not', () => {
    expect(canProduceWith(session())).toBe(true);
    expect(canProduceWith(session({ state: 'expired' }))).toBe(false);
    expect(canProduceWith(session({ state: 'closed', status: 'closed' }))).toBe(false);
    expect(canProduceWith(null)).toBe(false);
    expect(canProduceWith(undefined)).toBe(false);
  });

  it('the elapsed time is counted from the server started_at, so a reload shows the same value', () => {
    const now = Date.parse('2026-11-30T15:30:15.000Z');
    expect(sessionElapsedSeconds('2026-11-30T13:00:00.000Z', now)).toBe(2 * 3600 + 30 * 60 + 15);
    // A clock behind the server never shows a negative time.
    expect(sessionElapsedSeconds('2026-11-30T16:00:00.000Z', now)).toBe(0);
    expect(sessionElapsedSeconds(null, now)).toBe(0);
    expect(sessionElapsedSeconds('not-a-date', now)).toBe(0);
  });

  it('labels the consumed supplies in singular and plural', () => {
    expect(sessionSuppliesLabel(0)).toBe('Sin insumos consumidos aún');
    expect(sessionSuppliesLabel(1)).toBe('1 insumo consumido');
    expect(sessionSuppliesLabel(4)).toBe('4 insumos consumidos');
  });

  it('the headline names the state, and the day of an expired session', () => {
    expect(sessionHeadline(session())).toBe('Sesión de producción activa');
    expect(sessionHeadline(session({ state: 'expired', business_date: '2026-11-29' }))).toBe(
      'Sesión del 29/11/2026 sin cerrar',
    );
    expect(sessionHeadline(null)).toBe('Sin sesión de producción');
    expect(sessionHeadline(session({ state: 'closed', status: 'closed' }))).toBe(
      'Sin sesión de producción',
    );
    expect(sessionDateLabel('raro')).toBe('raro');
  });

  it('only the two session rule codes open the «Iniciar sesión de producción» dialog', () => {
    expect(sessionGateKind('PRODUCTION_SESSION_REQUIRED')).toBe('required');
    expect(sessionGateKind('PRODUCTION_SESSION_EXPIRED')).toBe('expired');
    expect(sessionGateKind('PRODUCTION_ORDER_INVALID_STATE')).toBeNull();
    expect(sessionGateKind(null)).toBeNull();
  });

  it('the dialog explains why: no session, or the day still open', () => {
    expect(sessionGatePrompt('required', null)).toEqual({
      title: 'Sin sesión de producción',
      message:
        'Para iniciar o producir órdenes necesitas tu sesión de producción del día. Al iniciarla empieza a contar tu jornada y los insumos que consumas quedan registrados en ella.',
    });
    expect(
      sessionGatePrompt('expired', session({ state: 'expired', business_date: '2026-11-29' })),
    ).toEqual({
      title: 'Sesión de un día anterior sin cerrar',
      message:
        'Tu sesión del 29/11/2026 sigue abierta. Al iniciar la de hoy se cierra la anterior y puedes seguir produciendo.',
    });
    expect(sessionGatePrompt('expired', null).message).toBe(
      'Tu sesión de un día anterior sigue abierta. Al iniciar la de hoy se cierra la anterior y puedes seguir produciendo.',
    );
  });

  it('QUI-1013 fase 2: with 2+ plants nothing is preselected; the pick wins; one plant needs no pick', () => {
    const plants = [
      { id: 1, name: 'Cocina', is_default: false },
      { id: 2, name: 'Panadería', is_default: true },
    ];
    expect(sessionStartPlantId(plants, null)).toBeNull();
    expect(sessionNeedsPlantPick(plants, null)).toBe(true);
    expect(sessionStartPlantId(plants, 1)).toBe(1);
    expect(sessionNeedsPlantPick(plants, 1)).toBe(false);
    // A pick that is no longer an active plant must be chosen again.
    expect(sessionStartPlantId(plants, 9)).toBeNull();
    const single = [{ id: 4, name: 'Única', is_default: true }];
    expect(sessionStartPlantId(single, null)).toBe(4);
    expect(sessionNeedsPlantPick(single, 4)).toBe(false);
    expect(sessionStartPlantId([], null)).toBeNull();
    expect(sessionNeedsPlantPick([], null)).toBe(false);
  });

  it('QUI-1013 r1: Producción de cocina never asks for the plant: default plant, as before', () => {
    const plants = [
      { id: 1, name: 'Cocina', is_default: false },
      { id: 2, name: 'Panadería', is_default: true },
    ];
    expect(sessionStartPlantId(plants, null, 'kitchen', 2)).toBe(2);
    expect(sessionNeedsPlantPick(plants, 2, 'kitchen')).toBe(false);
    // The pick still wins in the kitchen.
    expect(sessionStartPlantId(plants, 1, 'kitchen', 2)).toBe(1);
    // Without a known default (or an inactive one), the first active plant.
    expect(sessionStartPlantId(plants, null, 'kitchen', null)).toBe(1);
    expect(sessionStartPlantId(plants, null, 'kitchen', 9)).toBe(1);
    expect(sessionNeedsPlantPick(plants, null, 'kitchen')).toBe(false);
    expect(sessionStartPlantId([], null, 'kitchen', null)).toBeNull();
    // Planta, same plants: must choose.
    expect(sessionNeedsPlantPick(plants, sessionStartPlantId(plants, null, 'plant', 2), 'plant')).toBe(true);
  });

  it('the active bar names the plant of the session', () => {
    expect(sessionPlantPrefix(session({ plant_id: 2, plant: { id: 2, name: 'Panadería' } }))).toBe(
      'Planta Panadería · ',
    );
    expect(sessionPlantPrefix(session())).toBe('');
  });
});
