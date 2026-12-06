import {
  SHOW_CANCELLED_KEY,
  cancelledHidden,
  cancelledOnlyQuery,
  hiddenCancelledLabel,
  isShowCancelled,
  visibleStatusGroups,
  withCancelledVisibility,
} from './cancelled-visibility.util';
import { buildSchedulingFilters } from './scheduling-ui.util';
import { filterValuesToQuery } from './scheduling-calendar.util';
import type {
  SchedulingQuery,
  SchedulingSources,
  SchedulingStatusGroup,
} from '../interfaces/scheduling.interface';

const ALL: SchedulingStatusGroup[] = [
  'pending',
  'confirmed',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
];

describe('cancelled-visibility.util (Agenda: canceladas ocultas por defecto)', () => {
  it('por defecto pide todos los estados menos Cancelado', () => {
    expect(visibleStatusGroups(undefined, ALL, false)).toEqual([
      'pending',
      'confirmed',
      'in_progress',
      'completed',
      'no_show',
    ]);
    expect(cancelledHidden(undefined, false)).toBeTrue();
  });

  it('con «Mostrar canceladas» deja el filtro como estaba (vacío = todos)', () => {
    expect(visibleStatusGroups(undefined, ALL, true)).toBeUndefined();
    expect(visibleStatusGroups(['pending'], ALL, true)).toEqual(['pending']);
    expect(cancelledHidden(undefined, true)).toBeFalse();
  });

  it('respeta los estados elegidos y les quita Cancelado si están ocultas', () => {
    expect(visibleStatusGroups(['pending', 'confirmed'], ALL, false)).toEqual([
      'pending',
      'confirmed',
    ]);
  });

  it('marcar Cancelado en Estado es pedirlas: se muestran', () => {
    expect(visibleStatusGroups(['cancelled'], ALL, false)).toEqual(['cancelled']);
    expect(cancelledHidden(['cancelled', 'pending'], false)).toBeFalse();
  });

  it('aplica la visibilidad sin tocar el resto de la consulta', () => {
    const query: SchedulingQuery = { search: 'ana', from: '2026-12-07', to: '2026-12-07', staff_ids: [3] };
    expect(withCancelledVisibility(query, ALL, false)).toEqual({
      ...query,
      status_groups: ['pending', 'confirmed', 'in_progress', 'completed', 'no_show'],
    });
    expect(withCancelledVisibility(query, ALL, true)).toEqual(query);
    expect(cancelledOnlyQuery(query)).toEqual({ ...query, status_groups: ['cancelled'] });
  });

  it('la casilla viaja en FilterValues y no se manda como filtro de datos', () => {
    expect(isShowCancelled({ [SHOW_CANCELLED_KEY]: 'true' })).toBeTrue();
    expect(isShowCancelled({ [SHOW_CANCELLED_KEY]: null })).toBeFalse();
    expect(isShowCancelled({})).toBeFalse();
    expect(filterValuesToQuery({ [SHOW_CANCELLED_KEY]: 'true' })).toEqual({});
  });

  it('el filtro Estado trae la casilla «Mostrar canceladas»', () => {
    const sources: SchedulingSources = {
      timezone: 'America/Bogota',
      today: '2026-12-07',
      types: [{ value: 'booking', label: 'Reserva de servicio' }],
      status_groups: ALL.map((value) => ({ value, label: value })),
      staff: [],
      assignees: [],
    };
    const status = buildSchedulingFilters(sources, { withDateRange: false, withShow: false }).find(
      (f) => f.key === 'status_groups',
    );
    expect(status?.checkbox).toEqual({ key: SHOW_CANCELLED_KEY, label: 'Mostrar canceladas' });
  });

  it('avisa cuántas canceladas quedaron ocultas', () => {
    expect(hiddenCancelledLabel(1)).toBe('Hay 1 cancelada oculta');
    expect(hiddenCancelledLabel(3)).toBe('Hay 3 canceladas ocultas');
  });
});
