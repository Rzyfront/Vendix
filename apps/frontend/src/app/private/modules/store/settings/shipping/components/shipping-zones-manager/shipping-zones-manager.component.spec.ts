import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ShippingRate, ShippingZoneWithRates } from '../../interfaces/shipping-zones.interface';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import { ShippingZonesManagerComponent } from './shipping-zones-manager.component';

/** QUI-1373 — zonas y tarifas de punta a punta. */
describe('ShippingZonesManagerComponent', () => {
  const rate = (id: number, method_id: number, method: string, extra: Partial<ShippingRate> = {}): ShippingRate => ({
    id,
    shipping_zone_id: 1,
    shipping_method_id: method_id,
    type: 'flat',
    base_cost: 8000,
    is_active: true,
    shipping_method: { id: method_id, name: method, type: 'own_fleet', is_active: true },
    ...extra,
  });
  const zone = (id: number, name: string, rates: ShippingRate[], extra: Partial<ShippingZoneWithRates> = {}): ShippingZoneWithRates => ({
    id,
    name,
    countries: ['CO'],
    regions: [],
    cities: [],
    is_active: true,
    is_system: false,
    shipping_rates: rates,
    ...extra,
  });

  let zones: ShippingZoneWithRates[];
  let shipping: jasmine.SpyObj<ShippingMethodsService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let fixture: ComponentFixture<ShippingZonesManagerComponent>;

  async function render(method_id: number | null = null): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [ShippingZonesManagerComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ShippingMethodsService, useValue: shipping },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['show']) },
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
      ],
    });
    fixture = TestBed.createComponent(ShippingZonesManagerComponent);
    fixture.componentRef.setInput('method_id', method_id);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  const button = (host: HTMLElement, label: string) =>
    host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

  beforeEach(() => {
    zones = [
      zone(3, 'Antioquia', []),
      zone(1, 'Medellín', [rate(10, 16, 'Domicilio'), rate(11, 17, 'Moto')], { cities: ['Medellín'] }),
    ];
    shipping = jasmine.createSpyObj<ShippingMethodsService>('ShippingMethodsService', [
      'getStoreZonesWithRates',
      'updateZone',
      'deleteZone',
      'duplicateZone',
      'updateRate',
      'deleteRate',
      'getRateTaxLabel',
    ]);
    shipping.getStoreZonesWithRates.and.callFake(() => of(zones));
    shipping.updateZone.and.returnValue(of(zones[0]));
    shipping.deleteZone.and.returnValue(of(undefined));
    shipping.duplicateZone.and.returnValue(of(zones[0]));
    shipping.updateRate.and.returnValue(of(zones[1].shipping_rates[0]));
    shipping.deleteRate.and.returnValue(of(undefined));
    shipping.getRateTaxLabel.and.returnValue(null);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
  });

  it('muestra la zona sin tarifa, lo dice y deja resolverlo', async () => {
    const host = await render();
    expect(host.textContent).toContain('Antioquia');
    expect(host.textContent).toContain('Zona sin tarifa: no se ofrece al cliente');
    button(host, 'Agregar tarifa en Antioquia')!.click();
    expect(fixture.componentInstance.rate_modal()).toEqual({ rate: null, zone_id: 3 });
  });

  it('Editar y Eliminar están a la vista en zonas y tarifas', async () => {
    const host = await render();
    for (const label of [
      'Editar zona Medellín',
      'Eliminar zona Medellín',
      'Editar tarifa Domicilio',
      'Eliminar tarifa Domicilio',
    ]) {
      expect(button(host, label)).withContext(label).not.toBeNull();
    }
  });

  it('en la vista de un método solo salen sus tarifas, pero todas las zonas', async () => {
    const host = await render(16);
    const rows = fixture.componentInstance.rows();
    expect(rows.map((r) => r.zone.name)).toEqual(['Medellín', 'Antioquia']);
    expect(rows[0].rates.map((r) => r.id)).toEqual([10]);
    expect(host.textContent).toContain('Sin tarifa de este método');
  });

  it('eliminar una zona compartida nombra los métodos y pide confirmar una sola vez', async () => {
    const host = await render();
    button(host, 'Eliminar zona Medellín')!.click();
    await fixture.whenStable();
    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    const { message } = dialog.confirm.calls.mostRecent().args[0];
    expect(message).toContain('Afecta a: Domicilio, Moto');
    expect(message).toContain('conservan su envío');
    expect(shipping.deleteZone).toHaveBeenCalledOnceWith(1);
    expect(shipping.getStoreZonesWithRates).toHaveBeenCalledTimes(2);
  });

  it('solo muestra lo que de verdad se cobra', async () => {
    await render();
    const c = fixture.componentInstance;
    const detail = (extra: Partial<ShippingRate>) =>
      c.rateDetail(rate(20, 16, 'X', { base_cost: 8000, ...extra }));
    expect(detail({ type: 'price_based', per_unit_cost: 500 })).toBe('$8000');
    expect(detail({ type: 'weight_based', per_unit_cost: 500 })).toBe('$8000 + $500 por kg');
    expect(detail({ type: 'free', min_val: 50000 })).toBe('Gratis · Desde $50000');
  });

  it('si se cancela no toca nada', async () => {
    dialog.confirm.and.resolveTo(false);
    await render();
    await fixture.componentInstance.toggleZone(zones[1]);
    await fixture.componentInstance.deleteRate(zones[1].shipping_rates[0]);
    expect(shipping.updateZone).not.toHaveBeenCalled();
    expect(shipping.deleteRate).not.toHaveBeenCalled();
  });

  it('busca por ciudad y por método', async () => {
    await render();
    const c = fixture.componentInstance;
    c.search.set('moto');
    expect(c.visible_rows().map((r) => r.zone.id)).toEqual([1]);
    c.search.set('antio');
    expect(c.visible_rows().map((r) => r.zone.id)).toEqual([3]);
  });

  it('busca sin tildes', async () => {
    zones = [zone(1, 'Medellín', []), zone(2, 'Centro', [], { cities: ['Bogotá'] })];
    await render();
    fixture.componentInstance.search.set('bogota');
    expect(fixture.componentInstance.visible_rows().map((r) => r.zone.id)).toEqual([2]);
  });

  it('una tarifa apagada se ve y se activa con un toque', async () => {
    zones = [zone(1, 'Medellín', [rate(10, 16, 'Domicilio', { is_active: false })])];
    const host = await render();
    expect(host.textContent).toContain('Tarifas apagadas: no se ofrece al cliente');
    button(host, 'Activar tarifa Domicilio')!.click();
    expect(shipping.updateRate).toHaveBeenCalledOnceWith(10, { is_active: true });
  });

  it('si no cargan las zonas lo dice en vez de mostrarlas vacías', async () => {
    shipping.getStoreZonesWithRates.and.returnValue(throwError(() => new Error('x')));
    const host = await render();
    expect(host.textContent).toContain('No pudimos cargar tus zonas');
    expect(host.textContent).not.toContain('Aún no tienes zonas');
  });
});
