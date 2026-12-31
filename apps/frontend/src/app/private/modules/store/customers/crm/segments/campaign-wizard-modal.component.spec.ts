import { Signal, WritableSignal, provideZonelessChangeDetection, signal } from '@angular/core';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { WhatsappTemplatesService } from '../../../settings/templates/whatsapp/lib/whatsapp-templates.service';
import { ToastService } from '../../../../../../shared/components';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignChannel, CampaignEstimate, CrmCampaignWithEstimate, CrmSegment } from '../shared/crm-segments.interface';
import { CampaignWizardModalComponent } from './campaign-wizard-modal.component';

const ESTIMATE: CampaignEstimate = {
  segment_id: 4,
  segment_ids: [4],
  channel: 'email',
  segment_total: 3,
  segments_overlap: 0,
  recipients: 2,
  excluded_no_consent: 1,
  excluded_opted_out: 1,
  excluded_unknown: 0,
  excluded_no_address: 0,
  excluded_duplicate: 0,
  estimated_cost: 0.002,
  currency: 'USD',
  spend_remaining: null,
  exceeds_spend_limit: false,
  max_recipients: 5000,
  exceeds_max_recipients: false,
  template_verified: null,
  sample: null,
};

const TEMPLATES = [
  { id: 8, name: 'Bienvenida', subject: 'Hola {{customer.first_name}}', is_active: true },
  { id: 9, name: 'Oferta', subject: 'Mira esto', is_active: true },
];

/** What the specs drive; the template markup is not under test here. */
interface WizardInternals {
  channel: WritableSignal<CampaignChannel>;
  name: WritableSignal<string>;
  subject: WritableSignal<string>;
  body: WritableSignal<string>;
  emailMode: Signal<'text' | 'template'>;
  templateId: WritableSignal<number | null>;
  couponId: WritableSignal<number | null>;
  coupons: Signal<Array<{ id: number; code: string; name: string }>>;
  contentValid: Signal<boolean>;
  onTemplateAssignment(values: Array<{ channel: 'email'; template_id: number | null; enabled: boolean }>): void;
  sendTest(): Promise<void>;
  goToReview(): Promise<void>;
  confirmAndSend(): Promise<void>;
  confirmed: WritableSignal<boolean>;
  scheduledAt: WritableSignal<string>;
  costChanged: Signal<boolean>;
  estimate: Signal<CampaignEstimate | null>;
}

