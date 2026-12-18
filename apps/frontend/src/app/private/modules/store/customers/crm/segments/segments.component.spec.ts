import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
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
  const host = () => fixture.nativeElement as HTMLElement;

  beforeEach(async () => {
    const api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['segments']);
    api.segments.and.returnValue(of([SEGMENT]));
    await TestBed.configureTestingModule({
      imports: [SegmentsComponent],
      providers: [
        provideZonelessChangeDetection(),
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
});
