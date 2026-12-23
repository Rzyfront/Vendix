import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AdminTablesEvent, AdminTablesSseService } from './admin-tables-sse.service';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { TablesService } from './tables.service';

describe('AdminTablesSseService paid-session projection', () => {
  let service: AdminTablesSseService;
  let applyEvent: (event: AdminTablesEvent) => void;
  const getFloorMap = jasmine.createSpy('getFloorMap');

  beforeEach(() => {
    getFloorMap.calls.reset();
    getFloorMap.and.returnValue(of([]));
    TestBed.configureTestingModule({
      providers: [
        { provide: TablesService, useValue: { getFloorMap } },
        {
          provide: StreamTicketService,
          useValue: {
            streamUrl: (url: string) =>
              Promise.resolve(`${url}?stream_ticket=test-ticket`),
            isAuthError: () => false,
          },
        },
      ],
    });
    service = TestBed.inject(AdminTablesSseService);
    applyEvent = (service as unknown as { applyEvent: (event: AdminTablesEvent) => void }).applyEvent.bind(service);
  });

  afterEach(() => service.disconnect());

  const snapshot = (paidAt: string | null): AdminTablesEvent => ({
    type: 'snapshot',
    data: {
      sessions: [{
        id: 7,
        store_id: 1,
        table_id: 3,
        order_id: 11,
        opened_at: '2026-09-22T10:00:00.000Z',
        paid_at: paidAt,
        guest_count: 2,
        table: null,
        order: { id: 11, state: 'completed', grand_total: 100, customer: null },
      }],
    },
  });

  it('hydrates a paid session from the initial snapshot', () => {
    applyEvent(snapshot('2026-09-22T11:00:00.000Z'));
    expect(service.tablesLive().get(7)?.payment_state).toBe('confirmed');
  });

  it('marks only the matching open session paid on the live event', () => {
    applyEvent(snapshot(null));
    applyEvent({
      type: 'session_paid',
      data: { table_session_id: 999, order_id: 12 },
      created_at: '2026-09-22T11:00:00.000Z',
    });
    expect(service.tablesLive().get(7)?.payment_state).toBe('none');
    applyEvent({
      type: 'session_paid',
      data: { table_session_id: 7, order_id: 11, payment_id: 21 },
      created_at: '2026-09-22T11:00:00.000Z',
    });
    expect(service.tablesLive().get(7)?.payment_state).toBe('confirmed');
  });

  it('QUI-1362: anular el cobro quita la marca de pagada y relee el plano; volver a cobrar la pone', () => {
    const paid = () =>
      applyEvent({
        type: 'session_paid',
        data: { table_session_id: 7, order_id: 11 },
        created_at: '2026-12-22T11:00:00.000Z',
      });
    applyEvent(snapshot(null));
    paid();
    expect(service.paidSessionIds().has(7)).toBeTrue();
    applyEvent({
      type: 'session_payment_voided',
      data: { table_session_id: 7, order_id: 11 },
      created_at: '2026-12-22T11:05:00.000Z',
    });
    expect(service.paidSessionIds().has(7)).toBeFalse();
    expect(service.tablesLive().get(7)?.payment_state).toBe('none');
    expect(getFloorMap).toHaveBeenCalledTimes(1);
    paid();
    expect(service.paidSessionIds().has(7)).toBeTrue();
  });

  it('QUI-1362: un snapshot nuevo reemplaza las mesas pagadas', () => {
    applyEvent(snapshot('2026-12-22T11:00:00.000Z'));
    expect([...service.paidSessionIds()]).toEqual([7]);
    applyEvent(snapshot(null));
    expect(service.paidSessionIds().size).toBe(0);
  });

  it('QUI-1362: sin stream, la lectura periódica olvida las marcas viejas y manda el plano', async () => {
    applyEvent(snapshot('2026-12-22T11:00:00.000Z'));
    const pollOnce = () => (service as unknown as { pollOnce: () => Promise<void> }).pollOnce();
    await pollOnce();
    expect(service.paidSessionIds().has(7)).toBeTrue(); // con stream no se toca
    service.mode.set('manual');
    await pollOnce();
    expect(service.paidSessionIds().size).toBe(0);
  });
});
