import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { SETTINGS_ENTRIES } from '../../settings/center/settings-catalog';
import { settingsTabOf } from '../../settings/center/settings-link';
import type { MetaReadiness, WhatsappChannel } from '../channels/channels.interface';
import { ChannelsService } from '../channels/channels.service';
import { FacebookSdkService } from '../channels/facebook-sdk.service';
import type { MessagingChannels } from '../channels/messaging-channels/messaging-channels.interface';
import { MessagingChannelsService } from '../channels/messaging-channels/messaging-channels.service';
import { McpService } from '../mcp/mcp.service';
import { type PaymentConnector, PaymentConnectorsService } from '../payments/payment-connectors.service';
import { ConnectorsComponent } from './connectors.component';
import { CONNECTORS, requestedConnector, whatsappConnectionState } from './connectors.list';

const WHATSAPP: WhatsappChannel = {
  connected: true,
  status: 'connected',
  provider: 'meta',
  channel_type: 'whatsapp',
  phone_number_id: '1',
  registration_status: 'registered',
};

const base = { id: 1, provider: 'x', status: 'connected', connected_at: null, disconnected_at: null, updated_at: '' };
const MESSAGING: MessagingChannels = {
  sms: {
    ...base,
    channel_type: 'sms',
    enabled: true,
    sender_id: null,
    spend: { currency: 'USD', period_start: '2026-12-01', limit: 20, used: 20, remaining: 0 },
  },
  email: null,
};

