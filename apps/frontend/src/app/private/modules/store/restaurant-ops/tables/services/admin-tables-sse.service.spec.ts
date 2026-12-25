import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { AdminTablesEvent, AdminTablesSseService } from './admin-tables-sse.service';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { TablesService } from './tables.service';

describe('AdminTablesSseService paid-session projection', () => {
  let service: AdminTablesSseService;
  let applyEvent: (event: AdminTablesEvent) => void;
  let tables: TablesService;
  let http: HttpTestingController;
  const isFloor = (req: { url: string }) => req.url.endsWith('/store/tables/floor-map');
  const answerFloor = () => http.match(isFloor).forEach((req) => req.flush({ data: [] }));

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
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
    tables = TestBed.inject(TablesService);
    http = TestBed.inject(HttpTestingController);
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
    expect(http.match(isFloor).length).toBe(1);
    paid();
    expect(service.paidSessionIds().has(7)).toBeTrue();
  });

  it('QUI-1362: un snapshot nuevo reemplaza las mesas pagadas', () => {
    applyEvent(snapshot('2026-12-22T11:00:00.000Z'));
    expect([...service.paidSessionIds()]).toEqual([7]);
    applyEvent(snapshot(null));
    expect(service.paidSessionIds().size).toBe(0);
  });

  // QUI-1388 — un cobro anulado durante un corte no deja la mesa «Pagada».
  it('el aviso de pagada vale hasta la siguiente lectura del plano; después manda el servidor', () => {
    const paid = () =>
      applyEvent({
        type: 'session_paid',
        data: { table_session_id: 7, order_id: 11 },
        created_at: '2026-12-25T11:00:00.000Z',
      });
    applyEvent(snapshot(null));
    // Una lectura pedida antes del cobro llega después: aún no lo refleja.
    tables.getFloorMap().subscribe();
    paid();
    answerFloor();
    expect(service.paidSessionIds().has(7)).toBeTrue();
    // Un fallo al releer no cambia nada.
    tables.getFloorMap().subscribe({ error: () => undefined });
    http.expectOne(isFloor).flush(null, { status: 500, statusText: 'Error' });
    expect(service.paidSessionIds().has(7)).toBeTrue();
    // La lectura pedida después ya trae el estado real, con o sin stream.
    service.disconnect();
    tables.getFloorMap().subscribe();
    answerFloor();
    expect(service.paidSessionIds().size).toBe(0);
    paid();
    expect(service.paidSessionIds().has(7)).toBeTrue();
  });

  it('QUI-1362: sin stream, la lectura periódica olvida las marcas viejas y manda el plano', async () => {
    applyEvent(snapshot('2026-12-22T11:00:00.000Z'));
    expect(service.paidSessionIds().has(7)).toBeTrue();
    service.mode.set('manual');
    const poll = (service as unknown as { pollOnce: () => Promise<void> }).pollOnce();
    answerFloor();
    await poll;
    expect(service.paidSessionIds().size).toBe(0);
  });
});
