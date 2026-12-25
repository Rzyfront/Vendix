import { Signal, WritableSignal, provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../../shared/components';
import { DEFAULT_READING_PREFERENCES, panelReading } from '../../../../../../shared/utils/panel-reading.util';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignRecipient, CrmCampaignDetail } from '../shared/crm-segments.interface';
import { CampaignDetailModalComponent } from './campaign-detail-modal.component';

const campaign = (overrides: Partial<CrmCampaignDetail> = {}): CrmCampaignDetail => ({
  id: 30,
  name: 'Octubre',
  channel: 'email',
  segment_id: 4,
  template_name: null,
  template_language: null,
  template_variables: null,
  body: 'Plantilla Bienvenida',
  subject: 'Hola',
  status: 'sent',
  scheduled_at: null,
  started_at: '2026-12-01T10:00:00Z',
  finished_at: '2026-12-01T10:05:00Z',
  recipients_total: 10,
  recipients_sent: 8,
  recipients_failed: 2,
  estimated_cost: 0.01,
  created_at: '2026-12-01T09:00:00Z',
  updated_at: '2026-12-01T10:05:00Z',
  segment: { id: 4, name: 'VIP' },
  is_prepared: false,
  launched_from_id: null,
  launched_from: null,
  segment_ids: [4],
  segments: [{ id: 4, name: 'VIP' }],
  launches: [],
  email_template_id: 8,
  email_template_name: 'Bienvenida',
  metrics: {
    queued: 0,
    sent: 8,
    delivered: 6,
    read: 4,
    replied: 3,
    failed: 2,
    opted_out: 1,
    failed_by_reason: {},
  },
  ...overrides,
});

interface DetailInternals {
  metrics: Signal<{ label: string; value: number | string }[]>;
  campaign: WritableSignal<CrmCampaignDetail | null>;
}

describe('CampaignDetailModalComponent — email metrics (QUI-1131)', () => {
  let fixture: ComponentFixture<CampaignDetailModalComponent>;
  let api: jasmine.SpyObj<CrmSegmentsService>;

  const open = async (detail: CrmCampaignDetail, rows: CampaignRecipient[] = []) => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['campaign', 'campaignRecipients']);
    api.campaign.and.returnValue(of(detail));
    api.campaignRecipients.and.returnValue(of({ data: rows, total: rows.length, page: 1, totalPages: 1 }));
    await TestBed.configureTestingModule({
      imports: [CampaignDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null } },
        { provide: CrmSegmentsService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CampaignDetailModalComponent);
    fixture.componentRef.setInput('campaignId', 30);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  };
  const metrics = () =>
    Object.fromEntries(
      (fixture.componentInstance as unknown as DetailInternals).metrics().map((m) => [m.label, m.value]),
    );

  it('shows the template, sent, failed, opens with their rate and unsubscribes of an email campaign', async () => {
    await open(campaign());
    expect(metrics()).toEqual(
      jasmine.objectContaining({ Enviados: 8, Fallidos: 2, Aperturas: '4 (50 %)', Bajas: 1 }),
    );
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Plantilla: Bienvenida');
    expect(text).toContain('aproximadas');
  });

  it('QUI-1395 · asks for the recipients per page the person chose', async () => {
    panelReading.set({ ...DEFAULT_READING_PREFERENCES, page_size: 50 });
    try {
      await open(campaign());
      expect(api.campaignRecipients.calls.mostRecent().args[1].limit).toBe(50);
    } finally {
      panelReading.set(DEFAULT_READING_PREFERENCES);
    }
  });

  it('keeps «Leídos» for the other channels', async () => {
    await open(campaign({ channel: 'sms', email_template_id: null, email_template_name: null }));
    expect(metrics()['Leídos']).toBe(4);
    expect(metrics()['Respondidos']).toBe(3);
    expect(metrics()['Aperturas']).toBeUndefined();
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('aproximadas');
  });

  it('QUI-1198 r5 H1: a bounced recipient reads «Rebotado» and counts as failed', async () => {
    const bounced: CampaignRecipient = {
      id: 1,
      status: 'bounced',
      error_code: 'bounce_no_email',
      sent_at: '2026-12-01T10:01:00Z',
      delivered_at: null,
      read_at: null,
      failed_at: null,
      cost_amount: null,
      conversation_id: 9,
      customer: { id: 3, first_name: 'Ana', last_name: 'Ruiz' },
      address: 'a***@correo.co',
    };
    await open(
      campaign({
        metrics: {
          queued: 0,
          sent: 7,
          delivered: 6,
          read: 4,
          failed: 3,
          bounced: 1,
          opted_out: 0,
          failed_by_reason: { bounce_no_email: 1 },
        },
      }),
      [bounced],
    );
    expect(metrics()).toEqual(jasmine.objectContaining({ Enviados: 7, Fallidos: 3 }));
    const host = fixture.nativeElement as HTMLElement;
    const badge = Array.from(host.querySelectorAll('app-badge')).find((b) =>
      b.textContent?.includes('Rebotado'),
    );
    expect(badge).toBeDefined();
    const filter = Array.from(host.querySelectorAll('option')).map((o) => o.value);
    expect(filter).toContain('bounced');
  });
});
