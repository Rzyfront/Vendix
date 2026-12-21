import {
  Component,
  TemplateRef,
  provideZonelessChangeDetection,
  signal,
  viewChild,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import {
  OrderDetailSheetComponent,
  OrderDetailSheetLine,
  orderDetailItemCount,
} from './order-detail-sheet.component';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';

const line = (key: string, title: string, quantity: number, price: number): OrderDetailSheetLine => ({
  key,
  view: { title, quantity, unitPrice: price, lineTotal: price * quantity, image: null },
});

@Component({
  standalone: true,
  imports: [OrderDetailSheetComponent],
  template: `
    <ng-template #breakdown><p class="custom-breakdown">Desglose propio</p></ng-template>
    <app-order-detail-sheet
      [itemCount]="count()"
      [lines]="lines()"
      [breakdownTemplate]="useBreakdown() ? breakdown : null"
      totalLabel="Subtotal estimado"
      [total]="total()"
      [pinTotal]="pinTotal()"
      ctaLabel="Agregar a la mesa"
      ctaIcon="plus"
      [ctaDisabled]="disabled()"
      (closed)="events.push('closed')"
      (cta)="events.push('cta')"
      (quantityChange)="events.push('qty:' + $event.key + '=' + $event.quantity)"
      (remove)="events.push('remove:' + $event)"
    />
  `,
})
class HostComponent {
  readonly count = signal(2);
  readonly lines = signal<OrderDetailSheetLine[]>([
    line('70', 'Pizza', 2, 45000),
    line('71', 'Gaseosa', 1, 5000),
  ]);
  readonly total = signal(95000);
  readonly disabled = signal(false);
  readonly useBreakdown = signal(false);
  readonly pinTotal = signal(false);
  readonly breakdown = viewChild<TemplateRef<unknown>>('breakdown');
  readonly events: string[] = [];
}

describe('OrderDetailSheetComponent — cajón «Tu pedido» compartido (tienda y mesa)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let el: HTMLElement;

  const q = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = el): T =>
    root.querySelector(sel) as T;
  const text = (node: Element | null): string =>
    (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (n: number) => `$${n}`,
            loadCurrency: () => Promise.resolve(),
            currencyCode: signal('COP'),
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    await fixture.whenStable();
    el = fixture.nativeElement as HTMLElement;
  });
  afterEach(() => fixture.destroy());

  it('pinta velo, asa, encabezado «Tu pedido (N productos)» y una tarjeta por línea', () => {
    expect(q('.sheet-overlay')).not.toBeNull();
    expect(q('.sheet-handle')).not.toBeNull();
    expect(q('.sheet-drawer').getAttribute('role')).toBe('dialog');
    expect(text(q('.sheet-title'))).toBe('Tu pedido (2 productos)');
    const cards = el.querySelectorAll('.sheet-lines app-order-line-item');
    expect(cards.length).toBe(2);
    expect(text(cards[0].querySelector('h4'))).toBe('Pizza');
    expect(text(cards[0])).toContain('$45000 c/u');
    expect(text(cards[0])).toContain('$90000');
  });

  it('un solo producto dice «1 producto»', async () => {
    fixture.componentInstance.count.set(1);
    await fixture.whenStable();
    expect(text(q('.sheet-title'))).toBe('Tu pedido (1 producto)');
  });

  it('−/+ y eliminar salen con la clave de la línea; el padre decide', async () => {
    const pizza = el.querySelectorAll('.sheet-lines app-order-line-item')[0];
    q<HTMLButtonElement>('[aria-label="Aumentar cantidad"]', pizza).click();
    q<HTMLButtonElement>('[aria-label="Disminuir cantidad"]', pizza).click();
    q<HTMLButtonElement>('[aria-label="Eliminar Pizza"]', pizza).click();
    expect(fixture.componentInstance.events).toEqual(['qty:70=3', 'qty:70=1', 'remove:70']);
  });

  it('sin desglose propio muestra la fila de total con su rótulo', () => {
    expect(text(q('.sheet-breakdown .sheet-total-label'))).toBe('Subtotal estimado');
    expect(text(q('[data-testid="order-sheet-total"]'))).toBe('$95000');
  });

  it('total fijo solo cuando el padre lo pide (la mesa); la tienda sigue con el cuerpo entero desplazable', async () => {
    const drawer = q('.sheet-drawer');
    expect(drawer.classList).not.toContain('sheet-drawer--pinned-total');
    expect(getComputedStyle(q('.sheet-body')).overflowY).toBe('auto');

    fixture.componentInstance.pinTotal.set(true);
    await fixture.whenStable();
    expect(drawer.classList).toContain('sheet-drawer--pinned-total');
    expect(getComputedStyle(q('.sheet-body')).overflowY).toBe('hidden');
    expect(getComputedStyle(q('.sheet-lines')).overflowY).toBe('auto');
    expect(getComputedStyle(q('.sheet-breakdown')).flexShrink).toBe('0');
  });

  it('con plantilla de desglose la usa en lugar de la fila de total', async () => {
    fixture.componentInstance.useBreakdown.set(true);
    await fixture.whenStable();
    expect(text(q('.sheet-breakdown'))).toBe('Desglose propio');
  });

  it('la X, el asa y el velo cierran; el botón principal emite y respeta disabled', async () => {
    q<HTMLButtonElement>('.sheet-close').click();
    q<HTMLButtonElement>('.sheet-handle').click();
    q('.sheet-overlay').click();
    const cta = q<HTMLButtonElement>('[data-testid="order-sheet-cta"]');
    expect(text(cta)).toBe('Agregar a la mesa');
    cta.click();
    expect(fixture.componentInstance.events).toEqual(['closed', 'closed', 'closed', 'cta']);

    fixture.componentInstance.disabled.set(true);
    await fixture.whenStable();
    expect(cta.disabled).toBeTrue();
  });
});

describe('orderDetailItemCount (regla de «Tu pedido (N productos)»)', () => {
  it('suma unidades como el carrito de la tienda (item_count = Σ quantity), no líneas', () => {
    expect(orderDetailItemCount([])).toBe(0);
    expect(orderDetailItemCount([line('a', 'Sencilla', 2, 1000), line('b', 'Doble', 1, 2000)])).toBe(3);
  });
});
