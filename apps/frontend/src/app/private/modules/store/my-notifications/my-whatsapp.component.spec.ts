import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { LINK_CODE_MS, LINK_POLL_MS, MyWhatsappComponent } from './my-whatsapp.component';
import { MyWhatsappNotice, MyWhatsappView, VendixWhatsappService } from './vendix-whatsapp.service';

const ORDERS: MyWhatsappNotice = {
  key: 'new_order', label: 'Pedidos nuevos', description: 'De la tienda en línea.', enabled: true, always: false,
  chosen_by_store: false,
};
const CLOSE: MyWhatsappNotice = { ...ORDERS, key: 'cash_close', label: 'Cierres de caja', chosen_by_store: true };
const LINK = {
  phone_ending: '4567', connected_at: '2026-12-24', opted_out: false,
  quiet_hours: { enabled: false, start: '21:00', end: '07:00' },
};
const view = (over: Partial<MyWhatsappView> = {}): MyWhatsappView => ({
  store: { available: true, enabled: true, chat: false }, link: null, pending: null, waiting: null,
  consent: { version: 'v1', text: 'Autorizo a Vendix' }, notices: [ORDERS], ...over,
});
const PENDING = view({ pending: { id: 9, phone_ending: '4567', expires_at: '2026-12-24' } });