describe('CampaignWizardModalComponent — email template (QUI-1131)', () => {
  let api: jasmine.SpyObj<CrmSegmentsService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<CampaignWizardModalComponent>;

  const wizard = () => fixture.componentInstance as unknown as WizardInternals;
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  };

  beforeEach(async () => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', [
      'emailTemplates',
      'sendCampaignTestEmail',
      'estimateCampaign',
      'activeCoupons',
      'createCampaign',
      'sendCampaign',
      'estimateSavedCampaign',
      'campaignSendWindow',
    ]);
    api.campaignSendWindow.and.returnValue(of({ allowed: true, reason: null, send_at: '2026-10-27T15:00:00Z' }));
    api.activeCoupons.and.returnValue(of([{ id: 77, code: 'NAVIDAD20', name: 'Navidad' }]));
    api.emailTemplates.and.returnValue(of(TEMPLATES));
    api.sendCampaignTestEmail.and.returnValue(of({ sent_to: 'owner@shop.co' }));
    api.estimateCampaign.and.returnValue(of(ESTIMATE));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    await TestBed.configureTestingModule({
      imports: [CampaignWizardModalComponent],
      providers: [
        { provide: AccessGateService, useValue: { loyaltyAvailable: signal(false) } },
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        // QUI-1132: the WhatsApp channel of the same wizard (not under test here).
        { provide: WhatsappTemplatesService, useValue: { list: () => of([]), sync: () => of({ created: 0, updated: 0 }) } },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
        // The template picker asks it whether «Plantillas» is visible.
        { provide: MenuFilterService, useValue: { isPanelPathVisible: () => true } },
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null } },
        provideRouter([]),
        { provide: CrmSegmentsService, useValue: api },
        { provide: ToastService, useValue: toast },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CampaignWizardModalComponent);
    fixture.componentRef.setInput('segment', { id: 4, name: 'VIP' } as CrmSegment);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
    wizard().channel.set('email');
    wizard().name.set('Octubre');
  });

  it('keeps the plain text email as the default and does not load templates', async () => {
    wizard().subject.set('Hola');
    wizard().body.set('Texto');
    await settle();
    expect(wizard().emailMode()).toBe('text');
    expect(wizard().contentValid()).toBeTrue();
    expect(api.emailTemplates).not.toHaveBeenCalled();
    await wizard().goToReview();
    expect(api.estimateCampaign).toHaveBeenCalledWith({
      segment_id: 4,
      channel: 'email',
      body: 'Texto',
      subject: 'Hola',
    });
  });

  const choose = (template_id: number | null, enabled: boolean) =>
    wizard().onTemplateAssignment([{ channel: 'email', template_id, enabled }]);

  it('QUI-1482: si el costo cambia al enviar, vuelve a mostrar destinatarios y costo, y pide confirmar', async () => {
    wizard().subject.set('Hola');
    wizard().body.set('Texto');
    await wizard().goToReview();
    wizard().confirmed.set(true);
    api.createCampaign.and.returnValue(of({ id: 30, estimate: ESTIMATE } as CrmCampaignWithEstimate));
    api.sendCampaign.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: 'CRM_CAMPAIGN_003', message: 'x', details: { estimated_cost: 0.003 } } })),
    );
    api.estimateSavedCampaign.and.returnValue(of({ ...ESTIMATE, recipients: 3, recipients_unknown_consent: 2, estimated_cost: 0.003 }));
    await wizard().confirmAndSend();
    await settle();
    expect(api.estimateSavedCampaign).toHaveBeenCalledOnceWith(30);
    expect(wizard().estimate()?.recipients).toBe(3);
    expect(wizard().confirmed()).toBeFalse();
    expect(wizard().costChanged()).toBeTrue();
    const shown = (fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, ' ');
    expect(shown).toContain('Sin permiso registrado: 2 · también la reciben');
  });

  it('QUI-1495: fuera del horario dice cuándo saldrá y el botón programa en vez de enviar', async () => {
    api.campaignSendWindow.and.returnValue(of({ allowed: false, reason: 'sunday', send_at: '2026-10-26T12:00:00Z' }));
    wizard().subject.set('Hola');
    wizard().body.set('Texto');
    await wizard().goToReview();
    await settle();
    await settle();
    const shown = (fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, ' ');
    expect(api.campaignSendWindow).toHaveBeenCalledWith(null);
    expect(shown).toContain('Los domingos no se puede enviar publicidad. Saldrá el');
    expect(shown).toContain('26 de octubre');
    expect(shown).toContain('Programar envío');
    expect(shown).not.toContain('Enviar ahora');

    // The draft keeps the moved date, and the notice says it.
    api.createCampaign.and.returnValue(
      of({ id: 30, estimate: ESTIMATE, scheduled_at: '2026-10-26T12:00:00Z' } as CrmCampaignWithEstimate),
    );
    await (fixture.componentInstance as CampaignWizardModalComponent).saveDraft();
    expect(toast.success.calls.mostRecent().args[0]).toMatch(/borrador para el .*26 de octubre.*7:00/);
  });

  it('uses the shared <app-template-assignment> with its switch for the campaign template', async () => {
    await settle();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="template-assignment"]')).not.toBeNull();
    expect(el.textContent).toContain('Plantilla de correo');
  });

  it('switch on: prefills the editable subject, offers the coupon and estimates with the template, switch and coupon', async () => {
    choose(8, true);
    await settle();
    expect(api.emailTemplates).toHaveBeenCalledTimes(1);
    expect(wizard().emailMode()).toBe('template');
    expect(wizard().subject()).toBe('Hola {{customer.first_name}}');
    expect(wizard().contentValid()).toBeTrue();
    expect(wizard().coupons().map((c) => c.code)).toEqual(['NAVIDAD20']);
    wizard().subject.set('Tu bienvenida');
    wizard().couponId.set(77);

    await wizard().goToReview();
    expect(api.estimateCampaign).toHaveBeenCalledWith({
      segment_id: 4,
      channel: 'email',
      email_template_id: 8,
      email_template_enabled: true,
      subject: 'Tu bienvenida',
      coupon_id: 77,
    });
    await settle();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Bienvenida');
    const note = () => (fixture.nativeElement as HTMLElement).querySelector('[data-testid="campaign-template-live"]');
    expect(note()).toBeNull();
    wizard().scheduledAt.set('2099-12-01T10:00');
    await settle();
    expect(note()?.textContent).toContain('sale el diseño nuevo');
  });

  it('template chosen but switch off: the campaign sends its plain text, as before', async () => {
    choose(8, false);
    await settle();
    expect(wizard().emailMode()).toBe('text');
    wizard().subject.set('Hola');
    expect(wizard().contentValid()).toBeFalse();
    wizard().body.set('Texto');
    expect(wizard().contentValid()).toBeTrue();
    await wizard().goToReview();
    expect(api.estimateCampaign).toHaveBeenCalledWith({
      segment_id: 4,
      channel: 'email',
      email_template_id: 8,
      email_template_enabled: false,
      subject: 'Hola',
      body: 'Texto',
    });
  });

  it('«Enviarme una prueba» sends the chosen template and tells where it went', async () => {
    await wizard().sendTest();
    expect(api.sendCampaignTestEmail).not.toHaveBeenCalled();

    choose(9, true);
    await settle();
    await wizard().sendTest();
    expect(api.sendCampaignTestEmail).toHaveBeenCalledWith(9);
    expect(toast.success).toHaveBeenCalledWith(jasmine.stringContaining('owner@shop.co'));
  });
});
