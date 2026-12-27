import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient, HttpErrorResponse } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { By } from '@angular/platform-browser';
import { MyNotificationsComponent } from './my-notifications.component';
import {
  MyNotificationsService,
  NotificationPreferences,
  describeTestError,
  describeTestResult,
} from './my-notifications.service';
import { MyNoticeRulesComponent } from './my-notice-rules.component';
import { MyWhatsappComponent } from './my-whatsapp.component';
import { PushSubscriptionService } from '../../../../core/services/push-subscription.service';
import { NoticeSoundPreferenceService } from '../../../../core/services/notice-sound-preference.service';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { environment } from '../../../../../environments/environment';

const BASE = `${environment.apiUrl}/store/notifications`;

const PREFS: NotificationPreferences = {
  groups: [
    {
      key: 'crm',
      label: 'CRM',
      types: [
        {
          type: 'crm_task_assigned',
          label: 'Tarea asignada',
          description: 'Cuando te asignan una tarea.',
          channels: { push: true, email: true },
          defaults: { push: true, email: false },
          effective: { push: true, email: false },
          customized: false,
        },
        {
          type: 'crm_task_digest',
          label: 'Resumen diario',
          description: 'Resumen de tareas del dia.',
          channels: { push: false, email: true },
          defaults: { push: false, email: false },
          effective: { push: false, email: false },
          customized: false,
        },
      ],
    },
  ],
  store_email_enabled: true,
  user_email: 'j***@correo.com',
};

