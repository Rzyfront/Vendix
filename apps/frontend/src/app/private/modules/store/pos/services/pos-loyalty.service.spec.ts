import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { LoyaltyCounterService } from '../../loyalty-counter/loyalty-counter.service';
import { PosCartService } from './pos-cart.service';
import { PosLoyaltyService } from './pos-loyalty.service';

const REWARD: any = { id: 7, reward_type: 'product', product_id: 1, variant_id: null, product_name: 'Hamburguesa' };
const burger = { itemType: 'product', product: { id: '1' }, quantity: 1, unitPrice: 22000, finalPrice: 22000, totalPrice: 22000 };

describe('PosLoyaltyService: usar el premio en la caja (QUI-1492)', () => {
  let cartState: ReturnType<typeof signal<any>>;
  let applyCode: jasmine.Spy;
  let removeCoupon: jasmine.Spy;
  let prepare: jasmine.Spy;
  let toast: jasmine.SpyObj<ToastService>;
  let service: PosLoyaltyService;

  beforeEach(() => {
    cartState = signal<any>({
      items: [], customer: { id: 5, first_name: 'Ana' }, summary: { total: 0 }, linkedOrderId: null,
    });
    applyCode = jasmine.createSpy('applyCode').and.callFake(() => of(cartState()));
    removeCoupon = jasmine.createSpy('removeCoupon').and.callFake(() => of(cartState()));
    prepare = jasmine
      .createSpy('prepare')
      .and.returnValue(of({ coupon_code: 'PREMIO-ABCD2345', product_id: 1, variant_id: null }));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    TestBed.configureTestingModule({
      providers: [
        { provide: PosCartService, useValue: { cartState, applyCode, removeCoupon, couponChecking: () => false } },
        { provide: LoyaltyCounterService, useValue: { prepare } },
        { provide: ToastService, useValue: toast },
      ],
    });
    service = TestBed.inject(PosLoyaltyService);
  });

  const settle = async () => {
    TestBed.tick();
    await new Promise((resolve) => setTimeout(resolve));
    TestBed.tick();
  };
  const add = (item: object) => cartState.update((state) => ({ ...state, items: [...state.items, item] }));

  it('agrega el producto que falta y luego pone el código', async () => {
    const order: string[] = [];
    service.addProduct = async () => {
      order.push('producto');
      add(burger);
    };
    applyCode.and.callFake(() => {
      order.push('código');
      return of(cartState());
    });
    await service.use(REWARD);
    await settle();
    expect(order).toEqual(['producto', 'código']);
    expect(prepare).toHaveBeenCalledOnceWith(7, 5);
  });

  it('con el producto ya en la venta no lo agrega otra vez', async () => {
    add(burger);
    service.addProduct = jasmine.createSpy('addProduct').and.resolveTo();
    await service.use(REWARD);
    await settle();
    expect(service.addProduct).not.toHaveBeenCalled();
    expect(applyCode).toHaveBeenCalledOnceWith('PREMIO-ABCD2345');
  });

  it('si el producto pide opciones, espera a que entre; con otro cliente se olvida', async () => {
    service.addProduct = async () => undefined;
    await service.use(REWARD);
    await settle();
    expect(applyCode).not.toHaveBeenCalled();
    expect(service.note()).toContain('Hamburguesa');

    cartState.update((state) => ({ ...state, customer: { id: 6, first_name: 'Beto' } }));
    await settle();
    add(burger);
    await settle();
    expect(applyCode).not.toHaveBeenCalled();
    expect(service.note()).toBe('');
  });

  it('si el premio ya no sirve, lo dice y no toca la venta', async () => {
    prepare.and.returnValue(throwError(() => ({ error: { error_code: 'LOYALTY_REWARD_EXPIRED' } })));
    service.addProduct = jasmine.createSpy('addProduct').and.resolveTo();
    await service.use(REWARD);
    await settle();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(service.addProduct).not.toHaveBeenCalled();
    expect(applyCode).not.toHaveBeenCalled();
  });

  it('quitar solo quita un premio, no un cupón', () => {
    cartState.update((state) => ({ ...state, appliedCoupon: { code: 'BIENVENIDA' } }));
    service.remove();
    expect(removeCoupon).not.toHaveBeenCalled();
    cartState.update((state) => ({ ...state, appliedCoupon: { code: 'PREMIO-ABCD2345' } }));
    service.remove();
    expect(removeCoupon).toHaveBeenCalledTimes(1);
  });
});
