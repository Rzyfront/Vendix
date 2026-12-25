import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { Subject, of } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ConnectedPhonesComponent } from '../../my-notifications/connected-phones.component';
import { MyWhatsappComponent } from '../../my-notifications/my-whatsapp.component';
import { MyWhatsappView, StoreWhatsappView, VendixWhatsappService } from '../../my-notifications/vendix-whatsapp.service';
import { VexWhatsappComponent } from './vex-whatsapp.component';

const store = (over: Partial<StoreWhatsappView> = {}): StoreWhatsappView => ({
  available: true, enabled: false, blocked: false,
  assistant_available: true, assistant_enabled: false, approvals_available: true, approvals_enabled: false,
  usage: { period_start: '', messages: 0, monthly_limit: 1000, limit_reached: false }, ...over,
});
const ON = store({ assistant_enabled: true });
const LINK = {
  phone_ending: '4567', connected_at: '2026-12-25', opted_out: false,
  quiet_hours: { enabled: false, start: '21:00', end: '07:00' },
};
const mine = (over: Partial<MyWhatsappView> = {}): MyWhatsappView => ({
  store: { available: true, enabled: false, chat: true }, link: null, pending: null, waiting: null,
  consent: { version: 'v1', text: 'Autorizo a Vendix' }, notices: [], ...over,
});
const LAURA = { user_id: 7, name: 'Laura Gil', phone_ending: '4567', connected_at: '', opted_out: false };

describe('Vex por WhatsApp en la configuración de Vex (QUI-1380)', () => {
  let api: jasmine.SpyObj<VendixWhatsappService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let permissions: string[];
  let fixture: ComponentFixture<VexWhatsappComponent>;

  const el = (): HTMLElement => fixture.nativeElement;
  const text = (): string => el().textContent ?? '';
  const toggle = (name: string) => el().querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  const button = (name: string): HTMLButtonElement | undefined =>
    Array.from(el().querySelectorAll('button')).find((item) => item.textContent?.trim() === name);

  function render(view: StoreWhatsappView, vexOn = true): void {
    api.store.and.returnValue(of(view));
    fixture = TestBed.createComponent(VexWhatsappComponent);
    fixture.componentRef.setInput('vexOn', vexOn);
    fixture.detectChanges();
  }

  beforeEach(() => {
    permissions = ['store:settings:update', 'store:users:update'];
    api = jasmine.createSpyObj<VendixWhatsappService>('VendixWhatsappService', [
      'store', 'setStore', 'setChat', 'people', 'unlinkPerson', 'mine', 'start', 'confirm', 'cancel', 'unlink',
    ]);
    api.people.and.returnValue(of([]));
    api.mine.and.returnValue(of(mine()));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: VendixWhatsappService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasAnyPermission: (asked: string[]) => asked.some((p) => permissions.includes(p)) },
        },
      ],
    });
  });

  it('con el canal general apagado la tienda no ve nada; encendido, la ve apagada', () => {
    render(store({ available: false, assistant_available: false, approvals_available: false }));
    expect(text().trim()).toBe('');
    render(store());
    expect(toggle('Vex por WhatsApp')!.getAttribute('aria-pressed')).toBe('false');
    expect(api.mine).not.toHaveBeenCalled();
    expect(toggle('Aprobar cambios por el chat')).toBeNull();
  });

  it('encenderlo basta: no toca los avisos y, ya guardado, deja conectar el celular ahí mismo', () => {
    render(store());
    const answer = new Subject<StoreWhatsappView>();
    api.setChat.and.returnValue(answer);
    toggle('Vex por WhatsApp')!.click();
    fixture.detectChanges();
    expect(api.setChat).toHaveBeenCalledOnceWith('assistant', true);
    expect(toggle('Vex por WhatsApp')!.getAttribute('aria-pressed')).toBe('true');
    // Antes de guardarse, el servidor aún no dejaría conectar.
    expect(api.mine).not.toHaveBeenCalled();
    answer.next(ON);
    answer.complete();
    fixture.detectChanges();
    expect(api.setStore).not.toHaveBeenCalled();
    expect(button('Conectar WhatsApp')).toBeDefined();
    expect(text()).toContain('Nadie todavía');
    expect(text()).not.toContain('Recibir mensajes');
  });

  it('si no se guarda, vuelve a como estaba', () => {
    render(ON);
    const answer = new Subject<StoreWhatsappView>();
    api.setChat.and.returnValue(answer);
    toggle('Aprobar cambios por el chat')!.click();
    fixture.detectChanges();
    answer.error(new HttpErrorResponse({ status: 500 }));
    fixture.detectChanges();
    expect(api.setChat).toHaveBeenCalledOnceWith('approvals', true);
    expect(toggle('Aprobar cambios por el chat')!.getAttribute('aria-pressed')).toBe('false');
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('en pausa no se enciende, pero sí se puede apagar', () => {
    render(store({ assistant_available: false }));
    expect(toggle('Vex por WhatsApp')!.disabled).toBeTrue();
    expect(text()).toContain('en pausa');
    render(store({ available: false, assistant_available: false, assistant_enabled: true }));
    expect(toggle('Vex por WhatsApp')!.disabled).toBeFalse();
  });

  it('avisa si «Usar Vex» está apagado', () => {
    render(ON, false);
    expect(text()).toContain('Enciende «Usar Vex»');
  });

  it('al conectar o desconectar, la lista y mi celular quedan al día', async () => {
    api.mine.and.returnValue(of(mine({ pending: { id: 9, phone_ending: '4567', expires_at: '' } })));
    render(ON);
    api.confirm.and.returnValue(of(mine({ link: LINK })));
    api.people.and.returnValue(of([LAURA]));
    button('Sí, es mío')!.click();
    fixture.detectChanges();
    expect(text()).toContain('Conectado al celular terminado en 4567');
    expect(text()).toContain('Laura Gil');

    api.unlinkPerson.and.returnValue(of([]));
    api.mine.and.returnValue(of(mine()));
    const phones: ConnectedPhonesComponent = fixture.debugElement.query(By.directive(ConnectedPhonesComponent)).componentInstance;
    await phones.unlink(LAURA);
    fixture.detectChanges();
    expect(button('Conectar WhatsApp')).toBeDefined();
    expect(fixture.debugElement.query(By.directive(MyWhatsappComponent)).componentInstance.view()!.link).toBeNull();
  });

  it('sin permisos no cambia los interruptores ni ve los celulares de otros, pero conecta el suyo', () => {
    permissions = [];
    render(ON);
    expect(toggle('Vex por WhatsApp')!.disabled).toBeTrue();
    expect(api.people).not.toHaveBeenCalled();
    expect(text()).not.toContain('Celulares conectados');
    expect(button('Conectar WhatsApp')).toBeDefined();
  });
});
