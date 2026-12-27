import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of } from 'rxjs';

import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { StoreShippingMethod } from '../../interfaces/shipping-methods.interface';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import { MethodDetailComponent } from './method-detail.component';

/** QUI-1373 — el interruptor de distancia nunca queda bloqueado ni atascado. */
describe('MethodDetailComponent — cobro por distancia', () => {
  const method = { id: 16, name: 'Domicilio', distance_pricing_enabled: false, is_active: true } as StoreShippingMethod;
  let shipping: jasmine.SpyObj<ShippingMethodsService>;

  function build(loaded: StoreShippingMethod): MethodDetailComponent {
    shipping = jasmine.createSpyObj<ShippingMethodsService>('ShippingMethodsService', [
      'getShippingMethod',
      'updateStoreShippingMethod',
    ]);
    shipping.getShippingMethod.and.returnValue(of(loaded));
    shipping.updateStoreShippingMethod.and.returnValue(of({ ...loaded, distance_pricing_enabled: true }));
    TestBed.overrideComponent(MethodDetailComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      imports: [MethodDetailComponent],
      providers: [
        { provide: ShippingMethodsService, useValue: shipping },
        { provide: ActivatedRoute, useValue: { params: of({ methodId: '16' }) } },
        { provide: Router, useValue: jasmine.createSpyObj('Router', ['navigate']) },
        { provide: HttpClient, useValue: { get: () => of([]) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['show']) },
        { provide: DialogService, useValue: jasmine.createSpyObj('DialogService', ['confirm']) },
      ],
    });
    const c = TestBed.createComponent(MethodDetailComponent).componentInstance;
    c.ngOnInit();
    return c;
  }

  it('sin punto de salida lo pide y, al guardarlo, queda activado', () => {
    const c = build(method);
    c.onDistanceToggle(true);
    expect(c.asking_origin()).toBeTrue();
    c.onOriginSaved({ ...method, origin_latitude: 6, origin_longitude: -75, distance_pricing_enabled: true });
    expect(c.asking_origin()).toBeFalse();
    expect(c.distance_enabled()).toBeTrue();
    expect(c.distance_dirty()).toBeFalse();
  });

  it('si se cierra sin elegir punto, el interruptor vuelve a apagado', () => {
    const c = build(method);
    c.onDistanceToggle(true);
    expect(c.distance_enabled()).toBeTrue();
    c.cancelOriginRequest();
    expect(c.distance_enabled()).toBeFalse();
    expect(shipping.updateStoreShippingMethod).not.toHaveBeenCalled();
  });

  it('con punto guardado no lo pide otra vez y se guarda con el botón', () => {
    const c = build({ ...method, origin_latitude: 6, origin_longitude: -75 });
    c.onDistanceToggle(true);
    expect(c.asking_origin()).toBeFalse();
    expect(c.distance_dirty()).toBeTrue();
    c.saveDistanceConfig();
    expect(shipping.updateStoreShippingMethod).toHaveBeenCalledOnceWith(16, { distance_pricing_enabled: true });
  });
});
