import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { provideRouter } from '@angular/router';
import { KitchenPrintLiveService } from '../../../../../../../shared/services/kitchen-print/kitchen-print-live.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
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
  const nobody = { enabled: true, prints: true, printer_ready: false, device: null, issues: [] };
  let kitchenPrint: { fetchStatus: jasmine.Spy; setThisDevice: jasmine.Spy };

  function build(settings: KitchenSettingsValue) {
    listStations = jasmine
      .createSpy('listStations')
      .and.returnValue(of([station(1, 'Cocina'), station(2, 'Barra'), station(3, 'Vieja', { is_active: false })]));
    kitchenPrint = {
      fetchStatus: jasmine.createSpy('fetchStatus').and.resolveTo(nobody),
      setThisDevice: jasmine.createSpy('setThisDevice').and.resolveTo({
        ...nobody, device: { name: 'Caja', is_this: true, is_online: true },
      }),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: KitchenPrintLiveService, useValue: kitchenPrint },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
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

  describe('QUI-1484 — «Enviar a cocina al pedir»', () => {
    const toggle = (row: HTMLElement | null) => row!.querySelector('button')!;

    it('nace apagado y sin consultar quién imprime', () => {
      const { q, component } = build({ kitchen_mode: 'physical' });
      expect(component.autoFire()).toBeFalse();
      expect(q('auto-fire-origins')).toBeNull();
      expect(kitchenPrint.fetchStatus).not.toHaveBeenCalled();
    });

    it('encender cubre todos los orígenes, también mesas y QR', () => {
      const { q, emitted } = build({ kitchen_mode: 'physical', tables_auto_fire_on_add: false });
      toggle(q('auto-fire')).click();
      expect(emitted[0]).toEqual(
        jasmine.objectContaining({
          kitchen_auto_fire: {
            enabled: true, before: { tables_auto_fire_on_add: false, qr_auto_fire: false },
          },
          tables_auto_fire_on_add: true, qr_auto_fire: true,
        }),
      );
    });

    it('apagar devuelve mesas y QR a como estaban, también después de recargar', () => {
      const { q, emitted, fixture } = build({ tables_auto_fire_on_add: true });
      toggle(q('auto-fire')).click();
      fixture.destroy();
      TestBed.resetTestingModule();
      const reloaded = build(JSON.parse(JSON.stringify(emitted[0])));
      toggle(reloaded.q('auto-fire')).click();
      expect(reloaded.emitted[0]).toEqual(
        jasmine.objectContaining({
          kitchen_auto_fire: { enabled: false }, tables_auto_fire_on_add: true, qr_auto_fire: false,
        }),
      );
    });

    it('«Ajustar por origen» muestra el valor guardado y apaga uno solo', () => {
      const { q, emitted, fixture, component } = build({
        kitchen_auto_fire: { enabled: true }, tables_auto_fire_on_add: true, qr_auto_fire: false,
      });
      expect(component.originsOn()).toBe(6);
      toggle(q('auto-fire-origins')).click();
      fixture.detectChanges();
      expect(q('stations-by-hand')?.textContent).toContain('estaciones de servicio no van solas');
      toggle(q('origin-online')).click();
      expect(emitted[0].kitchen_auto_fire).toEqual({ enabled: true, sources: { online: false } });
      toggle(q('origin-qr_auto_fire')).click();
      expect(emitted[1].qr_auto_fire).toBeTrue();
    });

    it('sin quién imprima avisa y deja marcar este equipo ahí mismo', async () => {
      const { q, fixture, component } = build({
        kitchen_mode: 'physical', kitchen_auto_fire: { enabled: true },
      });
      await fixture.whenStable();
      fixture.detectChanges();
      expect(q('who-prints')!.textContent).toContain('Nadie las imprime todavía');
      toggle(q('this-device-prints')).click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(kitchenPrint.setThisDevice).toHaveBeenCalledWith(true, jasmine.any(String));
      expect(component.thisDevicePrints()).toBeTrue();
      expect(q('who-prints')!.textContent).not.toContain('Nadie');
    });

    it('un área sin impresora se dice y se puede marcar este equipo', async () => {
      const { q, fixture, component } = build({
        kitchen_mode: 'physical', kitchen_auto_fire: { enabled: true },
      });
      const status = { ...nobody, areas_without_printer: ['Bar'] };
      kitchenPrint.setThisDevice.and.resolveTo({
        ...status, device: { name: 'Caja', is_this: true, is_online: true },
      });
      await fixture.whenStable();
      component.printStatus.set(status);
      fixture.detectChanges();
      expect(q('who-prints')!.textContent).toContain('Sin impresora: Bar');
      expect(q('who-prints')!.textContent).not.toContain('Nadie');
      toggle(q('this-device-prints')).click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(q('who-prints')!.textContent).toContain('Lo de Bar: Este equipo');
      expect(q('who-prints')!.textContent).not.toContain('Sin impresora');
    });

    it('en virtual no habla de impresoras', () => {
      const { q } = build({ kitchen_mode: 'virtual', kitchen_auto_fire: { enabled: true } });
      expect(q('auto-fire-origins')).not.toBeNull();
      expect(q('who-prints')).toBeNull();
      expect(kitchenPrint.fetchStatus).not.toHaveBeenCalled();
    });
  });
});
