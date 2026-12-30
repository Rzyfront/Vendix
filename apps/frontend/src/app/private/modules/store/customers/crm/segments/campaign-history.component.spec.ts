import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignHistoryQuery, CrmCampaign, CrmSegment } from '../shared/crm-segments.interface';
import { CampaignHistoryComponent } from './campaign-history.component';

const send = (overrides: Partial<CrmCampaign> = {}): CrmCampaign =>
  ({
    id: 30,
    name: 'Octubre',
    channel: 'whatsapp',
    status: 'sent',
    started_at: '2026-12-01T10:00:00Z',
    scheduled_at: null,
    created_at: '2026-12-01T09:00:00Z',
    recipients_total: 10,
    recipients_sent: 8,
    recipients_delivered: 6,
    recipients_read: 4,
    recipients_failed: 2,
    recipients_pending: 0,
    segments: [{ id: 4, name: 'VIP' }],
    sent_by: { id: 5, name: 'Laura Mesa', via: null },
    cost: 0.2,
    cost_is_estimated: true,
    ...overrides,
  }) as CrmCampaign;

interface Internals {
  setChannel(value: string): void;
  setStatus(value: string): void;
  setSearch(value: string): void;
  clearFilters(): void;
}

/** QUI-1482 · «Historial de envíos». */
describe('CampaignHistoryComponent', () => {
  let fixture: ComponentFixture<CampaignHistoryComponent>;
  let api: jasmine.SpyObj<CrmSegmentsService>;
  const host = () => fixture.nativeElement as HTMLElement;
  const internals = () => fixture.componentInstance as unknown as Internals;
  const asked = (): CampaignHistoryQuery => api.campaignHistory.calls.mostRecent().args[0];

  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const open = async (rows: CrmCampaign[], segmentId: number | null = null) => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['campaignHistory']);
    api.campaignHistory.and.returnValue(of({ data: rows, total: rows.length, page: 1, totalPages: 1 }));
    await TestBed.configureTestingModule({
      imports: [CampaignHistoryComponent],
      providers: [
        { provide: AccessGateService, useValue: { loyaltyAvailable: signal(false) } },
        provideZonelessChangeDetection(),
        { provide: CrmSegmentsService, useValue: api },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CampaignHistoryComponent);
    fixture.componentRef.setInput('segments', [{ id: 4, name: 'VIP' } as CrmSegment]);
    fixture.componentRef.setInput('segmentId', segmentId);
    await settle();
  };

  it('each send shows who sent it, to whom, its results and its cost, and opens', async () => {
    await open([send()]);
    const row = host().querySelector<HTMLButtonElement>('[data-testid="history-row"]')!;
    const text = row.textContent!.replace(/\s+/g, ' ');
    for (const part of [
      'Octubre',
      'WhatsApp',
      'Envió: Laura Mesa',
      'VIP',
      '8 enviados',
      '6 entregados',
      '4 leídos',
      '2 fallidos',
      'costo estimado',
    ]) {
      expect(text).withContext(part).toContain(part);
    }
    const opened: number[] = [];
    fixture.componentInstance.opened.subscribe((id) => opened.push(id));
    row.click();
    expect(opened).toEqual([30]);
  });

  it('a scheduled send says when it goes out and who scheduled it, without zeros', async () => {
    await open([send({ status: 'scheduled', started_at: null, scheduled_at: '2026-12-30T15:00:00Z' })]);
    const text = host().querySelector('[data-testid="history-row"]')!.textContent!;
    expect(text).toContain('Sale el');
    expect(text).toContain('Programó: Laura Mesa');
    expect(text).not.toContain('enviados');
  });

  it('search, channel, state and segment go to the server; clearing them asks for everything', async () => {
    await open([send()], 4);
    expect(asked().segment_id).toBe(4);
    internals().setSearch(' ana ');
    internals().setChannel('sms');
    internals().setStatus('failed');
    await settle();
    expect(asked()).toEqual(
      jasmine.objectContaining({ search: 'ana', channel: 'sms', status: 'failed', segment_id: 4, page: 1 }),
    );
    internals().clearFilters();
    await settle();
    expect(asked()).toEqual(jasmine.objectContaining({ search: '', channel: '', status: '', segment_id: null }));
  });

  it('clearing the filters empties the search box, and the same text can be searched again', async () => {
    await open([send()]);
    const box = host().querySelector<HTMLInputElement>('app-inputsearch input')!;
    const debounce = () => new Promise((resolve) => setTimeout(resolve, 350));
    const type = async (text: string) => {
      box.value = text;
      box.dispatchEvent(new Event('input'));
      await debounce();
      await settle();
    };
    await type('Juan');
    expect(asked().search).toBe('Juan');
    internals().clearFilters();
    await settle();
    expect(box.value).toBe('');
    expect(asked().search).toBe('');
    await debounce();
    await type('Juan');
    expect(asked().search).toBe('Juan');
  });

  it('without results it tells a filter apart from an empty history', async () => {
    await open([]);
    expect(host().textContent).toContain('Aún no hay envíos');
    internals().setChannel('sms');
    await settle();
    expect(host().textContent).toContain('Sin resultados');
  });
});
