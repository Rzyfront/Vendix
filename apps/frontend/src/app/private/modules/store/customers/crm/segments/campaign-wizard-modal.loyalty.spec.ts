import { WritableSignal, provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { WhatsappTemplatesService } from '../../../settings/templates/whatsapp/lib/whatsapp-templates.service';
import {
  CampaignChannel,
  CampaignEstimate,
  CrmCampaignDetail,
  CrmCampaignWithEstimate,
  CrmSegment,
  SegmentPreview,
} from '../shared/crm-segments.interface';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { fromLocalInput, toLocalInput } from '../shared/crm.utils';
import { CampaignWizardModalComponent } from './campaign-wizard-modal.component';

const ESTIMATE: CampaignEstimate = {
  segment_id: 9, segment_ids: [9], channel: 'loyalty_card', segment_total: 3, segments_overlap: 0, recipients: 2,
  excluded_no_consent: 0, excluded_no_address: 1, excluded_duplicate: 0, estimated_cost: 0, currency: 'USD',
  prize_cost: { amount: 10000, currency: 'COP', basis: 'value' }, spend_remaining: null, exceeds_spend_limit: false,
  max_recipients: 5000, exceeds_max_recipients: false, template_verified: null, sample: null,
};

interface WizardInternals {
  channel: WritableSignal<CampaignChannel>;
  name: WritableSignal<string>;
  scheduledAt: WritableSignal<string>;
  confirmed: WritableSignal<boolean>;
  goToReview(): Promise<void>;
  confirmAndSend(): Promise<void>;
}

describe('CampaignWizardModalComponent — tarjeta de fidelidad (QUI-1492)', () => {
  let api: jasmine.SpyObj<CrmSegmentsService>;
  let fixture: ComponentFixture<CampaignWizardModalComponent>;
  const wizard = () => fixture.componentInstance as unknown as WizardInternals;
  const element = () => fixture.nativeElement as HTMLElement;
  const text = () => element().textContent?.replace(/\s+/g, ' ') ?? '';
  const settle = async () => {
    for (let i = 0; i < 2; i += 1) {
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve));
    }
    fixture.detectChanges();
  };
  const channels = () =>
    Array.from(element().querySelectorAll('[aria-label="Canal"] [role="radio"]')).map((item) => item.textContent?.trim());

  const open = async (loyalty: boolean) => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', [
      'activeCoupons', 'campaignSendWindow', 'createCampaign', 'createSegment', 'sendCampaign', 'emailTemplates', 'estimateCampaign', 'previewSegment',
    ]);
    api.activeCoupons.and.returnValue(of([]));
    api.emailTemplates.and.returnValue(of([]));
    api.campaignSendWindow.and.returnValue(of({ allowed: true, reason: null, send_at: '2026-10-27T15:00:00Z' }));
    api.previewSegment.and.returnValue(of({ count: 2, sample: [], filter: { op: 'and', rules: [] } } satisfies SegmentPreview));
    api.createSegment.and.returnValue(of({ id: 9, name: 'Tarjeta: les falta 1 sello' } as CrmSegment));
    api.estimateCampaign.and.returnValue(of(ESTIMATE));
    await TestBed.configureTestingModule({
      imports: [CampaignWizardModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: AccessGateService, useValue: { loyaltyAvailable: signal(loyalty) } },
        { provide: WhatsappTemplatesService, useValue: { list: () => of([]), sync: () => of({ created: 0, updated: 0 }) } },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
        { provide: MenuFilterService, useValue: { isPanelPathVisible: () => true } },
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null } },
        { provide: CurrencyFormatService, useValue: { format: (amount: number) => `$${amount}` } },
        { provide: CrmSegmentsService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CampaignWizardModalComponent);
    fixture.componentRef.setInput('segment', { id: 4, name: 'VIP' } as CrmSegment);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
  };

  it('apagada: los tres canales de siempre y nada de la tarjeta', async () => {
    await open(false);
    expect(channels()).toEqual(['WhatsApp', 'SMS', 'Correo']);
    expect(text()).not.toMatch(/fidelidad|sello/i);
    expect(api.previewSegment).not.toHaveBeenCalled();
  });

  it('encendida: a quién con un toque, premio adelantado con su aviso, y el costo de los premios antes de confirmar', async () => {
    await open(true);
    expect(channels()).toContain('Tarjeta de fidelidad');
    wizard().channel.set('loyalty_card');
    wizard().name.set('Vuelve');
    await settle();
    expect(text()).toContain('en iPhone no suena');
    expect(text()).not.toMatch(/apple/i);

    const chip = element().querySelector<HTMLButtonElement>('[data-testid="campaign-loyalty-audience"]')!;
    expect(chip.textContent).toContain('Les falta 1 sello · 2');
    chip.click();
    await settle();
    expect(api.createSegment).toHaveBeenCalledTimes(1);

    element().querySelectorAll<HTMLInputElement>('input[name="campaign-loyalty-benefit"]')[1].click();
    await settle();
    expect(element().querySelector('[data-testid="campaign-loyalty-reset"]')?.textContent).toContain('vuelve a 0 sellos');

    await wizard().goToReview();
    await settle();
    expect(api.estimateCampaign).toHaveBeenCalledWith({
      segment_id: 9,
      channel: 'loyalty_card',
      body: 'Te adelantamos tu premio: ya lo puedes reclamar con tu tarjeta.',
      loyalty_benefit: { kind: 'early_reward' },
    });
    expect(element().querySelector('[data-testid="campaign-prize-cost"]')?.textContent).toContain('$10000');
    expect(element().querySelector('[data-testid="campaign-card-reset"]')).not.toBeNull();
    expect(text()).toContain('El beneficio queda en la tarjeta apenas confirmes');
    expect(text()).not.toContain('Se dieron de baja');
    expect(element().querySelector('[data-testid="campaign-coupon-short"]')).toBeNull();
  });

  it('estima para la fecha escogida y envía lo que se confirmó: personas y costo de los premios', async () => {
    await open(true);
    api.createCampaign.and.returnValue(of({ id: 30, estimate: ESTIMATE } as CrmCampaignWithEstimate));
    api.sendCampaign.and.returnValue(of({ id: 30, status: 'scheduled', scheduled_at: null } as CrmCampaignDetail));
    wizard().channel.set('loyalty_card');
    wizard().name.set('Vuelve');
    const date = toLocalInput(new Date(Date.now() + 8 * 86_400_000).toISOString());
    wizard().scheduledAt.set(date);
    await settle();
    element().querySelector<HTMLButtonElement>('[data-testid="campaign-loyalty-audience"]')!.click();
    await settle();
    await wizard().goToReview();
    expect(api.estimateCampaign).toHaveBeenCalledWith(jasmine.objectContaining({ scheduled_at: fromLocalInput(date) }));
    wizard().confirmed.set(true);
    await wizard().confirmAndSend();
    expect(api.sendCampaign).toHaveBeenCalledOnceWith(30, 0, { recipients: 2, prize_cost: 10000 });
  });

  it('dice cuándo el cupón no alcanza para todos', async () => {
    await open(true);
    api.estimateCampaign.and.returnValue(
      of({ ...ESTIMATE, prize_cost: { amount: 3000, currency: 'COP', basis: 'value', uses_left: 1 } }),
    );
    wizard().channel.set('loyalty_card');
    wizard().name.set('Vuelve');
    await settle();
    element().querySelector<HTMLButtonElement>('[data-testid="campaign-loyalty-audience"]')!.click();
    await settle();
    await wizard().goToReview();
    await settle();
    expect(text()).toContain('Al cupón le queda 1 uso y lo reciben 2 personas');
  });
});
