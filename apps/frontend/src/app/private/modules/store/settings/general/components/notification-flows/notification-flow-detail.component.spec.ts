import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import { NotificationFlowDetailComponent } from './notification-flow-detail.component';
import { NotificationSoundPlayerService } from '../../../../../../../core/services/notification-sound-player.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { NotificationFlow } from './notification-flows.interface';

function customerFlow(overrides: Partial<NotificationFlow> = {}): NotificationFlow {
  return {
    key: 'order_confirmed',
    audience: 'customer',
    module: 'sales',
    name: 'Confirmación del pedido',
    description: 'Al confirmar una venta.',
    keywords: [],
    channels: { in_app: false, email: true, whatsapp: true },
    delivery: 'targeted',
    default_recipients: 'customer',
    lock: null,
    module_keys: [],
    templates: true,
    template_source: 'flow',
    email_note: null,
    variables: [{ token: 'customer.first_name', label: 'Nombre del cliente', sample: 'Ana' }],
    required_tokens: [],
    params: [],
    enabled_setting: null,
    takes_sound: false,
    enabled: true,
    in_app: false,
    sound: 'default',
    email_enabled: true,
    email_template: null,
    whatsapp_enabled: false,
    whatsapp_template: null,
    whatsapp_variables: null,
    recipients: null,
    needs_attention: false,
    attention_reason: null,
    attention_since: null,
    ...overrides,
  };
}

describe('NotificationFlowDetailComponent', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [NotificationFlowDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: NotificationSoundPlayerService,
          useValue: { preview: jasmine.createSpy('preview') },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyCode: signal('COP'),
            currencySymbol: signal('$'),
            format: (v: unknown) => String(v ?? ''),
          },
        },
      ],
    });
  });

  it('shows the connect-WhatsApp message and link when WhatsApp is not connected', () => {
    const fixture = TestBed.createComponent(NotificationFlowDetailComponent);
    fixture.componentRef.setInput('flow', customerFlow());
    fixture.componentRef.setInput('whatsappConnected', false);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Conecta WhatsApp para usar este canal');
    const link = el.querySelector('a[href="/admin/integrations/channels"]');
    expect(link).toBeTruthy();
    expect(link?.textContent).toContain('Conectar WhatsApp');
  });

  it('shows the template blocker when WhatsApp is connected without a template', () => {
    const fixture = TestBed.createComponent(NotificationFlowDetailComponent);
    fixture.componentRef.setInput('flow', customerFlow({ whatsapp_template: null }));
    fixture.componentRef.setInput('whatsappConnected', true);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).not.toContain('Conecta WhatsApp para usar este canal');
    expect(el.textContent).toContain('Elige una plantilla aprobada para activar WhatsApp.');
  });

  it('restores a lifted draft on mount and keeps dirty state for recipients and params', () => {
    const adminFlow = customerFlow({
      key: 'low_stock',
      audience: 'admin',
      channels: { in_app: true, email: true, whatsapp: false },
      delivery: 'broadcast',
      default_recipients: 'all_staff',
      params: [
        {
          key: 'days',
          label: 'Días',
          type: 'int',
          min: 1,
          max: 30,
          default: 3,
          value: 3,
          setting: 'notifications.ap_due_soon_days',
        },
      ],
    });

    const fixture = TestBed.createComponent(NotificationFlowDetailComponent);
    fixture.componentRef.setInput('flow', adminFlow);
    fixture.componentRef.setInput('draft', {
      recipients: { savedKey: 'low_stock||', role_ids: [7], user_ids: [] },
      params: { savedKey: 'low_stock|days=3', values: { days: 10 } },
    });
    fixture.detectChanges();

    const cmp = fixture.componentInstance;
    expect(cmp.roleDraft()).toEqual([7]);
    expect(cmp.recipientsDirty()).toBe(true);
    expect(cmp.paramDraft()).toEqual({ days: 10 });
    expect(cmp.paramsDirty()).toBe(true);
  });
});
