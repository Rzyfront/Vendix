import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { By } from '@angular/platform-browser';

import { NotificationFlowDetailComponent } from './notification-flow-detail.component';
import { NotificationSoundPlayerService } from '../../../../../../../core/services/notification-sound-player.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { NotificationFlow } from './notification-flows.interface';
import { ButtonComponent, ToggleComponent } from '../../../../../../../shared/components/index';
import { WaTemplateRow } from '../../../../customers/crm/whatsapp-templates/whatsapp-templates.interface';

function waTemplate(overrides: Partial<WaTemplateRow>): WaTemplateRow {
  return {
    id: 1,
    name: 'pedido',
    language: 'es',
    category: 'UTILITY',
    status: 'APPROVED',
    design: 'standard',
    variable_bindings: { header: '', body: [], buttons: [] },
    rejection_reason: null,
    send_blocker: null,
    editable_in_vendix: true,
    meta_template_id: null,
    submitted_at: null,
    synced_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  } as WaTemplateRow;
}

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
    default_email: true,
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

  it('with WhatsApp on, the template selector says how to change the template', () => {
    const on = TestBed.createComponent(NotificationFlowDetailComponent);
    on.componentRef.setInput('flow', customerFlow({ whatsapp_enabled: true }));
    on.componentRef.setInput('whatsappConnected', true);
    on.detectChanges();
    expect(on.componentInstance.whatsappTemplateHelp()).toContain(
      'si no, apaga WhatsApp, elige la plantilla, asigna sus variables y vuelve a encenderlo',
    );

    const off = TestBed.createComponent(NotificationFlowDetailComponent);
    off.componentRef.setInput('flow', customerFlow({ whatsapp_enabled: false }));
    off.componentRef.setInput('whatsappConnected', true);
    off.detectChanges();
    expect(off.componentInstance.whatsappTemplateHelp()).toBe(
      'Solo plantillas aprobadas. Sin plantilla, WhatsApp no se puede activar.',
    );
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
  function render(flow: NotificationFlow, inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(NotificationFlowDetailComponent);
    fixture.componentRef.setInput('flow', flow);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    return fixture;
  }

  function toggle(fixture: ReturnType<typeof render>, label: string): ToggleComponent {
    const found = fixture.debugElement
      .queryAll(By.directive(ToggleComponent))
      .map((de) => de.componentInstance as ToggleComponent)
      .find((t) => t.ariaLabel() === label);
    expect(found).withContext(label).toBeDefined();
    return found!;
  }

  function button(fixture: ReturnType<typeof render>, text: string): ButtonComponent {
    const found = fixture.debugElement
      .queryAll(By.directive(ButtonComponent))
      .find((de) => (de.nativeElement as HTMLElement).textContent?.includes(text));
    expect(found).withContext(text).toBeDefined();
    return found!.componentInstance as ButtonComponent;
  }

  it('without connection the WhatsApp switch stays off and disabled', () => {
    const fixture = render(customerFlow({ whatsapp_enabled: true }), { whatsappConnected: false });
    const wa = toggle(fixture, 'Enviar por WhatsApp');
    expect(wa.checked()).toBeFalse();
    expect(wa.disabled()).toBeTrue();
  });

  it('«Escuchar» follows the muted sounds of Preferencias generales, like «Probar»', () => {
    const adminFlow = customerFlow({
      key: 'new_order',
      audience: 'admin',
      channels: { in_app: true, email: true, whatsapp: false },
      delivery: 'broadcast',
      default_recipients: 'all_staff',
      in_app: true,
      takes_sound: true,
      sound: 'default',
    });
    const sounds = [{ id: 'chime', name: 'Campanita', url: '/sounds/chime.mp3', sort_order: 1 }];
    const listenButton = (fixture: ReturnType<typeof render>) =>
      fixture.debugElement
        .queryAll(By.directive(ButtonComponent))
        .map((d) => d.componentInstance as ButtonComponent)
        .find((b) => b.ariaLabel() === 'Escuchar el sonido de este aviso')!;
    const player = TestBed.inject(NotificationSoundPlayerService) as unknown as { preview: jasmine.Spy };

    const audible = render(adminFlow, { sounds, defaultSoundId: 'chime', soundsMuted: false });
    expect(listenButton(audible).disabled()).toBeFalse();
    audible.componentInstance.listen();
    expect(player.preview).toHaveBeenCalledTimes(1);

    const muted = render(adminFlow, { sounds, defaultSoundId: 'chime', soundsMuted: true });
    expect(listenButton(muted).disabled()).toBeTrue();
    muted.componentInstance.listen();
    expect(player.preview).toHaveBeenCalledTimes(1);
  });

  it('a locked notice shows its padlock and its bell cannot be switched off', () => {
    const locked = customerFlow({
      key: 'subscription_suspended',
      audience: 'admin',
      channels: { in_app: true, email: true, whatsapp: false },
      delivery: 'broadcast',
      default_recipients: 'all_staff',
      in_app: true,
      lock: { kind: 'critical', reason: 'Aviso crítico de tu cuenta Vendix: no se puede apagar.' },
    });
    const fixture = render(locked);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      'Aviso crítico de tu cuenta Vendix: no se puede apagar.',
    );
    expect(toggle(fixture, 'Mostrar en la campana').disabled()).toBeTrue();

    const free = render({ ...locked, lock: null });
    expect(toggle(free, 'Mostrar en la campana').disabled()).toBeFalse();
  });

  it('only approved templates can be chosen; the rest are listed apart with their state', () => {
    const fixture = render(customerFlow(), {
      whatsappConnected: true,
      whatsappTemplates: [
        waTemplate({ id: 1, name: 'pedido_ok', status: 'APPROVED' }),
        waTemplate({ id: 2, name: 'pedido_revision', status: 'PENDING' }),
        waTemplate({ id: 3, name: 'pedido_rechazado', status: 'REJECTED', rejection_reason: 'Contenido no permitido' }),
      ],
    });
    const cmp = fixture.componentInstance;
    expect(cmp.whatsappOptions().map((o) => o.value)).toEqual([0, 1]);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('No disponibles');
    expect(text).toContain('pedido_revision (es)');
    expect(text).toContain('En revisión');
    expect(text).toContain('Rechazada');
    expect(text).toContain('Contenido no permitido');
  });

  it('«Guardar variables» stays disabled while a variable has no data of the notice', () => {
    const flow = customerFlow({
      whatsapp_template: { template_id: 1, enabled: true },
      whatsapp_variables: [
        { key: 'body.0', example: 'María', token: 'customer.first_name', assigned: true },
        { key: 'body.1', example: 'ORD-1', token: '', assigned: false },
      ],
    });
    const fixture = render(flow, {
      whatsappConnected: true,
      whatsappTemplates: [waTemplate({ id: 1, status: 'APPROVED' })],
    });
    const cmp = fixture.componentInstance;

    cmp.setVariable('body.0', '');
    fixture.detectChanges();
    expect(cmp.variablesDirty()).toBeTrue();
    expect(button(fixture, 'Guardar variables').disabled()).toBeTrue();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('las 2 variables que faltan');

    cmp.setVariable('body.0', 'customer.first_name');
    cmp.setVariable('body.1', 'customer.first_name');
    fixture.detectChanges();
    expect(button(fixture, 'Guardar variables').disabled()).toBeFalse();
  });

  it('r11 H11: the example text is never offered as a choice; it only shows, disabled, while it is the value', () => {
    const flow = customerFlow({
      whatsapp_template: { template_id: 1, enabled: true },
      whatsapp_variables: [
        { key: 'body.0', example: 'María', token: 'customer.first_name', assigned: true },
        { key: 'body.1', example: 'ORD-1', token: '', assigned: false },
      ],
    });
    const fixture = render(flow, {
      whatsappConnected: true,
      whatsappTemplates: [waTemplate({ id: 1, status: 'APPROVED' })],
    });
    const [assigned, empty] = fixture.componentInstance.whatsappVariables();
    expect(assigned.options.some((option) => option.value === '')).toBeFalse();
    expect(empty.options[0]).toEqual({
      value: '',
      label: 'Texto de ejemplo: «ORD-1» (elige un dato del aviso)',
      disabled: true,
    });
    expect(empty.options.slice(1).every((option) => option.value !== '')).toBeTrue();
  });

  it('an order message without default email does not offer one', () => {
    const order = customerFlow({ key: 'order_created', default_email: false });
    const fixture = render(order, { whatsappConnected: true });
    const cmp = fixture.componentInstance;
    expect(cmp.emailTemplateOptions()[0].label).toBe('Sin plantilla: no se envía correo');
    expect(button(fixture, 'Vista previa').disabled()).toBeTrue();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Este aviso no tiene correo por defecto');

    const withDefault = render(customerFlow(), { whatsappConnected: true });
    expect(withDefault.componentInstance.emailTemplateOptions()[0].label).toBe('Notificación por defecto de Vendix');
    expect(button(withDefault, 'Vista previa').disabled()).toBeFalse();
  });

  it('a saved store template without permission to read templates disables «Vista previa» and says why', () => {
    const saved = customerFlow({ email_template: { template_id: 44, enabled: true } as NotificationFlow['email_template'] });
    const forbidden = render(saved, { whatsappConnected: true, forbiddenLists: { email: true, whatsapp: false, roles: false } });
    const preview = button(forbidden, 'Vista previa');
    expect(preview.disabled()).toBeTrue();
    expect(preview.ariaLabel()).toContain('no tienes permiso para ver las plantillas de correo');

    const allowed = render(saved, { whatsappConnected: true });
    expect(button(allowed, 'Vista previa').disabled()).toBeFalse();

    const defaultEmail = render(customerFlow(), { whatsappConnected: true, forbiddenLists: { email: true, whatsapp: false, roles: false } });
    expect(button(defaultEmail, 'Vista previa').disabled()).toBeFalse();
  });

  it('a list without permission shows its own banner without «Reintentar»; a failed one keeps the retry', () => {
    const fixture = TestBed.createComponent(NotificationFlowDetailComponent);
    fixture.componentRef.setInput('flow', customerFlow());
    fixture.componentRef.setInput('emailTemplatesFailed', true);
    fixture.componentRef.setInput('whatsappTemplatesFailed', true);
    fixture.componentRef.setInput('forbiddenLists', { email: true, whatsapp: false, roles: false });
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('No tienes permiso para ver las plantillas de correo: lo que ya está guardado se');
    expect(text).toContain('No se pudieron cargar las plantillas de WhatsApp');
    expect(fixture.componentInstance.failedLists()).toEqual(['plantillas de WhatsApp']);

    // Only forbidden: no retry banner at all.
    fixture.componentRef.setInput('whatsappTemplatesFailed', false);
    fixture.detectChanges();
    const onlyForbidden = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(onlyForbidden).toContain('No tienes permiso para ver las plantillas de correo');
    expect(onlyForbidden).not.toContain('Reintentar');
  });
});
