import { Signal, WritableSignal, provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../../shared/components';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignContentInput, CampaignEstimate, CrmSegment } from '../shared/crm-segments.interface';
import { WaTemplateRow } from '../../../settings/templates/whatsapp/lib/whatsapp-templates.interface';
import { WhatsappTemplatesService } from '../../../settings/templates/whatsapp/lib/whatsapp-templates.service';
import { CampaignWizardModalComponent } from './campaign-wizard-modal.component';

const ESTIMATE = {
  segment_id: 4,
  segment_ids: [4],
  channel: 'whatsapp',
  segment_total: 3,
  segments_overlap: 0,
  recipients: 2,
  excluded_no_consent: 1,
  excluded_opted_out: 1,
  excluded_unknown: 0,
  excluded_no_address: 0,
  excluded_duplicate: 0,
  estimated_cost: 0.05,
  currency: 'USD',
  spend_remaining: null,
  exceeds_spend_limit: false,
  max_recipients: 5000,
  exceeds_max_recipients: false,
  template_verified: true,
  sample: null,
} as unknown as CampaignEstimate;

const PROMO = {
  id: 31,
  name: 'promo_diciembre',
  language: 'es',
  category: 'MARKETING',
  status: 'APPROVED',
  design: {
    name: 'promo_diciembre',
    language: 'es',
    category: 'MARKETING',
    header: null,
    body: { text: 'Hola {{1}}, tenemos ofertas.', examples: ['María'] },
    footer: null,
    buttons: [],
  },
  variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
  rejection_reason: null,
  send_blocker: null,
  campaign_blocker: null,
  editable_in_vendix: true,
  meta_template_id: 'm1',
  submitted_at: null,
  synced_at: null,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
} as unknown as WaTemplateRow;

/** QUI-1199 (H3): switched off in Plantillas, so the wizard must not offer it. */
const SWITCHED_OFF = { ...PROMO, id: 32, name: 'promo_apagada', is_active: false } as WaTemplateRow;

/** What the specs drive; the markup of the shared component is not under test here. */
interface WizardInternals {
  name: WritableSignal<string>;
  whatsappEnabled: Signal<boolean>;
  contentValid: Signal<boolean>;
  variables: Signal<string[]>;
  waTemplates: Signal<WaTemplateRow[]>;
  couponId: WritableSignal<number | null>;
  coupons: Signal<Array<{ id: number; code: string; name: string }>>;
  onWhatsappAssignment(values: Array<{ channel: 'whatsapp'; template_id: number | null; enabled: boolean }>): void;
  goToReview(): Promise<void>;
}

describe('QUI-1132 · P2-1 · campaña de WhatsApp con «Enviar este WhatsApp» (contrato)', () => {
  let api: jasmine.SpyObj<CrmSegmentsService>;
  let fixture: ComponentFixture<CampaignWizardModalComponent>;

  const wizard = () => fixture.componentInstance as unknown as WizardInternals;
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  };

  beforeEach(async () => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['estimateCampaign', 'activeCoupons', 'campaignSendWindow']);
    api.campaignSendWindow.and.returnValue(of({ allowed: true, reason: null, send_at: '2026-10-27T15:00:00Z' }));
    api.estimateCampaign.and.returnValue(of(ESTIMATE));
    api.activeCoupons.and.returnValue(of([{ id: 77, code: 'NAVIDAD20', name: 'Navidad' }]));
    const templates = jasmine.createSpyObj<WhatsappTemplatesService>('WhatsappTemplatesService', ['list', 'sync']);
    templates.list.and.returnValue(of([PROMO, SWITCHED_OFF]));
    await TestBed.configureTestingModule({
      imports: [CampaignWizardModalComponent],
      providers: [
        { provide: AccessGateService, useValue: { loyaltyAvailable: signal(false) } },
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: CrmSegmentsService, useValue: api },
        { provide: WhatsappTemplatesService, useValue: templates },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null } },
        { provide: ToastService, useValue: jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']) },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CampaignWizardModalComponent);
    fixture.componentRef.setInput('segment', { id: 4, name: 'VIP' } as CrmSegment);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
    wizard().name.set('Diciembre');
  });

  afterEach(() => TestBed.inject(HttpTestingController).match(() => true));

  it('QUI-1199 (H3): no ofrece una plantilla desactivada en Plantillas', () => {
    expect(wizard().waTemplates().map((t) => t.id)).toEqual([31]);
  });

  it('muestra el componente compartido de plantilla con el interruptor', () => {
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('app-template-assignment')).not.toBeNull();
  });

  it('con la plantilla elegida y el interruptor apagado no deja continuar y lo avisa', async () => {
    wizard().onWhatsappAssignment([{ channel: 'whatsapp', template_id: 31, enabled: false }]);
    await settle();

    expect(wizard().whatsappEnabled()).toBeFalse();
    expect(wizard().contentValid()).toBeFalse();
    // The variables of the chosen template are still prefilled.
    expect(wizard().variables()).toEqual(['{customer.first_name}']);
    const warning = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="campaign-whatsapp-switch-off"]');
    expect(warning?.textContent).toContain('Enciende «Enviar este WhatsApp»');
  });

  it('con el interruptor encendido continúa y manda el interruptor con el contenido', async () => {
    wizard().onWhatsappAssignment([{ channel: 'whatsapp', template_id: 31, enabled: true }]);
    await settle();

    expect(wizard().contentValid()).toBeTrue();
    await wizard().goToReview();
    await settle();
    const reviewText = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(reviewText).toContain('Se dieron de baja: 1');
    expect(reviewText).not.toContain('Sin permiso registrado');
    const content = api.estimateCampaign.calls.mostRecent().args[0] as CampaignContentInput;
    expect(content).toEqual(
      jasmine.objectContaining({
        channel: 'whatsapp',
        segment_id: 4,
        template: { name: 'promo_diciembre', language: 'es', variables: ['{customer.first_name}'] },
        whatsapp_template_enabled: true,
      }),
    );
  });

  it('quitar la plantilla apaga el interruptor', async () => {
    wizard().onWhatsappAssignment([{ channel: 'whatsapp', template_id: 31, enabled: true }]);
    wizard().onWhatsappAssignment([{ channel: 'whatsapp', template_id: null, enabled: true }]);
    await settle();

    expect(wizard().whatsappEnabled()).toBeFalse();
    expect(wizard().contentValid()).toBeFalse();
  });

  it('QUI-1132 · con el interruptor encendido ofrece el cupón y lo manda para las variables de promoción', async () => {
    wizard().onWhatsappAssignment([{ channel: 'whatsapp', template_id: 31, enabled: true }]);
    await settle();

    expect(api.activeCoupons).toHaveBeenCalled();
    expect(wizard().coupons().map((coupon) => coupon.code)).toEqual(['NAVIDAD20']);
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="campaign-whatsapp-coupon"]')).not.toBeNull();
    wizard().couponId.set(77);
    await wizard().goToReview();
    const content = api.estimateCampaign.calls.mostRecent().args[0] as CampaignContentInput;
    expect(content).toEqual(jasmine.objectContaining({ whatsapp_template_enabled: true, coupon_id: 77 }));
  });
});
