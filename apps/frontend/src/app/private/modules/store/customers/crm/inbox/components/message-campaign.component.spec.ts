import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { CrmMessageCampaign } from '../crm-inbox.interface';
import { MessageCampaignComponent } from './message-campaign.component';

/** QUI-1482 · who ran the campaign, inside the chat. */
describe('MessageCampaignComponent', () => {
  const render = (campaign: Partial<CrmMessageCampaign>, canSend = true): HTMLElement => {
    TestBed.configureTestingModule({
      imports: [MessageCampaignComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AuthFacade, useValue: { isOwner: () => false, hasPermission: () => canSend } },
      ],
    });
    const fixture = TestBed.createComponent(MessageCampaignComponent);
    fixture.componentRef.setInput('campaign', {
      id: 30,
      name: 'Octubre',
      scheduled: false,
      sent_by: { id: 5, name: 'Laura Mesa', via: null },
      ...campaign,
    });
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  it('names the campaign and who sent it, and links to its results', () => {
    const host = render({});
    expect(host.textContent).toContain('Campaña Octubre');
    expect(host.textContent).toContain('Enviada por Laura Mesa');
    expect(host.querySelector('a')!.getAttribute('href')).toBe('/admin/customers/segments?envio=30');
  });

  it('says who scheduled it, and when it was asked to Vex', () => {
    const host = render({ scheduled: true, sent_by: { id: 5, name: 'Laura Mesa', via: 'vex' } });
    expect(host.textContent).toContain('Programada por Vex, a nombre de Laura Mesa');
  });

  it('without permission to see campaigns there is no link; without a known person, only the campaign', () => {
    const host = render({ sent_by: null }, false);
    expect(host.querySelector('a')).toBeNull();
    expect(host.textContent).toContain('Campaña Octubre');
    expect(host.textContent).not.toContain('por');
  });
});
