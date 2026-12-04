import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ProductionSaleLinesComponent } from './production-sale-lines.component';

/**
 * QUI-898 — el bloque «Pedido de venta» (detalle de Producción, su modal y
 * el detalle de Planta) muestra la nota informal de la mesa como píldora.
 */
describe('ProductionSaleLinesComponent — nota informal de la mesa', () => {
  function render(tableNote: string | null): HTMLElement {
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
      order_number: 'POS-0077',
      state: 'processing',
      customer_name: 'Mesa 4',
      due_at: null,
      table_note: tableNote,
    });
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('pinta la píldora con la nota de la mesa', () => {
    const pill = render('Cumpleaños: vela').querySelector('[data-testid="table-note-pill"]');
    expect(pill?.textContent).toContain('Mesa: Cumpleaños: vela');
  });

  it('sin nota no hay píldora', () => {
    expect(render(null).querySelector('[data-testid="table-note-pill"]')).toBeNull();
  });
});
