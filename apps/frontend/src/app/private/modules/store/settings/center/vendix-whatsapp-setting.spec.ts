import { HttpErrorResponse } from '@angular/common/http';
import { WritableSignal, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { StoreWhatsappView, VendixWhatsappService } from '../../my-notifications/vendix-whatsapp.service';
import { SettingsSearchResultsComponent } from './components/settings-search-results.component';
import { VendixWhatsappSetting } from './editors/vendix-whatsapp.setting';
import { ConnectedPhonesComponent } from '../../my-notifications/connected-phones.component';
import { SETTINGS_ENTRIES, SettingEntry } from './settings-catalog';
import { SettingsCenterService } from './settings-center.service';

const store = (over: Partial<StoreWhatsappView> = {}): StoreWhatsappView => ({
  available: true, enabled: true, blocked: false,
  assistant_available: false, assistant_enabled: false, approvals_available: false, approvals_enabled: false,
  usage: { period_start: '2026-12-01', messages: 340, monthly_limit: 1000, limit_reached: false }, ...over,
});
const LAURA = { user_id: 7, name: 'Laura Gil', phone_ending: '4567', connected_at: '', opted_out: false };

describe('Avisos por WhatsApp en Configuración (QUI-1380)', () => {
  let api: jasmine.SpyObj<VendixWhatsappService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let permissions: string[];
  let entries: WritableSignal<readonly SettingEntry[]>;

  beforeEach(() => {
    entries = signal(SETTINGS_ENTRIES);
    permissions = ['store:settings:update', 'store:users:update'];
    api = jasmine.createSpyObj<VendixWhatsappService>('VendixWhatsappService', ['store', 'setStore', 'setChat', 'people', 'unlinkPerson']);
    api.people.and.returnValue(of([LAURA]));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: VendixWhatsappService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: SettingsCenterService, useValue: { entries } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasAnyPermission: (asked: string[]) => asked.some((p) => permissions.includes(p)) },
        },
      ],
    });
  });

  function render(view: StoreWhatsappView): ComponentFixture<VendixWhatsappSetting> {
    api.store.and.returnValue(of(view));
    const fixture = TestBed.createComponent(VendixWhatsappSetting);
    fixture.detectChanges();
    return fixture;
  }
  const el = (fixture: ComponentFixture<unknown>): HTMLElement => fixture.nativeElement;
  const toggle = (fixture: ComponentFixture<unknown>) =>
    el(fixture).querySelector<HTMLButtonElement>('button[aria-label="Avisos por WhatsApp"]')!;

  it('no aparece mientras Vendix no lo ofrece, ni en el buscador', () => {
    const fixture = render(store({ available: false, enabled: false }));
    expect(el(fixture).textContent!.trim()).toBe('');

    const search = (query = 'avisos por whatsapp'): string[] => {
      const results = TestBed.createComponent(SettingsSearchResultsComponent);
      results.componentRef.setInput('query', query);
      results.detectChanges();
      return results.componentInstance.results().map(({ id }) => id);
    };
    expect(search()).not.toContain('avisos-whatsapp');
    api.store.and.returnValue(throwError(() => new HttpErrorResponse({ status: 403 })));
    expect(search()).not.toContain('avisos-whatsapp');
    api.store.and.returnValue(of(store({ enabled: false })));
    expect(search()[0]).toBe('avisos-whatsapp');
    // «Vex por WhatsApp» sale aunque nadie se haya conectado, también por lo que tiene adentro.
    for (const query of ['vex por whatsapp', 'aprobar cambios por el chat']) expect(search(query)[0]).toBe('vex-whatsapp');
    api.store.and.returnValue(of(store({ available: false, enabled: true })));
    expect(search('vex por whatsapp')).not.toContain('vex-whatsapp');
  });

  it('nace apagado; al encenderlo muestra consumo, tope y quién está conectado', () => {
    const fixture = render(store({ enabled: false }));
    expect(toggle(fixture).getAttribute('aria-pressed')).toBe('false');
    expect(api.people).not.toHaveBeenCalled();
    api.setStore.and.returnValue(of(store()));
    toggle(fixture).click();
    fixture.detectChanges();
    expect(api.setStore).toHaveBeenCalledOnceWith(true);
    expect(el(fixture).textContent).toContain('340 de 1.000 mensajes este mes'.replace('1.000', (1000).toLocaleString('es-CO')));
    expect(el(fixture).textContent).toContain('Laura Gil');
  });

  it('al llegar al tope dice qué sigue funcionando', () => {
    const fixture = render(store({ usage: { period_start: '', messages: 0, monthly_limit: 0, limit_reached: true } }));
    expect(el(fixture).textContent).toContain('Siguen el correo y la campana');
  });

  it('si no se guarda, vuelve a como estaba', () => {
    const fixture = render(store());
    const answer = new Subject<StoreWhatsappView>();
    api.setStore.and.returnValue(answer);
    toggle(fixture).click();
    fixture.detectChanges();
    expect(toggle(fixture).getAttribute('aria-pressed')).toBe('false');
    answer.error(new HttpErrorResponse({ status: 500 }));
    fixture.detectChanges();
    expect(toggle(fixture).getAttribute('aria-pressed')).toBe('true');
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('solo tiene lo de avisos, con un enlace a «Vex por WhatsApp» para quien puede abrirlo', () => {
    const link = (fixture: ComponentFixture<unknown>) =>
      el(fixture).querySelector<HTMLAnchorElement>('a[aria-label="Abrir Vex por WhatsApp"]');
    const fixture = render(store({ enabled: false, assistant_available: true, assistant_enabled: true, approvals_available: true }));
    expect(link(fixture)!.getAttribute('href')).toBe('/admin/configuracion/ia/agentes?ajuste=vex-whatsapp');
    expect(el(fixture).querySelectorAll('app-toggle')).toHaveSize(1);
    entries.set([]);
    fixture.detectChanges();
    expect(link(fixture)).toBeNull();
  });

  it('sin permisos no cambia el interruptor ni ve los celulares', () => {
    permissions = [];
    const fixture = render(store());
    expect(toggle(fixture).disabled).toBeTrue();
    expect(api.people).not.toHaveBeenCalled();
    expect(el(fixture).textContent).not.toContain('Celulares conectados');
  });

  it('desconectar el celular de alguien pide confirmación', async () => {
    const fixture = render(store());
    api.unlinkPerson.and.returnValue(of([]));
    const phones: ConnectedPhonesComponent = fixture.debugElement.query(By.directive(ConnectedPhonesComponent)).componentInstance;
    dialog.confirm.and.resolveTo(false);
    await phones.unlink(LAURA);
    expect(api.unlinkPerson).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await phones.unlink(LAURA);
    fixture.detectChanges();
    expect(api.unlinkPerson).toHaveBeenCalledOnceWith(7);
    expect(el(fixture).textContent).not.toContain('Laura Gil');
  });
});
