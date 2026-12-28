import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';

import {
  RestaurantSettings,
  RestaurantSettingsForm,
} from './restaurant-settings-form.component';

/** QUI-1313 — Configuración › Mesas › «No permitir cerrar mesa sin pago». */
describe('RestaurantSettingsForm · No permitir cerrar mesa sin pago', () => {
  function build(settings: RestaurantSettings) {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({ initialState: {} }),
      ],
    });
    const fixture = TestBed.createComponent(RestaurantSettingsForm);
    fixture.componentRef.setInput('settings', settings);
    const emitted: RestaurantSettings[] = [];
    fixture.componentInstance.settingsChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, emitted };
  }

  it('muestra el interruptor en «Cobro en mesa», apagado cuando la tienda no lo tiene', () => {
    const { fixture, component } = build({ enable_table_checkout: true });

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('No permitir cerrar mesa sin pago');
    expect(component.blockCloseWithoutPaymentControl.value).toBeFalse();
  });

  it('refleja el valor guardado y lo envía al cambiarlo', () => {
    const { component, emitted } = build({
      enable_table_checkout: false,
      block_close_without_payment: true,
    });
    expect(component.blockCloseWithoutPaymentControl.value).toBeTrue();

    component.blockCloseWithoutPaymentControl.setValue(false);
    component.onFieldChange();

    expect(emitted.length).toBe(1);
    expect(emitted[0].block_close_without_payment).toBeFalse();
    // Las demás claves siguen viajando como hoy.
    expect(emitted[0].enable_table_checkout).toBeFalse();
    // QUI-1301 — el modo de cocina lo edita la sección «Cocina»: no se inventa.
    expect(emitted[0].kitchen_mode).toBeUndefined();
  });
});

/** QUI-1321 — Configuración › Mesas › «Buscar productos por categorías». */
describe('RestaurantSettingsForm · Buscar productos por categorías', () => {
  function build(settings: RestaurantSettings) {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({ initialState: {} }),
      ],
    });
    const fixture = TestBed.createComponent(RestaurantSettingsForm);
    fixture.componentRef.setInput('settings', settings);
    const emitted: RestaurantSettings[] = [];
    fixture.componentInstance.settingsChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, emitted };
  }

  it('muestra el interruptor en «Mesas», apagado cuando la tienda no lo tiene', () => {
    const { fixture, component } = build({ enable_table_checkout: false });
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Buscar productos por categorías');
    expect(component.tableSearchByCategoriesControl.value).toBeFalse();
  });

  it('«Entregas automáticas» nace apagado y se envía al encenderlo (QUI-1458)', () => {
    const { fixture, component, emitted } = build({ enable_table_checkout: false });
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Entregas automáticas');
    expect(component.autoDeliveryControl.value).toBeFalse();

    component.autoDeliveryControl.setValue(true);
    component.onFieldChange();
    expect(emitted[0].auto_delivery).toBeTrue();
  });

  it('refleja el valor guardado y lo envía al cambiarlo', () => {
    const { component, emitted } = build({
      enable_table_checkout: false,
      table_search_by_categories: true,
    });
    expect(component.tableSearchByCategoriesControl.value).toBeTrue();

    component.tableSearchByCategoriesControl.setValue(false);
    component.onFieldChange();

    expect(emitted.length).toBe(1);
    expect(emitted[0].table_search_by_categories).toBeFalse();
    // Las demás claves siguen viajando como hoy.
    expect(emitted[0].enable_table_checkout).toBeFalse();
    expect(emitted[0].block_close_without_payment).toBeFalse();
  });
});

/** QUI-1301 — el modo de cocina salió de esta sección y no se pisa desde aquí. */
describe('RestaurantSettingsForm · conserva el modo de cocina', () => {
  it('ya no muestra el interruptor «KDS físico» y reenvía kitchen_mode/hybrid_printing intactos', () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({ initialState: {} }),
      ],
    });
    const fixture = TestBed.createComponent(RestaurantSettingsForm);
    fixture.componentRef.setInput('settings', {
      enable_table_checkout: false,
      kitchen_mode: 'hybrid',
      hybrid_printing: { print_trigger: 'on_preparation', screen_only_kds_ids: [3] },
    } as RestaurantSettings);
    const emitted: RestaurantSettings[] = [];
    fixture.componentInstance.settingsChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).not.toContain('KDS físico');

    fixture.componentInstance.enableTableCheckoutControl.setValue(true);
    fixture.componentInstance.onFieldChange();

    expect(emitted[0].kitchen_mode).toBe('hybrid');
    expect(emitted[0].hybrid_printing).toEqual({
      print_trigger: 'on_preparation',
      screen_only_kds_ids: [3],
    });
    expect(emitted[0].enable_table_checkout).toBeTrue();
  });
});