describe('Conectores (QUI-1384)', () => {
  let whatsappApi: jasmine.SpyObj<ChannelsService>;
  let messagingApi: jasmine.SpyObj<MessagingChannelsService>;
  let mcpApi: jasmine.SpyObj<McpService>;
  let paymentsApi: jasmine.SpyObj<PaymentConnectorsService>;
  let allowed: string[];
  let owner: boolean;

  beforeEach(() => {
    allowed = ['store:integrations:mcp', 'store:social_sales:read'];
    owner = false;
  });

  async function mount(
    url = '/',
    whatsapp: Observable<WhatsappChannel> = of(WHATSAPP),
  ): Promise<ComponentFixture<ConnectorsComponent>> {
    whatsappApi = jasmine.createSpyObj<ChannelsService>('ChannelsService', ['getMetaReadiness', 'getWhatsappChannel']);
    whatsappApi.getMetaReadiness.and.returnValue(of({ status: 'approved', can_start_signup: true } as MetaReadiness));
    whatsappApi.getWhatsappChannel.and.returnValue(whatsapp);
    messagingApi = jasmine.createSpyObj<MessagingChannelsService>('MessagingChannelsService', ['list']);
    messagingApi.list.and.returnValue(of(MESSAGING));
    mcpApi = jasmine.createSpyObj<McpService>('McpService', ['settings', 'connections', 'guide']);
    mcpApi.settings.and.returnValue(
      of({ platform_enabled: true, enabled: false, blocked: false, can_manage: true, changes_enabled: false, consent: { version: '1', text: '' } }),
    );
    mcpApi.connections.and.returnValue(of([]));
    paymentsApi = jasmine.createSpyObj<PaymentConnectorsService>('PaymentConnectorsService', ['list']);
    paymentsApi.list.and.returnValue(of([{ gateway: 'wompi', label: 'Wompi', status: 'connected' } as PaymentConnector]));
    TestBed.configureTestingModule({
      imports: [ConnectorsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: ChannelsService, useValue: whatsappApi },
        { provide: MessagingChannelsService, useValue: messagingApi },
        { provide: CurrencyFormatService, useValue: { currencyFormatStyle: () => 'comma_dot', currencyDecimals: () => 2 } },
        { provide: McpService, useValue: mcpApi },
        { provide: PaymentConnectorsService, useValue: paymentsApi },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: FacebookSdkService, useValue: {} },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: AuthFacade, useValue: { hasPermission: (name: string) => allowed.includes(name), isOwner: () => owner } },
      ],
    });
    await TestBed.inject(Router).navigateByUrl(url);
    const fixture = TestBed.createComponent(ConnectorsComponent);
    await settle(fixture);
    return fixture;
  }

  /** Lets the reads and the navigation finish, then the painting. */
  async function settle(f: ComponentFixture<unknown>): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve));
    await f.whenStable();
  }

  const find = (f: ComponentFixture<unknown>, id: string) =>
    (f.nativeElement as HTMLElement).querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

  it('se llama «Conectores» y cada conexión muestra su estado', async () => {
    const f = await mount();
    expect((f.nativeElement as HTMLElement).textContent).toContain('Conectores');
    expect(find(f, 'connector-whatsapp').textContent).toContain('Conectada');
    // The monthly cap is used up: SMS are paused.
    expect(find(f, 'connector-mensajes').textContent).toContain('Con problema');
    expect(find(f, 'connector-correo').textContent).toContain('Sin conectar');
  });

  it('si no se pudo consultar, no dice que está sin conectar', async () => {
    const f = await mount('/', throwError(() => new Error('network down')));
    expect(find(f, 'connector-whatsapp').textContent).toContain('No se pudo consultar');
  });

  it('cambiar de tipo muestra solo el suyo y no vuelve a cargar los demás', async () => {
    const f = await mount();
    expect(find(f, 'panel-messaging').classList).toContain('hidden');
    find(f, 'connector-correo').click();
    await settle(f);
    expect(find(f, 'panel-whatsapp').classList).toContain('hidden');
    expect(find(f, 'panel-messaging').classList).not.toContain('hidden');
    expect(find(f, 'connector-correo').getAttribute('aria-current')).toBe('true');
    expect(TestBed.inject(Router).url).toBe('/?tipo=correo');
    expect(whatsappApi.getWhatsappChannel).toHaveBeenCalledTimes(1);
    expect(messagingApi.list).toHaveBeenCalledTimes(1);
  });

  it('el buscador de Configuración abre el tipo que se buscó', async () => {
    const f = await mount('/?ajuste=conector-mensajes');
    expect(find(f, 'connector-mensajes').getAttribute('aria-current')).toBe('true');
    const settings = SETTINGS_ENTRIES.filter(({ group }) => settingsTabOf(group).id === 'conexiones').map(({ id }) => id);
    expect(settings).toEqual(CONNECTORS.map(({ settingId }) => settingId));
  });

  it('con el permiso, la inteligencia artificial se abre como las demás', async () => {
    const f = await mount('/?ajuste=conector-ia');
    expect(find(f, 'connector-ia').textContent).toContain('Sin conectar');
    expect(find(f, 'panel-ia').classList).not.toContain('hidden');
  });

  it('sin el permiso no aparece, no se pide nada, y el enlace directo dice que no hay acceso', async () => {
    allowed = [];
    const f = await mount('/?tipo=ia');
    expect(find(f, 'connector-ia')).toBeNull();
    expect(find(f, 'panel-ia')).toBeNull();
    expect((f.nativeElement as HTMLElement).textContent).toContain('No tienes acceso a esta conexión');
    expect(mcpApi.settings).not.toHaveBeenCalled();
    expect(mcpApi.connections).not.toHaveBeenCalled();
    expect(mcpApi.guide).not.toHaveBeenCalled();
  });

  it('quien solo puede conectar su IA entra directo a ella y no pide lo demás', async () => {
    allowed = ['store:integrations:mcp'];
    const f = await mount();
    expect(find(f, 'connector-ia').getAttribute('aria-current')).toBe('true');
    expect(find(f, 'panel-ia').classList).not.toContain('hidden');
    for (const id of ['connector-whatsapp', 'connector-mensajes', 'connector-correo', 'panel-whatsapp', 'panel-messaging']) {
      expect(find(f, id)).withContext(id).toBeNull();
    }
    expect((f.nativeElement as HTMLElement).textContent).not.toContain('No tienes acceso');
    expect(whatsappApi.getWhatsappChannel).not.toHaveBeenCalled();
    expect(messagingApi.list).not.toHaveBeenCalled();
  });

  it('quien configura pagos abre las pasarelas; los demás ni las ven ni las piden (QUI-1405)', async () => {
    const other = await mount('/?tipo=pagos');
    expect(find(other, 'connector-pagos')).toBeNull();
    expect(find(other, 'panel-pagos')).toBeNull();
    expect(paymentsApi.list).not.toHaveBeenCalled();
    TestBed.resetTestingModule();

    allowed = ['store:payment_methods:manage'];
    const f = await mount();
    expect(find(f, 'connector-pagos').getAttribute('aria-current')).toBe('true');
    expect(find(f, 'connector-pagos').textContent).toContain('Conectada');
    expect(find(f, 'panel-pagos').textContent).toContain('Wompi');
  });

  it('el dueño ve los canales de la tienda aunque su rol no traiga el permiso', async () => {
    allowed = [];
    owner = true;
    const f = await mount();
    expect(find(f, 'connector-whatsapp').getAttribute('aria-current')).toBe('true');
    expect(find(f, 'connector-pagos')).not.toBeNull();
    expect(find(f, 'connector-ia')).toBeNull();
  });

  it('una dirección sin tipo, o con uno que no existe, abre WhatsApp', () => {
    expect(requestedConnector(null, null)).toBe('whatsapp');
    expect(requestedConnector('otro', null)).toBe('whatsapp');
  });

  it('WhatsApp: sin registrar o desconectado por Meta es un problema; desconectado a mano, no', () => {
    expect(whatsappConnectionState({ ...WHATSAPP, registration_status: 'failed' })).toBe('problem');
    expect(whatsappConnectionState({ ...WHATSAPP, registration_status: 'not_required' })).toBe('connected');
    const off = { ...WHATSAPP, connected: false, status: 'disconnected' };
    expect(whatsappConnectionState({ ...off, last_error: 'Meta desvinculó el número' })).toBe('problem');
    expect(whatsappConnectionState(off)).toBe('disconnected');
  });
});
