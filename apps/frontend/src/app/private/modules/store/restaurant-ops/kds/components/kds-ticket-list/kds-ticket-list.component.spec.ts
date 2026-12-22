import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { KitchenTicket } from '../../interfaces';
import { KdsTicketListComponent } from './kds-ticket-list.component';

const COUNT = 300;
/** Altos distintos por tarjeta, como en un servicio real. */
const heightOf = (id: number) => 100 + (id % 7) * 40;

@Component({
  imports: [KdsTicketListComponent],
  template: `
    <div class="scroller" style="height: 500px; width: 320px; overflow-y: auto">
      <div [style.zoom]="zoom()">
        <app-kds-ticket-list [tickets]="tickets()" [zoom]="zoom()">
          <ng-template let-ticket>
            <div class="probe" [style.height.px]="heights()[ticket.id]">{{ ticket.id }}</div>
          </ng-template>
        </app-kds-ticket-list>
      </div>
    </div>
  `,
})
class HostComponent {
  readonly zoom = signal(1);
  readonly tickets = signal<KitchenTicket[]>([]);
  readonly heights = signal<Record<number, number>>({});
}

/** QUI-1329 — solo existe lo que se ve, sin saltos y sin perder la posición. */
describe('KdsTicketListComponent', () => {
  const ticket = (id: number): KitchenTicket => ({
    id,
    store_id: 1,
    order_id: id,
    status: 'pending',
    fired_at: '2026-12-22T13:00:00Z',
    items: [],
  });
  const frames = async (n = 6) => {
    for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  };

  async function render(zoom = 1) {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const fixture = TestBed.createComponent(HostComponent);
    const host = fixture.componentInstance;
    const all = Array.from({ length: COUNT }, (_, i) => ticket(i + 1));
    host.zoom.set(zoom);
    host.heights.set(Object.fromEntries(all.map((t) => [t.id, heightOf(t.id)])));
    host.tickets.set(all);
    fixture.autoDetectChanges();
    await frames();
    const root = fixture.nativeElement as HTMLElement;
    const scroller = root.querySelector('.scroller') as HTMLElement;
    const cards = () => [...root.querySelectorAll<HTMLElement>('.probe')];
    /** Tarjetas que de verdad se ven, con su posición en pantalla. */
    const visible = () => {
      const box = scroller.getBoundingClientRect();
      return cards()
        .map((el) => ({ id: Number(el.textContent), rect: el.getBoundingClientRect() }))
        .filter(({ rect }) => rect.bottom > box.top && rect.top < box.bottom);
    };
    return { fixture, host, scroller, cards, visible };
  }

  for (const zoom of [1, 1.35, 1.7]) {
    it(`monta pocas tarjetas y nunca deja un hueco al desplazar (tamaño ${zoom})`, async () => {
      const { scroller, cards, visible } = await render(zoom);
      for (const part of [0, 0.25, 0.5, 0.75, 1]) {
        scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) * part;
        await frames();
        expect(cards().length).toBeLessThan(30);
        const box = scroller.getBoundingClientRect();
        const seen = visible();
        expect(seen[0].rect.top).toBeLessThanOrEqual(box.top + 10 * zoom);
        expect(seen[seen.length - 1].rect.bottom).toBeGreaterThanOrEqual(box.bottom - 10 * zoom);
        expect(seen.map((c) => c.id)).toEqual(seen.map((_, i) => seen[0].id + i));
      }
      // Lo recién medido alarga la lista: el final real llega al seguir bajando.
      scroller.scrollTop = scroller.scrollHeight;
      await frames();
      expect(cards().at(-1)?.textContent).toBe(String(COUNT));
    });
  }

  for (const zoom of [1, 1.7]) {
    it(`lo que se está mirando no se mueve si algo cambia arriba (tamaño ${zoom})`, async () => {
      const { host, scroller, cards, visible } = await render(zoom);
      scroller.scrollTop = 20_000;
      await frames();
      // Caso límite: de la tarjeta de encima solo asoma su separación.
      const next = visible()[1];
      scroller.scrollTop += next.rect.top - scroller.getBoundingClientRect().top - 4 * zoom;
      await frames();
      const watched = visible()[0];
      expect(watched.id).toBe(next.id);
      const mountedAbove = Number(cards()[0].textContent);
      expect(mountedAbove).toBeLessThan(watched.id);
      const moved = () =>
        Math.abs((visible().find((c) => c.id === watched.id)?.rect.top ?? NaN) - watched.rect.top);

      host.tickets.update((list) => list.filter((t) => t.id !== 3)); // lejos, sin montar
      await frames();
      expect(moved()).withContext('sale uno lejano').toBeLessThan(2);
      host.heights.update((h) => ({ ...h, [watched.id - 1]: 420 })); // montada, encima
      await frames();
      expect(moved()).withContext('crece la de encima').toBeLessThan(2);
      host.tickets.update((list) => list.filter((t) => t.id !== watched.id - 1));
      await frames();
      expect(moved()).withContext('sale la de encima').toBeLessThan(2);
      host.tickets.update((list) => [ticket(1000), ...list]);
      await frames();
      expect(moved()).withContext('entra una arriba').toBeLessThan(2);
    });
  }

  it('subir por tarjetas nunca medidas no da saltos', async () => {
    const { scroller, visible } = await render();
    scroller.scrollTop = 20_000;
    await frames();
    for (let i = 0; i < 25; i++) {
      const before = visible()[0];
      scroller.scrollTop -= 150;
      await frames(3);
      const after = visible().find((c) => c.id === before.id);
      if (after) expect(Math.abs(after.rect.top - before.rect.top - 150)).toBeLessThan(2);
    }
  });

  it('con el inicio a la vista, el scroll no se toca', async () => {
    const { host, scroller, visible } = await render();
    host.tickets.update((list) => list.slice(1));
    await frames();
    expect(scroller.scrollTop).toBe(0);
    expect(visible()[0].id).toBe(2);
  });

  it('un cambio en un ticket no vuelve a crear las otras tarjetas', async () => {
    const { host, cards } = await render();
    const nodes = cards();
    host.tickets.update((list) => list.map((t) => (t.id === 2 ? { ...t, status: 'ready' } : t)));
    await frames();
    expect(cards()).toEqual(nodes);
  });

  it('al destruirse suelta el scroll y las mediciones', async () => {
    const { fixture } = await render();
    const removed = spyOn(document, 'removeEventListener').and.callThrough();
    const disconnected = spyOn(ResizeObserver.prototype, 'disconnect').and.callThrough();
    fixture.destroy();
    expect(removed.calls.allArgs().some(([type]) => (type as string) === 'scroll')).toBeTrue();
    expect(disconnected).toHaveBeenCalled();
  });
});
