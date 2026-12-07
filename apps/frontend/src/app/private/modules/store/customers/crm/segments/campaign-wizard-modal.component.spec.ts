import { Signal, WritableSignal, provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../../shared/components';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignChannel, CampaignEstimate, CrmSegment } from '../shared/crm-segments.interface';
import { CampaignWizardModalComponent } from './campaign-wizard-modal.component';

const ESTIMATE: CampaignEstimate = {
  segment_id: 4,
  segment_ids: [4],
  channel: 'email',
  segment_total: 3,
  segments_overlap: 0,
  recipients: 2,
  excluded_no_consent: 1,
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
  emailMode: WritableSignal<'text' | 'template'>;
  templateId: WritableSignal<number | null>;
  contentValid: Signal<boolean>;
  setEmailMode(mode: 'text' | 'template'): void;
  selectTemplate(id: number | null): void;
  sendTest(): Promise<void>;
  goToReview(): Promise<void>;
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
    ]);
    api.emailTemplates.and.returnValue(of(TEMPLATES));
    api.sendCampaignTestEmail.and.returnValue(of({ sent_to: 'owner@shop.co' }));
    api.estimateCampaign.and.returnValue(of(ESTIMATE));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    await TestBed.configureTestingModule({
      imports: [CampaignWizardModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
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

  it('with «Plantilla de correo» it lists the templates, prefills the editable subject and estimates with the template id', async () => {
    wizard().setEmailMode('template');
    await settle();
    expect(api.emailTemplates).toHaveBeenCalledTimes(1);
    expect(wizard().contentValid()).toBeFalse();

    wizard().selectTemplate(8);
    expect(wizard().subject()).toBe('Hola {{customer.first_name}}');
    expect(wizard().contentValid()).toBeTrue();
    wizard().subject.set('Tu bienvenida');

    await wizard().goToReview();
    expect(api.estimateCampaign).toHaveBeenCalledWith({
      segment_id: 4,
      channel: 'email',
      email_template_id: 8,
      subject: 'Tu bienvenida',
    });
    await settle();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Bienvenida');
  });

  it('«Enviarme una prueba» sends the chosen template and tells where it went', async () => {
    wizard().setEmailMode('template');
    await settle();
    await wizard().sendTest();
    expect(api.sendCampaignTestEmail).not.toHaveBeenCalled();

    wizard().selectTemplate(9);
    await wizard().sendTest();
    expect(api.sendCampaignTestEmail).toHaveBeenCalledWith(9);
    expect(toast.success).toHaveBeenCalledWith(jasmine.stringContaining('owner@shop.co'));
  });
});
