import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import type { ProductionOrderSaleLine } from '../../interfaces';
import { ProductionSaleLinesComponent } from './production-sale-lines.component';

/**
 * QUI-1000 R4 (aprobado por Rafael) — la adición descuenta el stock de su
 * insumo; su receta se muestra solo como referencia y debe decirlo.
 */
describe('ProductionSaleLinesComponent — receta de la adición (QUI-1000 R4)', () => {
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
    const fixture = TestBed.createComponent(ProductionSaleLinesComponent);
    fixture.componentRef.setInput('lines', [line]);
    fixture.componentRef.setInput('productName', 'Torta');
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('etiqueta la receta como referencia: se descuenta del stock del insumo', () => {
    const el = render(lineWith({ components: [{ name: 'Chocolate', quantity: 90, unit: 'g' }] }));
    const label = el.querySelector('[data-testid="addon-recipe-reference-label"]');
    expect(label?.textContent).toContain('Receta de referencia — se descuenta del stock del insumo');
    expect(el.textContent).toContain('Chocolate');
  });

  it('sin receta no muestra la etiqueta', () => {
    const el = render(lineWith(null));
    expect(el.querySelector('[data-testid="addon-recipe-reference-label"]')).toBeNull();
  });
});
