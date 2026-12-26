import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { VendixWhatsappAdminComponent, channelNumber } from './vendix-whatsapp-admin.component';
import {
  ChannelConfig,
  ChannelStore,
  ChannelTemplate,
  VendixWhatsappAdminService,
} from './vendix-whatsapp-admin.service';
import { VendixWhatsappStoresComponent } from './vendix-whatsapp-stores.component';

const config = (over: Partial<ChannelConfig> = {}): ChannelConfig => ({
  enabled: false, assistant_enabled: false, approvals_enabled: false, configured: true, app_id: null, waba_id: '11111', phone_number_id: '22222',
  display_phone_number: '+573001112233', graph_version: 'v23.0', default_monthly_limit: 1000, price_per_message: 0.002,
  app_secret_masked: '****abcd', verify_token_masked: '****', access_token_masked: '****wxyz', ...over,
});
const template = (over: Partial<ChannelTemplate> = {}): ChannelTemplate => ({
  key: 'new_order', name: 'vendix_pedido_nuevo_v1', body: 'Pedido nuevo', status: 'APPROVED', category: 'UTILITY',
  rejection_reason: null, sendable: true, ...over,
});
const STORE: ChannelStore = {
  store_id: 3, name: 'Tienda Centro', organization_name: 'Café Andino', enabled: true, assistant_enabled: false, blocked: false, monthly_limit: null, effective_limit: 1000,
  messages: 12, cost_usd: 0.024,
};

