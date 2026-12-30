import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { LoyaltyCounterService } from '../../loyalty-counter/loyalty-counter.service';
import { PosCartService } from './pos-cart.service';
import { PosLoyaltyService } from './pos-loyalty.service';
import { PosRewardHoldService } from './pos-reward-hold.service';

const REWARD: any = { id: 7, reward_type: 'product', product_id: 1, variant_id: null, product_name: 'Hamburguesa' };
const burger = { itemType: 'product', product: { id: '1' }, quantity: 1, unitPrice: 22000, finalPrice: 22000, totalPrice: 22000 };

describe('PosLoyaltyService: usar el premio en la caja (QUI-1492)', () => {
  let cartState: ReturnType<typeof signal<any>>;
  let applyCode: jasmine.Spy;
  let removeCoupon: jasmine.Spy;
  let prepare: jasmine.Spy;
  let forget: jasmine.Spy;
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
    forget = jasmine.createSpy('forget');
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    TestBed.configureTestingModule({
      providers: [
        { provide: PosCartService, useValue: { cartState, applyCode, removeCoupon, couponChecking: () => false } },
        { provide: LoyaltyCounterService, useValue: { prepare, forget } },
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

  describe('cobrar durante «Usar premio»', () => {
    const held = () => TestBed.inject(PosRewardHoldService).pending();

    it('el cobro espera desde el toque hasta que el código responde', async () => {
      const prepared = new Subject<object>();
      const applied = new Subject<object>();
      prepare.and.returnValue(prepared);
      applyCode.and.returnValue(applied);
      service.addProduct = async () => add(burger);
      expect(held()).toBeFalse();

      const using = service.use(REWARD);
      expect(held()).toBeTrue();
      prepared.next({ coupon_code: 'PREMIO-ABCD2345', product_id: 1, variant_id: null });
      prepared.complete();
      await using;
      // El producto ya entró a precio completo y el código todavía no se pide.
      expect(cartState().items.length).toBe(1);
      expect(held()).toBeTrue();
      await settle();
      expect(applyCode).toHaveBeenCalledTimes(1);
      expect(held()).toBeTrue();

      applied.next(cartState());
      applied.complete();
      await settle();
      expect(held()).toBeFalse();
    });

    it('si el premio falla, el cobro se libera', async () => {
      add(burger);
      applyCode.and.returnValue(throwError(() => new Error('Ya no sirve')));
      await service.use(REWARD);
      await settle();
      expect(toast.error).toHaveBeenCalledOnceWith('Ya no sirve');
      expect(held()).toBeFalse();
    });

    it('si falta elegir el producto, la venta se puede cobrar sin el premio', async () => {
      service.addProduct = async () => undefined;
      await service.use(REWARD);
      await settle();
      expect(service.note()).toContain('Hamburguesa');
      expect(held()).toBeFalse();
    });
  });

  it('«Consumidor final» es no tener cliente', () => {
    for (const document_number of ['222222222222', '222.222.222.222']) {
      cartState.update((state) => ({ ...state, customer: { id: 9, first_name: 'Consumidor', document_number } }));
      expect(service.customer()).withContext(document_number).toBeNull();
    }
    cartState.update((state) => ({ ...state, customer: { id: 9, first_name: 'Ana', document_number: '1020' } }));
    expect(service.customer()?.id).toBe(9);
  });

  it('la tarjeta que mostró vale para una venta: se olvida al vaciarla o al cambiar de cliente', async () => {
    await settle();
    add(burger);
    await settle();
    expect(forget).not.toHaveBeenCalled();
    cartState.update((state) => ({ ...state, customer: { id: 6, first_name: 'Beto' } }));
    await settle();
    expect(forget.calls.allArgs()).toEqual([[5]]);
    cartState.update((state) => ({ ...state, items: [], customer: null }));
    await settle();
    expect(forget.calls.allArgs()).toEqual([[5], [6]]);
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
