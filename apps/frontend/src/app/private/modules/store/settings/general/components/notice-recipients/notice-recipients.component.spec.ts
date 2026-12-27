import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { StoreUserLookupService } from '../../../../../../../shared/services/store-user-lookup.service';
import {
  NoticeRecipient,
  NoticeRecipientsService,
  NoticeRecipientsView,
} from '../../services/notice-recipients.service';
import { NoticeRecipientsComponent } from './notice-recipients.component';

const recipient = (over: Partial<NoticeRecipient> = {}): NoticeRecipient => ({
  id: 1, channel: 'email', user_id: null, name: null, address: 'contador@fuera.co', status: 'active',
  confirmation_sent_at: null, confirmation_error: null, filters: {}, last_delivery: null, blocked: null, ...over,
});

describe('NoticeRecipientsComponent (QUI-1379)', () => {
  let api: jasmine.SpyObj<NoticeRecipientsService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let lookup: jasmine.SpyObj<StoreUserLookupService>;
  let fixture: ComponentFixture<NoticeRecipientsComponent>;

  const el = (): HTMLElement => fixture.nativeElement;
  const button = (text: string): HTMLButtonElement | undefined =>
    Array.from(el().querySelectorAll('button')).find((item) => item.textContent?.trim() === text);

  async function render(view: Partial<NoticeRecipientsView> = {}, readOnly = false): Promise<void> {
    api.list.and.returnValue(
      of({
        flow_key: 'cash_close_report',
        recipients: [],
        max_recipients: 20,
        filter_options: { cash_registers: [{ id: 3, name: 'Caja 1', is_active: true }] },
        whatsapp: { state: 'ready', templates: [] },
        ...view,
      }),
    );
    fixture = TestBed.createComponent(NoticeRecipientsComponent);
    fixture.componentRef.setInput('flowKey', 'cash_close_report');
    fixture.componentRef.setInput('readOnly', readOnly);
    await fixture.whenStable();
  }

  beforeEach(() => {
    api = jasmine.createSpyObj<NoticeRecipientsService>('NoticeRecipientsService', [
      'list', 'create', 'update', 'remove', 'resendConfirmation', 'test', 'prepareWhatsapp',
    ]);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    lookup = jasmine.createSpyObj<StoreUserLookupService>('StoreUserLookupService', ['search']);
    lookup.search.and.returnValue(of([]));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: NoticeRecipientsService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasAnyPermission: () => true } },
        { provide: StoreUserLookupService, useValue: lookup },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
      ],
    });
  });

  it('un correo nuevo entra a la lista como «Por confirmar»', async () => {
    await render();
    api.create.and.returnValue(of(recipient({ status: 'pending' })));
    fixture.componentInstance.pick('email');
    fixture.componentInstance.newAddress.set(' contador@fuera.co ');
    await fixture.whenStable();
    expect(el().textContent).toContain('Le pediremos que confirme');
    button('Agregar')!.click();
    await fixture.whenStable();
    expect(api.create).toHaveBeenCalledOnceWith('cash_close_report', { channel: 'email', address: 'contador@fuera.co' });
    expect(el().textContent).toContain('Por confirmar');
    expect(button('Enviar prueba')).toBeUndefined();
  });

  it('a una persona le puede llegar por el WhatsApp de Vendix solo si la tienda lo encendió (QUI-1380)', async () => {
    await render({ vendix_whatsapp: { available: false } });
    expect(el().textContent).not.toContain('Le llega por');
    fixture.destroy();

    await render({ vendix_whatsapp: { available: true } });
    expect(el().textContent).toContain('Le llega por');
    api.create.and.returnValue(
      of(recipient({ channel: 'whatsapp', user_id: 7, name: 'Laura Gil', address: '*** *** 4567' })),
    );
    fixture.componentInstance.newUser.set(7);
    fixture.componentInstance.personChannel.set('whatsapp');
    fixture.componentInstance.add();
    await fixture.whenStable();
    expect(api.create).toHaveBeenCalledOnceWith('cash_close_report', { user_id: 7, channel: 'whatsapp' });
    expect(el().textContent).toContain('WhatsApp de Vendix · *** *** 4567');
    expect(fixture.componentInstance.personChannel()).toBe('email');

    api.create.calls.reset();
    fixture.componentInstance.newUser.set(8);
    fixture.componentInstance.add();
    expect(api.create).toHaveBeenCalledOnceWith('cash_close_report', { user_id: 8 });
  });

  it('sin WhatsApp conectado lo dice y ofrece un correo', async () => {
    await render({ whatsapp: { state: 'not_connected', templates: [] } });
    fixture.componentInstance.pick('whatsapp');
    await fixture.whenStable();
    expect(el().textContent).toContain('La tienda no tiene WhatsApp conectado.');
    expect(button('Agregar')).toBeUndefined();
    button('Usar un correo')!.click();
    await fixture.whenStable();
    expect(fixture.componentInstance.newKind()).toBe('email');
    expect(button('Agregar')).toBeDefined();
  });

  it('si faltan los mensajes aprobados, los manda a aprobación', async () => {
    await render({ whatsapp: { state: 'missing_templates', templates: [] } });
    api.prepareWhatsapp.and.returnValue(of({ state: 'in_review', templates: [] }));
    fixture.componentInstance.pick('whatsapp');
    await fixture.whenStable();
    button('Mandar a aprobación')!.click();
    await fixture.whenStable();
    expect(el().textContent).toContain('WhatsApp está revisando');
    expect(button('Mandar a aprobación')).toBeUndefined();
  });

  it('muestra si el último envío falló y por qué', async () => {
    await render({
      recipients: [recipient({ last_delivery: { state: 'failed', error: 'El correo no se pudo enviar.', at: '2026-12-24' } })],
    });
    expect(el().textContent).toContain('Falló');
    expect(el().textContent).toContain('El correo no se pudo enviar.');
  });

  it('si a alguien no le va a llegar, lo dice antes que su último envío', async () => {
    const blocked = 'A ciegas, los cierres solo les llegan a los administradores.';
    await render({
      recipients: [recipient({ blocked, last_delivery: { state: 'sent', error: null, at: '2026-12-24' } })],
    });
    expect(el().textContent).toContain('No le llega');
    expect(el().textContent).toContain(blocked);
    expect(el().textContent).not.toContain('Enviado');
  });

  it('en «Persona de la tienda» solo busca personal, no clientes', async () => {
    await render();
    const search = el().querySelector<HTMLInputElement>('app-store-user-select input')!;
    search.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(lookup.search).toHaveBeenCalled();
    expect(lookup.search.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ mode: 'staff' }));
  });

  it('guarda qué cajas y qué cierres recibe cada uno', async () => {
    const only = { cash_register_ids: [3], only_difference: true };
    await render({ recipients: [recipient()] });
    api.update.and.returnValue(of(recipient({ filters: only })));
    expect(button('Guardar')).toBeUndefined();
    const component = fixture.componentInstance as unknown as {
      setRegisters(r: NoticeRecipient, ids: number[]): void;
      setOnlyDifference(r: NoticeRecipient, on: boolean): void;
    };
    component.setRegisters(recipient(), [3]);
    component.setOnlyDifference(recipient(), true);
    await fixture.whenStable();
    button('Guardar')!.click();
    await fixture.whenStable();
    expect(api.update).toHaveBeenCalledOnceWith(1, only);
    expect(button('Guardar')).toBeUndefined();
  });

  it('la prueba dice si salió o por qué no', async () => {
    await render({ recipients: [recipient()] });
    api.test.and.returnValue(of({ sent: false, error: 'WhatsApp se desconectó.' }));
    fixture.componentInstance.test(recipient());
    expect(toast.error).toHaveBeenCalledOnceWith('WhatsApp se desconectó.');
    api.test.and.returnValue(of({ sent: true, error: null }));
    fixture.componentInstance.test(recipient());
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('quitar pide confirmación', async () => {
    await render({ recipients: [recipient()] });
    dialog.confirm.and.resolveTo(false);
    await fixture.componentInstance.remove(recipient());
    expect(api.remove).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    api.remove.and.returnValue(of(null));
    await fixture.componentInstance.remove(recipient());
    await fixture.whenStable();
    expect(el().textContent).toContain('Aún no hay destinatarios');
  });

  it('sin permiso de cambiar solo se lee', async () => {
    await render({ recipients: [recipient()] }, true);
    for (const text of ['Agregar', 'Quitar', 'Enviar prueba']) expect(button(text)).withContext(text).toBeUndefined();
  });

  it('un error al cargar deja reintentar', async () => {
    api.list.and.returnValue(throwError(() => ({ error: { message: 'La conexión falló, intenta de nuevo.' } })));
    fixture = TestBed.createComponent(NoticeRecipientsComponent);
    fixture.componentRef.setInput('flowKey', 'cash_close_report');
    await fixture.whenStable();
    expect(button('Reintentar')).toBeDefined();
  });
});