describe('WhatsApp de Vendix en súper administrador (QUI-1380)', () => {
  let api: jasmine.SpyObj<VendixWhatsappAdminService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let role: string;

  const el = (fixture: ComponentFixture<unknown>): HTMLElement => fixture.nativeElement;
  const toggle = (fixture: ComponentFixture<unknown>, name: string) =>
    el(fixture).querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

  function render(saved: ChannelConfig, templates = [template()]): ComponentFixture<VendixWhatsappAdminComponent> {
    api.config.and.returnValue(of(saved));
    api.templates.and.returnValue(of(templates));
    const fixture = TestBed.createComponent(VendixWhatsappAdminComponent);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    role = 'super_admin';
    api = jasmine.createSpyObj<VendixWhatsappAdminService>(
      'VendixWhatsappAdminService',
      ['config', 'updateConfig', 'templates', 'syncTemplates', 'submitTemplates', 'stores', 'updateStore'],
      { webhookUrl: 'https://api.test/webhook' },
    );
    api.stores.and.returnValue(of({ stores: [STORE], total: 1 }));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: VendixWhatsappAdminService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: AuthFacade, useValue: { hasPermission: () => false, hasRole: (asked: string) => asked === role } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
      ],
    });
  });

  it('sin permiso no pide ni muestra nada', () => {
    role = 'admin';
    const fixture = render(config());
    expect(api.config).not.toHaveBeenCalled();
    expect(el(fixture).textContent).toContain('No tienes permiso');
  });

  it('sin los datos de Meta no se puede encender', () => {
    const fixture = render(config({ configured: false }));
    expect(toggle(fixture, 'Enviar avisos a las tiendas').disabled).toBeTrue();
  });

  it('el interruptor guarda solo eso y conserva lo escrito', async () => {
    const fixture = render(config());
    fixture.componentInstance.type('waba_id', '99999');
    api.updateConfig.and.returnValue(of(config({ enabled: true })));
    await fixture.componentInstance.toggle(true);
    expect(api.updateConfig).toHaveBeenCalledOnceWith({ enabled: true });
    expect(fixture.componentInstance.changes()).toEqual({ waba_id: '99999' });
  });

  it('apagar pregunta antes; cancelar lo deja encendido', async () => {
    const fixture = render(config({ enabled: true }));
    dialog.confirm.and.resolveTo(false);
    await fixture.componentInstance.toggle(false);
    expect(api.updateConfig).not.toHaveBeenCalled();
    expect(fixture.componentInstance.config()!.enabled).toBeTrue();
  });

  it('preguntar necesita el canal, y aprobar necesita preguntar', () => {
    const disabled = (saved: ChannelConfig) => {
      const fixture = render(saved);
      return ['Preguntar por el chat', 'Aprobar cambios por el chat'].map((name) => toggle(fixture, name).disabled);
    };
    expect(disabled(config())).toEqual([true, true]);
    expect(disabled(config({ enabled: true }))).toEqual([false, true]);
    expect(disabled(config({ enabled: true, assistant_enabled: true }))).toEqual([false, false]);
    // Lo encendido siempre se puede apagar.
    expect(disabled(config({ approvals_enabled: true }))).toEqual([true, false]);
  });

  it('cada interruptor del chat guarda solo lo suyo, y si falla vuelve a como estaba', () => {
    const fixture = render(config({ enabled: true, assistant_enabled: true }));
    api.updateConfig.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    toggle(fixture, 'Aprobar cambios por el chat').click();
    expect(api.updateConfig).toHaveBeenCalledOnceWith({ approvals_enabled: true });
    expect(fixture.componentInstance.config()!.approvals_enabled).toBeFalse();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('envía solo lo cambiado y nunca un secreto vacío', () => {
    const fixture = render(config());
    const page = fixture.componentInstance;
    page.type('phone_number_id', '22222');
    page.type('app_secret', ' ');
    page.type('access_token', ' nuevo ');
    page.type('price_per_message', '0,003');
    page.type('default_monthly_limit', '500');
    expect(page.changes()).toEqual({ access_token: 'nuevo', price_per_message: 0.003, default_monthly_limit: 500 });
    api.updateConfig.and.returnValue(of(config()));
    page.save();
    expect(api.updateConfig).toHaveBeenCalledTimes(1);
    expect(page.changes()).toEqual({});
    expect(page.value('access_token')).toBe('');
  });

  it('un número inválido o un dato vaciado no se guardan', () => {
    const page = render(config()).componentInstance;
    page.type('default_monthly_limit', '10.5');
    page.type('waba_id', '');
    expect(Object.keys(page.errors()).sort()).toEqual(['default_monthly_limit', 'waba_id']);
    page.save();
    expect(api.updateConfig).not.toHaveBeenCalled();
    expect(channelNumber('default_monthly_limit', '')).toBeNull();
    expect(channelNumber('default_monthly_limit', '0')).toBe(0);
    expect(channelNumber('price_per_message', '2')).toBeNull();
  });

  it('avisa si Meta pasó una plantilla a publicidad y pregunta antes de enviar las que faltan', async () => {
    const fixture = render(config(), [
      template({ category: 'MARKETING', sendable: false }),
      template({ key: 'digest', status: 'NOT_SUBMITTED', sendable: false }),
    ]);
    expect(el(fixture).textContent).toContain('publicidad');
    expect(el(fixture).textContent).toContain('Sin enviar');
    dialog.confirm.and.resolveTo(false);
    await fixture.componentInstance.submitTemplates();
    expect(api.submitTemplates).not.toHaveBeenCalled();
  });

  describe('tiendas', () => {
    function stores(): ComponentFixture<VendixWhatsappStoresComponent> {
      const fixture = TestBed.createComponent(VendixWhatsappStoresComponent);
      fixture.detectChanges();
      return fixture;
    }

    it('fija un tope propio, y vacío vuelve al general', () => {
      const page = stores().componentInstance;
      api.updateStore.and.returnValue(of(null));
      page.typeLimit(STORE, '50');
      page.saveLimit(STORE);
      expect(api.updateStore).toHaveBeenCalledOnceWith(3, { monthly_limit: 50 });
      page.typeLimit({ ...STORE, monthly_limit: 50 }, '');
      page.saveLimit({ ...STORE, monthly_limit: 50 });
      expect(api.updateStore).toHaveBeenCalledWith(3, { monthly_limit: null });
      api.updateStore.calls.reset();
      page.typeLimit(STORE, '-1');
      page.saveLimit(STORE);
      expect(api.updateStore).not.toHaveBeenCalled();
    });

    it('apagar una tienda que no se guarda vuelve a encendida', () => {
      const fixture = stores();
      api.updateStore.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
      toggle(fixture, 'Permitir en Tienda Centro, Café Andino').click();
      expect(api.updateStore).toHaveBeenCalledOnceWith(3, { blocked: true });
      expect(fixture.componentInstance.stores()![0].blocked).toBeFalse();
      expect(toast.error).toHaveBeenCalledTimes(1);
    });

    it('buscar vuelve a la primera página', () => {
      const page = stores().componentInstance;
      page.go(2);
      page.find(' centro ');
      expect(api.stores.calls.mostRecent().args).toEqual([1, 20, 'centro']);
    });
  });
});

describe('VendixWhatsappAdminService', () => {
  it('pide las tiendas con su búsqueda y lee el total', () => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    const http = TestBed.inject(HttpTestingController);
    let total = 0;
    TestBed.inject(VendixWhatsappAdminService).stores(2, 20, 'centro').subscribe((page) => (total = page.total));
    http
      .expectOne(`${environment.apiUrl}/superadmin/vendix-whatsapp/stores?page=2&limit=20&search=centro`)
      .flush({ data: [STORE], meta: { total: 21 } });
    expect(total).toBe(21);
    http.verify();
  });
});
