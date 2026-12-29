import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CustomerCampaignMessage } from '../../../crm/shared/crm-segments.interface';
import { CrmSegmentsService } from '../../../crm/shared/crm-segments.service';
import { CustomerProfileCampaignsComponent } from './profile-campaigns.component';

const ROW: CustomerCampaignMessage = {
  id: 1,
  status: 'read',
  channel: 'whatsapp',
  created_at: '2026-12-01T10:00:00Z',
  sent_at: '2026-12-01T10:00:00Z',
  delivered_at: null,
  read_at: null,
  failed_at: null,
  failure_reason: null,
  conversation_id: null,
  campaign: { id: 30, name: 'Octubre' },
};

/** QUI-1482 · campaigns a customer received, in their profile. */
describe('CustomerProfileCampaignsComponent', () => {
  let api: jasmine.SpyObj<CrmSegmentsService>;

  const render = (rows: CustomerCampaignMessage[], canSend = true): HTMLElement => {
    api = jasmine.createSpyObj<CrmSegmentsService>('CrmSegmentsService', ['customerCampaigns']);
    api.customerCampaigns.and.returnValue(of({ data: rows, total: rows.length, page: 1, totalPages: 1 }));
    TestBed.configureTestingModule({
      imports: [CustomerProfileCampaignsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CrmSegmentsService, useValue: api },
        { provide: AuthFacade, useValue: { isOwner: () => false, hasPermission: () => canSend } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    const fixture: ComponentFixture<CustomerProfileCampaignsComponent> = TestBed.createComponent(
      CustomerProfileCampaignsComponent,
    );
    fixture.componentRef.setInput('customerId', 7);
    fixture.detectChanges();
    TestBed.tick();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  it('links each campaign to its results; the chat only when it can be opened', () => {
    const host = render([ROW, { ...ROW, id: 2, conversation_id: 9 }]);
    expect(api.customerCampaigns.calls.mostRecent().args[0]).toBe(7);
    expect(host.querySelector('a[href="/admin/customers/segments?envio=30"]')?.textContent).toContain('Octubre');
    expect(host.querySelectorAll('a[href="/admin/customers/inbox?c=9"]').length).toBe(1);
    expect(host.querySelectorAll('a[href*="inbox"]').length).toBe(1);
  });

  it('shows nothing without campaigns, and does not even ask without the permission', () => {
    expect(render([]).textContent?.trim()).toBe('');
    TestBed.resetTestingModule();
    expect(render([ROW], false).textContent?.trim()).toBe('');
    expect(api.customerCampaigns).not.toHaveBeenCalled();
  });
});
