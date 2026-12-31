import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DEFAULT_READING_PREFERENCES, panelReading } from '../../../../../../shared/utils/panel-reading.util';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment } from '../shared/crm-segments.interface';
import { CampaignDetailModalComponent } from './campaign-detail-modal.component';
import { CampaignWizardModalComponent } from './campaign-wizard-modal.component';
import { SegmentFormModalComponent } from './segment-form-modal.component';
import { SegmentMembersModalComponent } from './segment-members-modal.component';
import { SegmentNameModalComponent } from './segment-name-modal.component';
import { SegmentsComponent } from './segments.component';

const SEGMENT = { id: 7, name: 'VIP', is_dynamic: true, last_count: 3 } as CrmSegment;

describe('SegmentsComponent — row «⋯» menu (QUI-1289)', () => {
  let fixture: ComponentFixture<SegmentsComponent>;
  let api: jasmine.SpyObj<CrmSegmentsService>;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  const host = () => fixture.nativeElement as HTMLElement;

  beforeEach(async () => {
    params = new BehaviorSubject(convertToParamMap({}));
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['segments', 'campaigns', 'campaignHistory']);
    api.campaigns.and.returnValue(of({ data: [], total: 0, page: 1, totalPages: 1 }));
    api.campaignHistory.and.returnValue(of({ data: [], total: 0, page: 1, totalPages: 1 }));
    api.segments.and.returnValue(of([SEGMENT]));
    await TestBed.configureTestingModule({
      imports: [SegmentsComponent],
      providers: [
        { provide: AccessGateService, useValue: { loyaltyAvailable: signal(false) } },
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { queryParamMap: params, snapshot: { queryParamMap: params.value } } },
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CrmSegmentsService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
      ],
    })
      // The closed modals are out of scope here and pull the whole app store.
      .overrideComponent(SegmentsComponent, {
        remove: {
          imports: [
            CampaignDetailModalComponent,
            CampaignWizardModalComponent,
            SegmentFormModalComponent,
            SegmentMembersModalComponent,
            SegmentNameModalComponent,
          ],
        },
        add: { schemas: [NO_ERRORS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(SegmentsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  const trigger = () =>
    host().querySelector<HTMLButtonElement>('[data-testid="segment-actions"] button[aria-haspopup="menu"]')!;

  it('QUI-1395 · campaigns ask for the page size the person chose, 25 when none', async () => {
    await fixture.componentInstance.loadCampaigns(true);
    expect(api.campaigns.calls.mostRecent().args[0].limit).toBe(25);
    panelReading.set({ ...DEFAULT_READING_PREFERENCES, page_size: 50 });
    try {
      const other = TestBed.createComponent(SegmentsComponent).componentInstance;
      await other.loadCampaigns(true);
      expect(api.campaigns.calls.mostRecent().args[0].limit).toBe(50);
    } finally {
      panelReading.set(DEFAULT_READING_PREFERENCES);
    }
  });

  it('does not clip the menu: the list card lets it overflow', () => {
    const card = host().querySelector('app-card > div')!;
    expect(card.className).toContain('overflow-visible');
    expect(card.className).not.toContain('overflow-hidden');
  });

  it('the «⋯» trigger has a name and a tooltip, and opens Congelar, Duplicar and Eliminar', async () => {
    expect(trigger().textContent?.trim()).toBe('Más acciones de VIP');
    // The tooltip is portaled to <body>; find it by its text.
    const tips = Array.from(document.body.querySelectorAll('[role="tooltip"]')).map((t) => t.textContent ?? '');
    expect(trigger().closest('app-tooltip')).not.toBeNull();
    expect(tips.some((t) => t.includes('Más acciones: congelar, duplicar o eliminar'))).toBeTrue();

    trigger().click();
    fixture.detectChanges();
    await fixture.whenStable();
    const items = Array.from(host().querySelectorAll('[role="menuitem"]')).map((i) => i.textContent ?? '');
    expect(items.length).toBe(3);
    expect(items[0]).toContain('Congelar');
    expect(items[1]).toContain('Duplicar');
    expect(items[2]).toContain('Eliminar');
  });

  it('QUI-1482 · «Campañas» lists only what can still be sent; the sends are in the history', async () => {
    await fixture.componentInstance.loadCampaigns(true);
    expect(api.campaigns.calls.mostRecent().args[0].kind).toBe('saved');
  });

  it('QUI-1482 · the notice of a finished send opens its result over the history', async () => {
    params.next(convertToParamMap({ envio: '30' }));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host().querySelector('app-crm-campaign-history')).not.toBeNull();
    const modal = host().querySelector('app-crm-campaign-detail-modal') as HTMLElement & {
      isOpen: boolean;
      campaignId: number;
    };
    expect(modal.isOpen).toBeTrue();
    expect(modal.campaignId).toBe(30);
  });

  it('QUI-1482 · a segment opens the history filtered by it', async () => {
    fixture.componentInstance.openHistory(SEGMENT);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(api.campaignHistory.calls.mostRecent().args[0].segment_id).toBe(7);
  });
});
