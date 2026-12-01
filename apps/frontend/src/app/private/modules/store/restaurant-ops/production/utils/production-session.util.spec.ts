import type { ProductionSession } from '../interfaces/production-session.interface';
import {
  canProduceWith,
  sessionDateLabel,
  sessionElapsedSeconds,
  sessionHeadline,
  sessionSuppliesLabel,
} from './production-session.util';

function session(over: Partial<ProductionSession> = {}): ProductionSession {
  return {
    id: 1,
    store_id: 7,
    user_id: 11,
    user: { id: 11, first_name: 'Ana', last_name: 'Ruiz' },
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
});
