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
    expect(emitted[0].kitchen_mode).toBe('virtual');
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
