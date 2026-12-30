import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { Subject, of, throwError } from 'rxjs';

import { ToastService } from '../../../../shared/components/toast/toast.service';
import { LoyaltyCardWindowComponent } from './loyalty-card-window.component';
import type { LoyaltyCounterCard } from './loyalty-counter.model';
import { LoyaltyCounterService } from './loyalty-counter.service';

const CODE = 'VXF0123456789ABCDEF';
const CARD: LoyaltyCounterCard = {
  card_id: 'c1', code: CODE, link_status: 'confirmed', customer: { id: 5, name: 'Ana Prueba' },
  holder_name: null, candidates: [],
};
const ANA = { id: 5, name: 'Ana Prueba' };

describe('LoyaltyCardWindowComponent (QUI-1492)', () => {
  let service: Record<string, jasmine.Spy>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<LoyaltyCardWindowComponent>;
  let picked: jasmine.Spy;

  beforeEach(() => {
    service = {
      scan: jasmine.createSpy('scan').and.returnValue(of(CARD)),
      confirm: jasmine.createSpy('confirm').and.callFake((_card: string, id = 5) => of({ customer_id: id })),
      enroll: jasmine.createSpy('enroll'),
      remember: jasmine.createSpy('remember'),
      load: jasmine.createSpy('load'),
      canRedeem: jasmine.createSpy('canRedeem').and.returnValue(true),
      canEnroll: jasmine.createSpy('canEnroll').and.returnValue(true),
    };
    toast = jasmine.createSpyObj('ToastService', ['error', 'info', 'success']);
    TestBed.configureTestingModule({
      providers: [
        {
          provide: LoyaltyCounterService,
          useValue: { ...service, offer: signal({ terms_version: 'v1', terms: ['Condición'], program_terms: null }) },
        },
        { provide: ToastService, useValue: toast },
      ],
    });
    fixture = TestBed.createComponent(LoyaltyCardWindowComponent);
    picked = jasmine.createSpy('picked');
    fixture.componentInstance.picked.subscribe(picked);
    fixture.detectChanges();
  });

  const view = () => fixture.componentInstance as any;

  it('escanear una tarjeta confirmada elige al cliente sin abrir nada', async () => {
    await fixture.componentInstance.read(CODE.toLowerCase());
    expect(service['scan']).toHaveBeenCalledOnceWith(CODE);
    expect(service['remember']).toHaveBeenCalledOnceWith(5, CODE);
    expect(picked).toHaveBeenCalledOnceWith(5);
    expect(view().isOpen()).toBeFalse();
  });

  it('la misma lectura dos veces seguidas pregunta una sola vez', async () => {
    const answer = new Subject<LoyaltyCounterCard>();
    service['scan'].and.returnValue(answer);
    const first = fixture.componentInstance.read(CODE);
    void fixture.componentInstance.read(CODE);
    answer.next(CARD);
    answer.complete();
    await first;
    expect(service['scan']).toHaveBeenCalledTimes(1);
    expect(picked).toHaveBeenCalledTimes(1);
  });

  it('sin confirmar pregunta antes de elegir', async () => {
    service['scan'].and.returnValue(of({ ...CARD, link_status: 'unconfirmed', candidates: [ANA, { id: 6, name: 'Beto Prueba' }] }));
    await fixture.componentInstance.read(CODE);
    expect(picked).not.toHaveBeenCalled();
    expect([view().isOpen(), view().step(), view().chosen()]).toEqual([true, 'confirm', null]);
    view().chosen.set(6);
    await view().confirm();
    expect(service['confirm']).toHaveBeenCalledOnceWith('c1', 6);
    expect(picked).toHaveBeenCalledOnceWith(6);
    expect(view().isOpen()).toBeFalse();
  });

  it('una tarjeta que no existe avisa y no cambia la venta', async () => {
    service['scan'].and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 404, error: { error_code: 'LOYALTY_CARD_NOT_FOUND' } })),
    );
    await fixture.componentInstance.read(CODE);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(picked).not.toHaveBeenCalled();
  });

  it('da la tarjeta al cliente de la venta y muestra su enlace; promociones empieza sin marcar', async () => {
    fixture.componentRef.setInput('customer', { ...ANA, phone: '3000000000' });
    service['enroll'].and.returnValue(of({ ...CARD, link: { url: 'https://example.com/x', qr: 'data:image/png;base64,AA==' } }));
    fixture.componentInstance.open();
    view().startEnroll();
    await view().enroll();
    expect(service['enroll']).toHaveBeenCalledOnceWith({
      first_name: 'Ana', last_name: 'Prueba', phone: '3000000000', marketing_opt_in: false, terms_version: 'v1', customer_id: 5,
    });
    expect(picked).toHaveBeenCalledOnceWith(5);
    expect([view().isOpen(), view().step()]).toEqual([true, 'link']);
  });

  it('un teléfono guardado que no es celular no bloquea el campo', () => {
    fixture.componentInstance.open();
    for (const [phone, locked] of [['6012345678', false], ['300123', false], ['', false], ['3000000000', true]] as const) {
      fixture.componentRef.setInput('customer', { ...ANA, phone });
      view().startEnroll();
      expect(view().phoneLocked()).withContext(phone).toBe(locked);
      expect(view().phoneHelp().includes('no es un celular')).withContext(phone).toBe(!!phone && !locked);
    }
  });

  it('si las condiciones cambiaron, trae las nuevas y no da la tarjeta', async () => {
    fixture.componentRef.setInput('customer', { ...ANA, phone: '3000000000' });
    service['enroll'].and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: 'LOYALTY_TERMS_CHANGED' } })),
    );
    fixture.componentInstance.open();
    view().startEnroll();
    await view().enroll();
    expect(service['load']).toHaveBeenCalledOnceWith(true);
    expect(view().error()).not.toBe('');
    expect(picked).not.toHaveBeenCalled();
  });
});
