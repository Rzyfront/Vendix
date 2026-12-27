import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { PosSellerCodeFieldComponent } from '../components/pos-seller-code-field/pos-seller-code-field.component';
import { PosSellerCodeService } from './pos-seller-code.service';

describe('PosSellerCodeService · código de vendedor (QUI-1284)', () => {
  const pos = signal<Record<string, unknown>>({});
  let service: PosSellerCodeService;
  let http: HttpTestingController;

  beforeEach(() => {
    jasmine.clock().install();
    pos.set({ seller_code_enabled: true });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreSettingsFacade, useValue: { pos } },
      ],
    });
    service = TestBed.inject(PosSellerCodeService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    jasmine.clock().uninstall();
  });

  const lookup = (code: string) =>
    http.expectOne((r) => r.url.endsWith('/seller-by-code') && r.params.get('code') === code);
  const ana = { data: { id: 2, first_name: 'Ana', last_name: 'Ruiz' } };
  /** Deja correr las promesas pendientes (el reloj está simulado). */
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it('apagada: no frena el cobro, no envía nada y no consulta la orden', async () => {
    pos.set({ seller_code_enabled: false, seller_code_required: true });
    service.setCode('');
    await service.useOrder(10);
    expect(service.required()).toBeFalse();
    expect(service.ready()).toBeTrue();
    expect(service.payload()).toEqual({});
  });

  it('muestra al dueño del código y, al corregirlo, cambia el nombre', async () => {
    service.setCode(' a1 ');
    expect(service.ready()).toBeFalse();
    jasmine.clock().tick(300);
    lookup('A1').flush(ana);
    await settle();
    expect(service.sellerName()).toBe('Ana Ruiz');
    expect(service.ready()).toBeTrue();
    expect(service.payload()).toEqual({ seller_code: 'A1' });

    service.setCode('J1');
    expect(service.sellerName()).toBeNull();
    jasmine.clock().tick(300);
    lookup('J1').flush({ data: { id: 3, first_name: 'Juan', last_name: 'Paz' } });
    await settle();
    expect(service.sellerName()).toBe('Juan Paz');
  });

  it('una respuesta atrasada de un código ya corregido no pone su nombre', async () => {
    service.setCode('A1');
    jasmine.clock().tick(300);
    const late = lookup('A1');
    service.setCode('J1');
    late.flush(ana);
    await settle();
    expect(service.sellerName()).toBeNull();
    service.clear();
  });

  it('un código que no existe avisa y no deja cobrar con él', async () => {
    service.setCode('X9');
    const result = service.confirm();
    lookup('X9').flush(
      { error_code: 'SELLER_CODE_NOT_FOUND_001', message: 'No existe' },
      { status: 422, statusText: 'x' },
    );
    expect(await result).toBeFalse();
    expect(service.error()).toBeTruthy();
    expect(service.ready()).toBeFalse();
  });

  it('obligatorio: sin código no está listo y dice qué falta; opcional: sí', async () => {
    expect(service.ready()).toBeTrue();
    pos.set({ seller_code_enabled: true, seller_code_required: true });
    expect(service.ready()).toBeFalse();
    expect(await service.confirm()).toBeFalse();
    expect(service.error()).toContain('código de vendedor');
  });

  it('orden guardada con vendedor: lo muestra y no pide código aunque sea obligatorio', async () => {
    pos.set({ seller_code_enabled: true, seller_code_required: true });
    const loading = service.useOrder(10, true);
    http
      .expectOne((r) => r.url.endsWith('/store/orders/10'))
      .flush({ data: { seller: { user_id: 5, name: 'Rafael Soto' } } });
    await loading;
    expect(service.orderSellerName()).toBe('Rafael Soto');
    expect(service.asks()).toBeFalse();
    expect(service.ready()).toBeTrue();
  });

  it('QUI-1341: el vendedor inactivo de la venta reemplazada no se muestra y se pide el código', async () => {
    pos.set({ seller_code_enabled: true, seller_code_required: true });
    const loading = service.useOrder(10, true);
    http
      .expectOne((r) => r.url.endsWith('/store/orders/10'))
      .flush({ data: { seller: { user_id: 5, name: 'Rafael Soto' }, seller_inactive: true } });
    await loading;
    expect(service.orderSellerName()).toBeNull();
    expect(service.asks()).toBeTrue();
    expect(service.ready()).toBeFalse();
  });

  it('cuenta de mesa abierta por el comensal (sin vendedor): pide el código', async () => {
    const loading = service.useOrder(11, true);
    http
      .expectOne((r) => r.url.endsWith('/store/orders/11'))
      .flush({ data: { seller: null } });
    await loading;
    expect(service.asks()).toBeTrue();
  });

  it('reserva en línea guardada sin vendedor: ofrece el código sin exigirlo, y la venta siguiente sí lo exige', async () => {
    pos.set({ seller_code_enabled: true, seller_code_required: true });
    const loading = service.useOrder(12);
    http
      .expectOne((r) => r.url.endsWith('/store/orders/12'))
      .flush({ data: { seller: null } });
    await loading;
    expect(service.asks()).toBeTrue();
    expect(service.required()).toBeFalse();
    expect(service.ready()).toBeTrue();

    await service.useOrder(null);
    expect(service.required()).toBeTrue();
    expect(service.ready()).toBeFalse();
  });

  it('al terminar la venta el campo queda limpio', () => {
    service.setCode('A1');
    service.clear();
    expect(service.code()).toBe('');
    jasmine.clock().tick(1000);
  });

  describe('campo', () => {
    const render = () => {
      const fixture = TestBed.createComponent(PosSellerCodeFieldComponent);
      fixture.detectChanges();
      const host = fixture.nativeElement as HTMLElement;
      return { fixture, host, input: () => host.querySelector('input') };
    };

    it('con la función apagada no dibuja nada', () => {
      pos.set({ seller_code_enabled: false });
      expect(render().host.textContent?.trim()).toBe('');
    });

    it('con teclado: el primer Enter confirma el código y el siguiente sigue al cobro', async () => {
      const { fixture, host, input } = render();
      const reached = jasmine.createSpy('document keydown');
      document.body.appendChild(host);
      document.addEventListener('keydown', reached);
      const enter = () =>
        input()!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        );

      input()!.value = 'a1';
      input()!.dispatchEvent(new Event('input'));
      enter();
      expect(reached).not.toHaveBeenCalled();
      lookup('A1').flush(ana);
      await settle();
      fixture.detectChanges();
      expect(host.textContent).toContain('Vendedor: Ana Ruiz');

      enter();
      expect(reached).toHaveBeenCalledTimes(1);
      document.removeEventListener('keydown', reached);
    });
  });
});