describe('MyNotificationsService', () => {
  let service: MyNotificationsService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(MyNotificationsService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('mapea GET /preferences desde la respuesta envuelta', () => {
    let result: NotificationPreferences | undefined;
    service.getPreferences().subscribe((r) => (result = r));
    http.expectOne(`${BASE}/preferences`).flush({ success: true, data: PREFS });
    expect(result?.groups[0].types.length).toBe(2);
    expect(result?.store_email_enabled).toBeTrue();
    expect(result?.user_email).toBe('j***@correo.com');
  });

  it('PATCH /subscriptions envia in_app para Dispositivo y email para Correo', () => {
    service.updatePreference('crm_task_assigned', 'push', true).subscribe();
    const push = http.expectOne(`${BASE}/subscriptions`);
    expect(push.request.method).toBe('PATCH');
    expect(push.request.body).toEqual({ type: 'crm_task_assigned', in_app: true });
    push.flush({});

    service.updatePreference('crm_task_assigned', 'email', true).subscribe();
    const email = http.expectOne(`${BASE}/subscriptions`);
    expect(email.request.body).toEqual({ type: 'crm_task_assigned', email: true });
    email.flush({});
  });

  it('la prueba arma el mensaje de exito y el de 429', () => {
    const ok = describeTestResult({
      push: { enabled: true, devices: 2 },
      email: { status: 'sent', to: 'j***@correo.com' },
    });
    expect(ok.variant).toBe('success');
    expect(ok.message).toBe('Prueba enviada: a 2 dispositivos y a j***@correo.com');

    const off = describeTestResult({
      push: { enabled: false, devices: 0 },
      email: { status: 'store_disabled', to: null },
    });
    expect(off.message).toContain('No tienes ningún aviso encendido para dispositivo');
    expect(off.message).toContain('Correo apagado para la tienda');

    const limited = new HttpErrorResponse({ status: 429 });
    expect(describeTestError(limited)).toBe(
      'Espera unos segundos antes de otra prueba',
    );
  });
});

describe('MyNotificationsComponent', () => {
  const user = signal<{ email_verified: boolean }>({ email_verified: true });
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [MyNotificationsComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreSettingsFacade, useValue: { notifications: () => null } },
        {
          provide: NoticeSoundPreferenceService,
          useValue: { current: () => ({ enabled: true, volume: null, sound_id: null }), isFactory: () => true },
        },
        { provide: AuthFacade, useValue: { user } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
        {
          provide: PushSubscriptionService,
          useValue: {
            isSupported: false,
            permissionState: 'denied',
            requestPermissionAndSubscribe: () => Promise.resolve(false),
          },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  it('un tipo con channels.email=false no ofrece el interruptor de correo', () => {
    const fixture = TestBed.createComponent(MyNotificationsComponent);
    fixture.detectChanges();
    http.expectOne(`${BASE}/preferences`).flush({
      success: true,
      data: {
        ...PREFS,
        groups: [
          {
            ...PREFS.groups[0],
            types: [
              {
                ...PREFS.groups[0].types[0],
                channels: { push: true, email: false },
              },
            ],
          },
        ],
      },
    });
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('[aria-label="Dispositivo: Tarea asignada"]')).not.toBeNull();
    expect(root.querySelector('[aria-label="Correo: Tarea asignada"]')).toBeNull();
    expect(root.querySelector('[title="Este aviso no se envía por correo"]')).not.toBeNull();
  });

  it('con el correo apagado por la tienda lo dice sin mandar a la configuración', () => {
    const fixture = TestBed.createComponent(MyNotificationsComponent);
    fixture.detectChanges();
    http.expectOne(`${BASE}/preferences`).flush({
      success: true,
      data: { ...PREFS, store_email_enabled: false },
    });
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.textContent).toContain('j***@correo.com');
    expect(root.textContent).toContain('Tu tienda tiene apagados los correos de avisos.');
    expect(root.textContent).not.toContain('Configuración');
    expect(root.querySelector('a')).toBeNull();
  });

  it('dice «Verificado» solo si el correo lo está', async () => {
    const fixture = TestBed.createComponent(MyNotificationsComponent);
    fixture.detectChanges();
    http.expectOne(`${BASE}/preferences`).flush({ success: true, data: PREFS });
    fixture.detectChanges();
    const card = () => fixture.nativeElement.querySelector('[aria-labelledby="email-notices"]').textContent;
    expect(card()).toContain('Verificado');
    user.set({ email_verified: false });
    fixture.detectChanges();
    expect(card()).not.toContain('Verificado');
  });

  it('«Avisos a mi manera» está una sola vez, y sus horas sin guardar cuentan al salir', () => {
    const fixture = TestBed.createComponent(MyNotificationsComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('app-my-notice-rules').length).toBe(1);
    expect(fixture.componentInstance.hasUnsavedChanges()).toBeFalse();
    const rules = fixture.debugElement.query(By.directive(MyNoticeRulesComponent))
      .componentInstance as MyNoticeRulesComponent;
    rules.rules.set({
      quiet: { enabled: true, days: [1], start: '21:00', end: '07:00', applies_to: 'all' },
      paused_until: null,
      timezone: 'America/Bogota',
      whatsapp_connected: false,
    });
    rules.edit({ start: '22:00' });
    expect(fixture.componentInstance.hasUnsavedChanges()).toBeTrue();
  });

  it('WhatsApp tiene su tarjeta, y desde ella se conecta', () => {
    const fixture = TestBed.createComponent(MyNotificationsComponent);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const card = () => root.querySelector('[aria-labelledby="whatsapp-notices"]');
    const block = () => root.querySelector('app-my-whatsapp')!;
    expect(card()).toBeNull();

    const view = {
      store: { available: true, enabled: true, chat: false },
      link: null,
      pending: null,
      waiting: null,
      consent: { version: 'v1', text: 'Autorizo a Vendix' },
      notices: [],
    };
    const whatsapp = fixture.debugElement.query(By.directive(MyWhatsappComponent))
      .componentInstance as MyWhatsappComponent;
    whatsapp.view.set(view);
    fixture.detectChanges();
    expect(card()!.textContent).toContain('Conecta tu celular para recibir avisos.');
    expect(block().classList).toContain('hidden');

    // The store only has Vex by WhatsApp: the card does not promise notices.
    whatsapp.view.set({ ...view, store: { available: true, enabled: false, chat: true } });
    fixture.detectChanges();
    expect(card()!.textContent).toContain('Conecta tu celular para hablar con Vex.');

    // A code from before still waits for the message: it shows, to send or cancel it.
    whatsapp.view.set({ ...view, waiting: { expires_in: 60 } });
    fixture.detectChanges();
    expect(card()!.textContent).toContain('Termina de conectar tu celular aquí abajo.');
    expect(card()!.querySelector('button')).toBeNull();
    expect(block().classList).not.toContain('hidden');
    expect(block().textContent).toContain('código que ya generaste');
    whatsapp.view.set(view);
    fixture.detectChanges();

    Array.from(card()!.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Conectar')!.click();
    fixture.detectChanges();
    expect(block().classList).not.toContain('hidden');
    expect(block().textContent).toContain('Autorizo a Vendix');
    expect(card()!.querySelector('button')).toBeNull();
  });
});
