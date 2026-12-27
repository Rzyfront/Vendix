import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import type { Table } from '../interfaces';
import { AdminTablesEvent, AdminTablesSseService } from './admin-tables-sse.service';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { TablesService } from './tables.service';

describe('AdminTablesSseService paid-session projection', () => {
  let service: AdminTablesSseService;
  let applyEvent: (event: AdminTablesEvent) => void;
  let tables: TablesService;
  let http: HttpTestingController;
  const isFloor = (req: { url: string }) => req.url.endsWith('/store/tables/floor-map');
  const answerFloor = (data: Table[] = []) =>
    http.match(isFloor).forEach((req) => req.flush({ data }));
  const FLOOR = [
    { id: 3, name: 'Mesa 3', zone: null, active_session: { id: 7, order_id: 11 } },
    { id: 4, name: 'Mesa 4', zone: null, active_session: null },
  ] as unknown as Table[];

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
    tables.floorTables.set(FLOOR);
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
    expect(http.match(isFloor).map((req) => req.request.params.get('table_ids'))).toEqual(['3']);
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

  it('QUI-1396: el aviso de pagada caduca al releer esa mesa, no al releer otra', () => {
    applyEvent(snapshot(null));
    applyEvent({
      type: 'session_paid',
      data: { table_session_id: 7, order_id: 11 },
      created_at: '2026-12-25T11:00:00.000Z',
    });
    tables.getFloorMap([4]).subscribe();
    answerFloor([FLOOR[1]]);
    expect(service.paidSessionIds().has(7)).toBeTrue();
    tables.getFloorMap([3]).subscribe();
    answerFloor([FLOOR[0]]);
    expect(service.paidSessionIds().size).toBe(0);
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

  describe('QUI-1396: relee solo las mesas del aviso', () => {
    const send = (type: string, data: Record<string, unknown>) =>
      applyEvent({ type, data } as unknown as AdminTablesEvent);
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve));
    let getFloorMap: jasmine.Spy;

    beforeEach(() => {
      getFloorMap = spyOn(tables, 'getFloorMap').and.returnValue(of([]));
    });

    it('abrir, cerrar o cambiar el estado pide esa mesa; crear o renombrar, todo el plano', async () => {
      const cases: Array<[string, Record<string, unknown>, number[] | null]> = [
        ['session_opened', { table_id: 4, session_id: 40 }, [4]],
        ['session_closed', { table_session_id: 7, table_id: 3 }, [3]],
        ['table_status_changed', { table_id: 4, status: 'cleaning', name: 'Mesa 4', zone: null }, [4]],
        ['table_status_changed', { table_id: 4, status: 'cleaning', name: 'Barra' }, null],
        ['table_created', { table_id: 9 }, null],
        ['table_deleted', { table_id: 4 }, null],
        ['table_updated', { table_id: 4 }, null],
      ];
      for (const [type, data, expected] of cases) {
        getFloorMap.calls.reset();
        send(type, data);
        await settle();
        expect(getFloorMap).withContext(type).toHaveBeenCalledOnceWith(expected);
      }
    });

    it('los avisos que llegan durante una lectura se juntan en una sola más', async () => {
      const first = new Subject<Table[]>();
      getFloorMap.and.returnValues(first, of([]));
      send('session_closed', { table_id: 3 });
      send('table_status_changed', { table_id: 4, status: 'available' });
      send('session_opened', { table_id: 3 });
      expect(getFloorMap).toHaveBeenCalledTimes(1);
      first.next([]);
      first.complete();
      await settle();
      expect(getFloorMap.calls.allArgs()).toEqual([[[3]], [[4, 3]]]);
    });

    it('si la lectura falla, la mesa queda pendiente para el siguiente aviso', async () => {
      getFloorMap.and.returnValues(throwError(() => 'sin red'), of([]));
      send('session_closed', { table_id: 3 });
      await settle();
      send('session_opened', { table_id: 4 });
      await settle();
      expect(getFloorMap.calls.mostRecent().args).toEqual([[3, 4]]);
    });
  });

  // M4 — qué cuentas abiertas pueden haber cambiado en otro equipo.
  describe('avisos que cambian los productos de una cuenta (M4)', () => {
    const receive = (type: string, data: Record<string, unknown>) =>
      (service as unknown as { handleMessage: (event: MessageEvent) => void }).handleMessage(
        new MessageEvent('message', { data: JSON.stringify({ type, data }) }),
      );

    it('cuenta los de productos de esa orden, aunque otro aviso llegue pegado; no los demás', () => {
      receive('snapshot', { sessions: [] });
      expect(service.accountChangeSeq(30)).toBe(0);
      receive('order.list_updated', { order_id: 30, reason: 'items' });
      receive('order.list_updated', { order_id: 31, reason: 'payment' });
      expect(service.currentSeq()).toBe(3);
      expect(service.accountChangeSeq(30)).toBe(2);
      expect(service.accountChangeSeq(31)).toBe(0);
      receive('order.items.updated', { order_id: 30 });
      expect(service.accountChangeSeq(30)).toBe(4);
    });

    it('al volver la conexión cualquier cuenta abierta puede haber cambiado; al abrirla, no', () => {
      receive('snapshot', { sessions: [] });
      expect(service.accountChangeSeq(30)).toBe(0);
      receive('snapshot', { sessions: [] });
      expect(service.accountChangeSeq(30)).toBe(service.currentSeq());
      // Salir de la pantalla y volver a entrar no es un corte.
      const before = service.accountChangeSeq(30);
      service.disconnect();
      receive('snapshot', { sessions: [] });
      expect(service.accountChangeSeq(30)).toBe(before);
    });

    it('sin avisos en vivo, la cuenta se relee con cada consulta periódica', async () => {
      service.mode.set('manual');
      const poll = (service as unknown as { pollOnce: () => Promise<void> }).pollOnce();
      answerFloor();
      await poll;
      expect(service.accountChangeSeq(30)).toBe(service.currentSeq());
      expect(service.currentSeq()).toBeGreaterThan(0);
    });
  });
});