describe('MyWhatsappComponent (QUI-1380)', () => {
  let api: jasmine.SpyObj<VendixWhatsappService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let fixture: ComponentFixture<MyWhatsappComponent>;

  const el = (): HTMLElement => fixture.nativeElement;
  const text = (): string => el().textContent ?? '';
  const button = (name: string): HTMLButtonElement | undefined =>
    Array.from(el().querySelectorAll('button')).find((item) => item.textContent?.trim() === name);
  const toggle = (name: string) => el().querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

  function render(mine: MyWhatsappView): void {
    api.mine.and.returnValue(of(mine));
    fixture = TestBed.createComponent(MyWhatsappComponent);
    fixture.detectChanges();
  }
  function click(target: HTMLElement | null | undefined): void {
    target!.click();
    fixture.detectChanges();
  }

  beforeEach(() => {
    api = jasmine.createSpyObj<VendixWhatsappService>('VendixWhatsappService', [
      'mine', 'start', 'confirm', 'cancel', 'unlink', 'setReceiving', 'setNotice',
    ]);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: VendixWhatsappService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
      ],
    });
  });

  it('con el canal apagado no muestra nada', () => {
    render(view({ store: { available: false, enabled: false, chat: false } }));
    expect(text().trim()).toBe('');
    fixture.destroy();
    render(view({ store: { available: true, enabled: false, chat: false } }));
    expect(text().trim()).toBe('');
  });

  it('quien ya está conectado puede desconectarse aunque la tienda lo apague', async () => {
    render(view({ store: { available: false, enabled: false, chat: false }, link: LINK }));
    expect(text()).toContain('terminado en 4567');
    expect(button('Cambiar celular')).toBeUndefined();
    dialog.confirm.and.resolveTo(true);
    api.unlink.and.returnValue(of(view({ store: { available: false, enabled: false, chat: false } })));
    click(button('Desconectar'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.unlink).toHaveBeenCalledTimes(1);
    expect(text().trim()).toBe('');
  });

  it('exige aceptar el permiso, que nunca viene marcado, y la contraseña', () => {
    render(view());
    click(button('Conectar WhatsApp'));
    const consent = el().querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(consent.checked).toBeFalse();
    expect(text()).toContain('Autorizo a Vendix');
    fixture.componentInstance.password.set('clave');
    fixture.detectChanges();
    expect(button('Continuar')!.disabled).toBeTrue();
    fixture.componentInstance.start();
    expect(api.start).not.toHaveBeenCalled();

    api.start.and.returnValue(throwError(() => new HttpErrorResponse({ status: 422 })));
    click(consent);
    click(button('Continuar'));
    expect(api.start).toHaveBeenCalledOnceWith('clave', 'v1');
    expect(fixture.componentInstance.formError()).not.toBe('');
  });

  describe('mientras espera el mensaje', () => {
    beforeEach(() => {
      jasmine.clock().install();
      render(view());
      api.start.and.returnValue(
        of({ code: 'ABCD-2345', expires_at: '', whatsapp_number: '+573001112233', whatsapp_url: 'https://wa.me/573001112233?text=x' }),
      );
      const component = fixture.componentInstance;
      component.ask();
      component.accepted.set(true);
      component.password.set('clave');
      component.start();
      fixture.detectChanges();
    });
    afterEach(() => {
      fixture.destroy();
      jasmine.clock().uninstall();
    });

    it('muestra el código y el enlace, y nadie queda conectado sin «Sí, es mío»', () => {
      expect(el().querySelector('[data-testid=link-code]')!.textContent).toContain('ABCD-2345');
      expect(el().querySelector('a')!.getAttribute('href')).toContain('https://wa.me/573001112233');
      expect(fixture.componentInstance.password()).toBe('');

      api.mine.and.returnValue(of(PENDING));
      jasmine.clock().tick(LINK_POLL_MS);
      fixture.detectChanges();
      expect(text()).toContain('Celular terminado en 4567');
      expect(api.confirm).not.toHaveBeenCalled();

      api.confirm.and.returnValue(of(view({ link: LINK })));
      click(button('Sí, es mío'));
      expect(api.confirm).toHaveBeenCalledOnceWith(9);
      expect(text()).toContain('Conectado al celular terminado en 4567');
    });

    it('una consulta fallida no corta la espera; al vencer, el código se va', () => {
      api.mine.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
      jasmine.clock().tick(LINK_POLL_MS * 2);
      expect(fixture.componentInstance.code()).not.toBeNull();
      jasmine.clock().tick(LINK_CODE_MS);
      expect(fixture.componentInstance.code()).toBeNull();
      expect(toast.warning).toHaveBeenCalledTimes(1);
      const asked = api.mine.calls.count();
      jasmine.clock().tick(LINK_POLL_MS * 5);
      expect(api.mine.calls.count()).toBe(asked);
    });
  });

  describe('cerrar la pantalla mientras espera (M1)', () => {
    beforeEach(() => jasmine.clock().install());
    afterEach(() => jasmine.clock().uninstall());

    it('no dice que el código venció ni sigue preguntando', () => {
      render(view());
      api.start.and.returnValue(of({ code: 'ABCD-2345', expires_at: '', whatsapp_number: null, whatsapp_url: 'https://wa.me/57?text=x' }));
      const component = fixture.componentInstance;
      component.accepted.set(true);
      component.password.set('clave');
      component.start();
      jasmine.clock().tick(LINK_POLL_MS);
      const asked = api.mine.calls.count();
      fixture.destroy();
      jasmine.clock().tick(LINK_CODE_MS);
      expect(toast.warning).not.toHaveBeenCalled();
      expect(api.mine.calls.count()).toBe(asked);
    });

    it('al abrirla otra vez sigue esperando ese código, sin pedir otro', () => {
      render(view({ waiting: { expires_in: 60 } }));
      expect(text()).toContain('código que ya generaste');
      expect(button('Conectar WhatsApp')).toBeUndefined();
      api.mine.and.returnValue(of(PENDING));
      jasmine.clock().tick(LINK_POLL_MS);
      fixture.detectChanges();
      expect(button('Sí, es mío')).toBeDefined();
      jasmine.clock().tick(60_000);
      expect(toast.warning).not.toHaveBeenCalled();
      fixture.destroy();
    });

    it('si ya se conectó en otra pantalla, lo muestra; si vence, lo dice', () => {
      render(view({ waiting: { expires_in: 60 } }));
      api.mine.and.returnValue(of(view({ link: LINK })));
      jasmine.clock().tick(LINK_POLL_MS);
      fixture.detectChanges();
      expect(text()).toContain('Conectado al celular terminado en 4567');
      jasmine.clock().tick(60_000);
      expect(toast.warning).not.toHaveBeenCalled();
      fixture.destroy();

      render(view({ waiting: { expires_in: 60 } }));
      api.mine.and.returnValue(of(view({ waiting: { expires_in: 1 } })));
      jasmine.clock().tick(60_000);
      fixture.detectChanges();
      expect(toast.warning).toHaveBeenCalledTimes(1);
      expect(button('Conectar WhatsApp')).toBeDefined();
      fixture.destroy();
    });
  });

  it('con los avisos apagados, quien puede hablar con Vex también conecta su celular', () => {
    const store = { available: true, enabled: false, chat: true };
    render(view({ store }));
    expect(text()).toContain('hablar con Vex');
    expect(button('Conectar WhatsApp')).toBeDefined();
    fixture.destroy();
    render(view({ store, link: LINK }));
    expect(button('Cambiar celular')).toBeDefined();
    expect(el().querySelector('[data-testid=whatsapp-notice]')).toBeNull();
  });

  it('«No es mío» cancela', () => {
    render(PENDING);
    api.cancel.and.returnValue(of(view()));
    click(button('No es mío'));
    expect(api.cancel).toHaveBeenCalledTimes(1);
    expect(button('Conectar WhatsApp')).toBeDefined();
  });

  it('elige sus avisos; el cierre lo elige la tienda; si no se guarda, vuelve', () => {
    render(view({ link: LINK, notices: [ORDERS, CLOSE] }));
    expect(toggle('WhatsApp: Cierres de caja')).toBeNull();
    api.setNotice.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    click(toggle('WhatsApp: Pedidos nuevos'));
    expect(api.setNotice).toHaveBeenCalledOnceWith('new_order', { enabled: false });
    expect(fixture.componentInstance.view()!.notices[0].enabled).toBeTrue();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('con horario sin molestar ofrece «Enviar siempre», también para el cierre', () => {
    render(view({ link: LINK, notices: [ORDERS, CLOSE] }));
    expect(toggle('Enviar siempre: Cierres de caja')).toBeNull();
    fixture.componentRef.setInput('quietOn', true);
    fixture.detectChanges();
    api.setNotice.and.returnValue(of([ORDERS, { ...CLOSE, always: true }]));
    click(toggle('Enviar siempre: Cierres de caja'));
    expect(api.setNotice).toHaveBeenCalledOnceWith('cash_close', { always: true });
  });

  it('«Enviar siempre» encendido se ve y se puede apagar aunque no haya horario ni pausa', () => {
    render(view({ link: LINK, notices: [{ ...ORDERS, always: true }, CLOSE] }));
    expect(text()).toContain('también en el horario sin molestar y en pausa');
    expect(toggle('Enviar siempre: Cierres de caja')).toBeNull();
    api.setNotice.and.returnValue(of([ORDERS, CLOSE]));
    click(toggle('Enviar siempre: Pedidos nuevos'));
    expect(api.setNotice).toHaveBeenCalledOnceWith('new_order', { always: false });
  });

  it('dejar de recibir oculta los avisos y se puede volver a encender', () => {
    render(view({ link: LINK }));
    api.setReceiving.and.returnValue(of(view({ link: { ...LINK, opted_out: true } })));
    click(toggle('Recibir mensajes'));
    expect(api.setReceiving).toHaveBeenCalledOnceWith(false);
    expect(el().querySelector('[data-testid=whatsapp-notice]')).toBeNull();
    expect(toggle('Recibir mensajes')).not.toBeNull();
  });
});
