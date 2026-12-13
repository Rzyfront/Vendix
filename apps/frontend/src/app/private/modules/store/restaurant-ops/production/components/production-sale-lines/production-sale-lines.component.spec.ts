import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { TooltipComponent } from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import type { ProductionOrderSaleLine } from '../../interfaces';
import { ProductionSaleLinesComponent } from './production-sale-lines.component';

/**
 * QUI-1000 R4 (aprobado por Rafael) — la adición descuenta el stock de su
 * insumo; su receta se muestra solo como referencia y debe decirlo.
 */
describe('ProductionSaleLinesComponent — receta de la adición (QUI-1000 R4)', () => {
  let fixture: ComponentFixture<ProductionSaleLinesComponent>;
  const tooltipOf = (pill: Element | null | undefined): string =>
    fixture.debugElement
      .queryAll(By.directive(TooltipComponent))
      .find((d) => !!pill && (d.nativeElement as HTMLElement).contains(pill))
      ?.componentInstance.content() ?? '';

  const lineWith = (recipe: ProductionOrderSaleLine['addons'][number]['recipe']): ProductionOrderSaleLine => ({
    order_item_id: 1,
    quantity: 2,
    notes: null,
    addons: [
      { group_name: 'Cubierta', option_name: 'Ganache', note: null, image_url: null, recipe },
    ],
  });

  function render(line: ProductionOrderSaleLine): HTMLElement {
    TestBed.configureTestingModule({
      imports: [ProductionSaleLinesComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    fixture = TestBed.createComponent(ProductionSaleLinesComponent);
    fixture.componentRef.setInput('lines', [line]);
    fixture.componentRef.setInput('productName', 'Torta');
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('etiqueta la receta con la píldora «Referencia» y explica el descuento en el tooltip', () => {
    const el = render(lineWith({ components: [{ name: 'Chocolate', quantity: 90, unit: 'g' }] }));
    const label = el.querySelector('[data-testid="addon-recipe-reference-label"]');
    expect(label?.textContent?.trim()).toBe('Referencia');
    expect(tooltipOf(label)).toContain('Receta de referencia: se descuenta del stock del insumo');
    expect(el.textContent).toContain('Chocolate');
  });

  it('sin receta no muestra la etiqueta', () => {
    const el = render(lineWith(null));
    expect(el.querySelector('[data-testid="addon-recipe-reference-label"]')).toBeNull();
  });
});

/**
 * Regla de producto: las notas se ven siempre. Este bloque lo usan el detalle
 * de Producción, su modal y el detalle de Planta.
 */
describe('ProductionSaleLinesComponent — notas siempre visibles', () => {
  function render(orderNotes: string | null, lineNotes: string | null): HTMLElement {
    TestBed.configureTestingModule({
      imports: [ProductionSaleLinesComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    const fixture = TestBed.createComponent(ProductionSaleLinesComponent);
    fixture.componentRef.setInput('saleOrder', {
      id: 77,
      order_number: 'ECO-77',
      state: 'processing',
      customer_name: 'Ana Ruiz',
      due_at: null,
      notes: orderNotes,
    });
    fixture.componentRef.setInput('lines', [
      { order_item_id: 1, quantity: 1, notes: lineNotes, addons: [] },
    ]);
    fixture.componentRef.setInput('productName', 'Torta');
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('pinta la nota de la orden y la nota de la línea, sin tooltip', () => {
    const el = render('  Entregar a las 3 pm  ', 'Dedicatoria: Feliz día');

    const note = el.querySelector('[data-testid="sale-order-note"]');
    expect(note?.textContent).toContain('Nota de la orden');
    expect(note?.textContent).toContain('Entregar a las 3 pm');
    expect(note?.getAttribute('title')).toBeNull();
    expect(el.querySelector('[data-testid="sale-line-note"]')?.textContent).toContain(
      'Dedicatoria: Feliz día',
    );
  });

  it('sin nota de la orden no deja un bloque vacío', () => {
    const el = render('   ', null);
    expect(el.querySelector('[data-testid="sale-order-note"]')).toBeNull();
    expect(el.querySelector('[data-testid="sale-line-note"]')).toBeNull();
  });

  it('QUI-1152: la nota de la línea sale sin el JSON de la reserva de un servicio', () => {
    const marker = '[BOOKING:{"booking_id":null,"provider_name":"Ana Gómez","date":"2026-12-12"}]';
    const el = render(null, `Llevar bloqueador ${marker}`);
    const note = el.querySelector('[data-testid="sale-line-note"]')?.textContent ?? '';
    expect(note).toContain('Llevar bloqueador');
    expect(el.textContent).not.toContain('{');
    expect(el.textContent).not.toContain('BOOKING');
  });

  it('QUI-1152: una nota que solo trae la reserva no deja un bloque vacío', () => {
    const el = render(null, '[BOOKING:{"booking_id":null}]');
    expect(el.querySelector('[data-testid="sale-line-note"]')).toBeNull();
  });

  // Hotfix G — notas largas, sin espacios o con saltos dentro de su tarjeta.
  it('formato (hotfix G): nota sin espacios contenida y saltos de línea conservados', () => {
    const LONG = 'https://example.com/pedido/' + 'x'.repeat(260);
    const MULTI = 'Dedicatoria: Feliz día\nVelas: 2\nSin nueces';
    const el = render(LONG, MULTI);
    el.style.display = 'block';
    el.style.width = '260px';

    const block = el.querySelector('[data-testid="sale-order-note"]')!;
    const orderText = el.querySelector('[data-testid="sale-order-note-text"]') as HTMLElement;
    expect(orderText.textContent).toBe(LONG);
    expect(orderText.getBoundingClientRect().right).toBeLessThanOrEqual(
      block.getBoundingClientRect().right + 1,
    );

    const lineNote = el.querySelector('[data-testid="sale-line-note"]') as HTMLElement;
    expect(lineNote.textContent).toContain(MULTI);
    expect(getComputedStyle(lineNote).whiteSpace).toBe('pre-line');
    expect(getComputedStyle(lineNote).overflowWrap).toBe('anywhere');
  });
});
