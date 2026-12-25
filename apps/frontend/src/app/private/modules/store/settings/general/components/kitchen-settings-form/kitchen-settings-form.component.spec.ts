import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { KdsStationsService } from '../../../../restaurant-ops/kds/services/kds-stations.service';
import type { KdsStation } from '../../../../restaurant-ops/kds/interfaces/kds-station.interface';
import {
  KitchenSettingsForm,
  KitchenSettingsValue,
} from './kitchen-settings-form.component';

/** QUI-1301 — Configuración › Mesas › Cocina: tres modos e impresión del híbrido. */
describe('KitchenSettingsForm', () => {
  const station = (id: number, name: string, extra: Partial<KdsStation> = {}): KdsStation => ({
    id,
    store_id: 1,
    name,
    code: name.toLowerCase(),
    description: null,
    is_active: true,
    is_default: id === 1,
    location_id: null,
    ...extra,
  });
  let listStations: jasmine.Spy;

  function build(settings: KitchenSettingsValue) {
    listStations = jasmine
      .createSpy('listStations')
      .and.returnValue(of([station(1, 'Cocina'), station(2, 'Barra'), station(3, 'Vieja', { is_active: false })]));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: KdsStationsService, useValue: { listStations } },
      ],
    });
    const fixture = TestBed.createComponent(KitchenSettingsForm);
    fixture.componentRef.setInput('settings', settings);
    const emitted: KitchenSettingsValue[] = [];
    fixture.componentInstance.settingsChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const q = (id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    return { fixture, component: fixture.componentInstance, emitted, el, q };
  }

  it('tienda existente sin ajuste: Virtual seleccionado, sin ajustes de impresión ni requests', () => {
    const { q } = build({});
    expect(q('kitchen-mode-virtual')?.getAttribute('aria-checked')).toBe('true');
    expect(q('kitchen-mode-physical')?.getAttribute('aria-checked')).toBe('false');
    expect(q('hybrid-printing')).toBeNull();
    expect(listStations).not.toHaveBeenCalled();
  });

  it('físico guardado se muestra como Físico, sin ajustes de impresión', () => {
    const { q } = build({ kitchen_mode: 'physical' });
    expect(q('kitchen-mode-physical')?.getAttribute('aria-checked')).toBe('true');
    expect(q('hybrid-printing')).toBeNull();
  });

  it('elegir Híbrido emite el modo con impresión segura por defecto (manual, todas imprimen)', () => {
    const { q, emitted } = build({ kitchen_mode: 'virtual' });
    q('kitchen-mode-hybrid')!.click();
    expect(emitted).toEqual([
      {
        kitchen_mode: 'hybrid',
        hybrid_printing: { print_trigger: 'manual', screen_only_kds_ids: [] },
      },
    ]);
  });

  it('en híbrido muestra cuándo imprimir y las estaciones activas que imprimen', async () => {
    const { q, fixture, el } = build({ kitchen_mode: 'hybrid' });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(q('hybrid-printing')).not.toBeNull();
    expect(q('print-trigger-manual')?.getAttribute('aria-checked')).toBe('true');
    expect(listStations).toHaveBeenCalledTimes(1);
    expect(q('station-print-1')).not.toBeNull();
    expect(q('station-print-2')).not.toBeNull();
    expect(q('station-print-3')).toBeNull();
    expect(el.textContent).toContain('2 de 2');
  });

  it('«Al pasar a preparación» se guarda conservando las estaciones', () => {
    const { q, emitted } = build({
      kitchen_mode: 'hybrid',
      hybrid_printing: { print_trigger: 'manual', screen_only_kds_ids: [2] },
    });
    q('print-trigger-on_preparation')!.click();
    expect(emitted[0]).toEqual({
      kitchen_mode: 'hybrid',
      hybrid_printing: { print_trigger: 'on_preparation', screen_only_kds_ids: [2] },
    });
  });

  it('por estación: apagar una la deja en «solo pantalla» y encenderla la devuelve', () => {
    const { component, emitted } = build({
      kitchen_mode: 'hybrid',
      hybrid_printing: { print_trigger: 'on_fire', screen_only_kds_ids: [2] },
    });
    expect(component.stationPrints(1)).toBeTrue();
    expect(component.stationPrints(2)).toBeFalse();

    component.setStationPrints(1, false);
    component.setStationPrints(2, true);

    expect(emitted[0].hybrid_printing).toEqual({ print_trigger: 'on_fire', screen_only_kds_ids: [1, 2] });
    expect(emitted[1].hybrid_printing).toEqual({ print_trigger: 'on_fire', screen_only_kds_ids: [] });
  });

  it('volver a Virtual conserva los ajustes del híbrido para la próxima vez', () => {
    const { q, emitted } = build({
      kitchen_mode: 'hybrid',
      hybrid_printing: { print_trigger: 'on_fire', screen_only_kds_ids: [2] },
    });
    q('kitchen-mode-virtual')!.click();
    expect(emitted[0]).toEqual({
      kitchen_mode: 'virtual',
      hybrid_printing: { print_trigger: 'on_fire', screen_only_kds_ids: [2] },
    });
  });
});
