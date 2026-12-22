import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { KitchenTicket } from '../../interfaces';
import { KdsClockService } from '../../services/kds-clock.service';
import { KdsTicketCardComponent } from '../kds-ticket-card/kds-ticket-card.component';

/** QUI-1329 — el número que corre, su alerta y cuándo se detiene, en la tarjeta real. */
describe('KDS — conteo de la tarjeta', () => {
  const T0 = Date.parse('2026-12-22T13:00:00Z');
  const now = signal(T0);

  const ticket = (over: Partial<KitchenTicket> = {}): KitchenTicket => ({
    id: 1,
    store_id: 10,
    order_id: 2,
    status: 'in_preparation',
    fired_at: new Date(T0).toISOString(),
    items: [
      {
        id: 1,
        kitchen_ticket_id: 1,
        order_item_id: 1,
        product_id: 1,
        quantity: 1,
        status: 'in_preparation',
        product: { id: 1, name: 'Bandeja', preparation_time_minutes: 10 },
      },
    ],
    ...over,
  });

  function render(t: KitchenTicket) {
    now.set(T0);
    TestBed.configureTestingModule({
      imports: [KdsTicketCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: KdsClockService, useValue: { now } },
        {
          provide: AuthFacade,
          useValue: { userPermissions: signal<string[]>([]), userRoles: signal<string[]>([]) },
        },
      ],
    });
    const fixture = TestBed.createComponent(KdsTicketCardComponent);
    fixture.componentRef.setInput('ticket', t);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const pass = (seconds: number) => {
      now.set(T0 + seconds * 1000);
      fixture.detectChanges();
    };
    return { fixture, el, pass };
  }

  const text = (el: HTMLElement, id: string) =>
    el.querySelector(`[data-testid="${id}"]`)?.textContent?.trim();

  it('corre cada segundo y pasa a demorado y a crítico en sus minutos', () => {
    const { el, pass } = render(ticket());
    const card = el.querySelector('article, .kds-card') as HTMLElement;
    pass(65);
    expect(text(el, 'kds-elapsed-live')).toBe('01:05');
    expect(card.className).not.toContain('kds-card--warning');
    pass(599);
    expect(card.className).not.toContain('kds-card--warning');
    pass(600);
    expect(card.className).toContain('kds-card--warning');
    pass(900);
    expect(card.className).toContain('kds-card--danger');
  });

  it('listo: se detiene en el tiempo guardado y ya no se pone en rojo', () => {
    const { fixture, el, pass } = render(ticket());
    pass(700);
    fixture.componentRef.setInput(
      'ticket',
      ticket({ status: 'ready', ready_at: new Date(T0 + 690_000).toISOString() }),
    );
    fixture.detectChanges();
    expect(text(el, 'kds-time-preparation')).toBe('Prep. 11:30');
    pass(7200);
    expect(text(el, 'kds-time-preparation')).toBe('Prep. 11:30');
    expect(el.querySelector('[data-testid="kds-elapsed-live"]')).toBeNull();
    expect(el.querySelector('.kds-card--danger, .kds-card--warning')).toBeNull();
  });

  it('un entregado viejo sin horas muestra «—»', () => {
    const { el } = render(ticket({ status: 'delivered' }));
    expect(text(el, 'kds-time-preparation')).toBe('Prep. —');
    expect(text(el, 'kds-time-delivery')).toBe('Entrega —');
  });
});

describe('KdsClockService', () => {
  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-22T13:00:00Z'));
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
  });
  afterEach(() => jasmine.clock().uninstall());

  it('un solo temporizador, se suelta al salir y sigue la hora del servidor', () => {
    const clock = TestBed.inject(KdsClockService);
    clock.start();
    clock.start(); // doble arranque: un solo `stop` debe bastar

    clock.syncWithServer(Date.now() + 2_000); // demora de red: se ignora
    expect(clock.now()).toBe(Date.now());
    clock.syncWithServer(Date.now() + 180_000); // tablet atrasada 3 minutos
    expect(clock.now()).toBe(Date.now() + 180_000);
    jasmine.clock().tick(1_000);
    expect(clock.now()).toBe(Date.now() + 180_000);

    clock.stop();
    const stopped = clock.now();
    jasmine.clock().tick(5_000);
    expect(clock.now()).toBe(stopped);
  });
});
