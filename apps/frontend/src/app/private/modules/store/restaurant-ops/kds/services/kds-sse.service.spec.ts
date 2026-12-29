import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import type { KitchenTicket } from '../interfaces';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { KDS_CLOSED_RECENT, toClosedRef } from '../utils/kds-closed-tickets.util';
import { KitchenTicketsService } from './kitchen-tickets.service';
import { KDS_AUTO_DELIVERED_MS, KdsSseService } from './kds-sse.service';
import { KDS_DELIVERABLE_DEFAULTS } from '../utils/kds-deliverable-types';

const ticket = (status: KitchenTicket['status'], updatedAt: string): KitchenTicket => ({
  id: 142,
  store_id: 10,
  order_id: 1358,
  status,
  fired_at: '2026-09-27T12:08:40.000Z',
  updated_at: updatedAt,
  items: [],
});

describe('KdsSseService confirmed ticket reconciliation', () => {
  let service: KdsSseService;

  /** 100 entregados de hoy: el id más alto es el más reciente. */
  const at = (second: number) => new Date(Date.UTC(2026, 8, 27, 12, 0, second)).toISOString();
  const row = (id: number, status: KitchenTicket['status'], second = id): KitchenTicket => ({
    ...ticket(status, at(second)),
    id,
    kds_id: 1,
  });
  const day = Array.from({ length: 100 }, (_, i) => row(i + 1, 'delivered'));
  const refs = day.map((t) => toClosedRef({ ...t, status: 'delivered' }));
  const ids = () => service.tickets().map((t) => t.id);

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        KdsSseService,
        {
          provide: KitchenTicketsService,
          useValue: {
            getTicketsByIds: (ids: number[]) => of(day.filter((t) => ids.includes(t.id))),
          },
        },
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
    service = TestBed.inject(KdsSseService);
  });

  afterEach(() => service.ngOnDestroy());

  it('moves a pending ticket to cancelled from the confirmed POST even without SSE', () => {
    service.applySnapshot([ticket('pending', '2026-09-27T12:08:40.000Z')]);
    service.reconcileConfirmedTicket(ticket('cancelled', '2026-09-27T12:26:03.313Z'));

    expect(service.tickets().map((row) => row.status)).toEqual(['cancelled']);
  });

  it('does not regress a newer SSE state when an older response arrives late', () => {
    service.applySnapshot([ticket('cancelled', '2026-09-27T12:26:03.313Z')]);
    service.reconcileConfirmedTicket(ticket('in_preparation', '2026-09-27T12:20:00.000Z'));

    expect(service.tickets().map((row) => row.status)).toEqual(['cancelled']);
  });

  it('QUI-1457: el ajuste de confirmar llega con la foto y con el aviso en vivo', () => {
    service.applySnapshot([]);
    expect(service.confirmStatusChange()).toBeNull();
    service.applySnapshot([], { confirm_status_change: false });
    expect(service.confirmStatusChange()).toBeFalse();
    service['applyEvent']({ type: 'settings.updated', confirm_status_change: true, ts: 1 });
    expect(service.confirmStatusChange()).toBeTrue();
  });

  it('QUI-1505: qué entrega la cocina llega con la foto y con el aviso en vivo', () => {
    service.applySnapshot([], { deliverable_types: KDS_DELIVERABLE_DEFAULTS });
    expect(service.deliverableTypes()).toEqual(KDS_DELIVERABLE_DEFAULTS);
    const changed = { ...KDS_DELIVERABLE_DEFAULTS, counter: false };
    service['applyEvent']({
      type: 'settings.updated',
      confirm_status_change: true,
      deliverable_types: changed,
      ts: 1,
    });
    expect(service.deliverableTypes()).toEqual(changed);
    // Un servidor anterior no lo manda: se conserva lo último.
    service.applySnapshot([]);
    expect(service.deliverableTypes()).toEqual(changed);
  });

  // ─── QUI-1329 — memoria acotada ────────────────────────────────────────

  it('guarda solo los cerrados recientes, con el índice completo del día', () => {
    service.applySnapshot([row(500, 'pending', 0), ...day.slice(-20)], { closed: refs });
    expect(service.tickets().length).toBe(KDS_CLOSED_RECENT + 1);
    expect(service.closed().size).toBe(100);

    for (let i = 0; i < 300; i++) service.reconcileConfirmedTicket(row(1000 + i, 'delivered'));
    expect(service.tickets().length).toBe(KDS_CLOSED_RECENT + 1);
    expect(ids()).toContain(500);
    expect(service.closed().size).toBe(400);
  });

  it('con un servidor sin índice, el día completo sigue contando', () => {
    service.applySnapshot(day);
    expect(service.tickets().length).toBe(KDS_CLOSED_RECENT);
    expect(service.closed().size).toBe(100);
  });

  it('«Ver más» trae los pedidos, una foto nueva no los borra y «Ver menos» los suelta', async () => {
    service.applySnapshot(day.slice(-20), { closed: refs });
    await service.loadClosed(Array.from({ length: 20 }, (_, i) => 61 + i));
    expect(ids()).toEqual(Array.from({ length: 40 }, (_, i) => 61 + i));

    service.applySnapshot(day.slice(-20), { closed: refs });
    expect(service.tickets().length).toBe(40);

    service.collapseClosed('delivered');
    expect(ids()).toEqual(day.slice(-20).map((t) => t.id));
  });

  it('deshacer un cerrado que ya no está en memoria lo devuelve a su columna', () => {
    service.applySnapshot(day.slice(-20), { closed: refs });
    service.reconcileConfirmedTicket(row(3, 'ready', 0)); // respuesta vieja: se ignora
    expect(ids()).not.toContain(3);

    service.reconcileConfirmedTicket(row(3, 'ready', 200));
    expect(service.tickets().find((t) => t.id === 3)?.status).toBe('ready');
    expect(service.closed().has(3)).toBeFalse();
  });

  it('una foto atrasada no pierde un ticket nuevo ni retrocede uno ya aplicado', () => {
    service.applySnapshot([row(1, 'pending', 10)], { closed: [] });
    service.reconcileConfirmedTicket(row(1, 'ready', 30));
    service.reconcileConfirmedTicket(row(2, 'pending', 31));

    service.applySnapshot([row(1, 'pending', 10)], { closed: [], server_ts: Date.parse(at(20)) });
    expect(service.tickets().map((t) => [t.id, t.status])).toEqual([[1, 'ready'], [2, 'pending']]);

    // Una foto posterior que ya no los trae (cambio de día) sí los retira.
    service.applySnapshot([], { closed: [], server_ts: Date.parse(at(60)) });
    expect(service.tickets()).toEqual([]);
  });

  // ─── QUI-1458 — «Entregas automáticas» ────────────────────────────────

  it('lo entregado solo queda señalado unos segundos y luego sale', () => {
    jasmine.clock().install();
    try {
      const push = (event: object) =>
        (service as unknown as { applyEvent(e: object): void }).applyEvent(event);
      const updated = (id: number, status: KitchenTicket['status'], auto_delivered = true) =>
        push({ type: 'ticket.updated', ticket: row(id, status, 10 + id), ts: 1, meta: { auto_delivered } });

      updated(1, 'delivered');
      updated(2, 'in_preparation'); // aún le faltan platos
      updated(3, 'delivered', false); // lo entregó una persona
      expect([...service.autoDelivered()]).toEqual([1]);

      jasmine.clock().tick(KDS_AUTO_DELIVERED_MS);
      expect(service.autoDelivered().size).toBe(0);
      expect(service.tickets().find((t) => t.id === 1)?.status).toBe('delivered');
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
