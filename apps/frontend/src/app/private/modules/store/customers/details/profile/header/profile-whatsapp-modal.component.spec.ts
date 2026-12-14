import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmInboxService } from '../../../crm/inbox/crm-inbox.service';
import type { CrmConversation } from '../../../crm/inbox/crm-inbox.interface';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileWhatsappModalComponent } from './profile-whatsapp-modal.component';
import { openCustomerConversation } from './open-customer-conversation';

type WhatsappState = {
  conversation: () => CrmConversation | null;
  error: () => string | null;
  canReply: () => boolean;
  windowLine: () => string;
  open(): Promise<void>;
  onSent(): Promise<void>;
};

const conversation = (windowOpen: boolean): CrmConversation =>
  ({ id: 9, window_open: windowOpen, window_expires_at: null }) as CrmConversation;

/** QUI-1219 S2 · WhatsApp: opens the customer's conversation and states the 24 h window. */
describe('CustomerProfileWhatsappModalComponent', () => {
  function setup(opts: { windowOpen?: boolean; owner?: boolean; fail?: boolean } = {}) {
    const crm = {
      openConversation: jasmine
        .createSpy('openConversation')
        .and.returnValue(opts.fail ? throwError(() => new Error('boom')) : of({ id: 9 })),
    };
    const inbox = { get: jasmine.createSpy('get').and.returnValue(of(conversation(opts.windowOpen ?? true))) };
    const store = {
      customerId: signal(5),
      displayName: signal('Carla Ruiz'),
      canMessage: signal(opts.owner ?? true),
      afterInteraction: jasmine.createSpy('afterInteraction'),
    };
    TestBed.configureTestingModule({
      imports: [CustomerProfileWhatsappModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        { provide: CrmService, useValue: crm },
        { provide: CrmInboxService, useValue: inbox },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    TestBed.overrideComponent(CustomerProfileWhatsappModalComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(CustomerProfileWhatsappModalComponent);
    return { fixture, crm, inbox, store, state: fixture.componentInstance as unknown as WhatsappState };
  }

  it('opens the conversation of the customer and loads it complete', async () => {
    const { crm, inbox, state } = setup();
    await state.open();
    expect(crm.openConversation).toHaveBeenCalledOnceWith(5);
    expect(inbox.get).toHaveBeenCalledOnceWith(9);
    expect(state.conversation()?.id).toBe(9);
  });

  it('explains the window: free text inside, approved template outside', async () => {
    const inside = setup({ windowOpen: true });
    await inside.state.open();
    expect(inside.state.windowLine()).toContain('texto libre');
  });

  it('asks for an approved template when the window is closed', async () => {
    TestBed.resetTestingModule();
    const outside = setup({ windowOpen: false });
    await outside.state.open();
    expect(outside.state.windowLine()).toContain('plantilla aprobada');
  });

  it('shows the error inline when the conversation cannot be opened', async () => {
    const { state } = setup({ fail: true });
    await state.open();
    expect(state.error()).toBeTruthy();
    expect(state.conversation()).toBeNull();
  });

  it('refreshes the profile and the conversation after sending', async () => {
    const { inbox, store, state } = setup();
    await state.open();
    await state.onSent();
    expect(store.afterInteraction).toHaveBeenCalledTimes(1);
    expect(inbox.get).toHaveBeenCalledTimes(2);
  });

  it('cannot reply without the inbox manage permission (same rule as the store)', () => {
    const { state } = setup({ owner: false });
    expect(state.canReply()).toBeFalse();
  });

  it('openCustomerConversation chains open and get', async () => {
    const crm = { openConversation: () => of({ id: 4 }) };
    const inbox = { get: jasmine.createSpy('get').and.returnValue(of(conversation(true))) };
    await openCustomerConversation(crm, inbox, 1);
    expect(inbox.get).toHaveBeenCalledOnceWith(4);
  });

  it('r2 H9 · a late conversation of the previous customer is never mounted', async () => {
    const { crm, store, state } = setup();
    const pending = new Subject<{ id: number }>();
    crm.openConversation.and.returnValue(pending);
    const opening = state.open();
    store.customerId.set(6);
    pending.next({ id: 9 });
    pending.complete();
    await opening;
    expect(state.conversation()).toBeNull();
  });

  it('r2 H9 · switching customer with the modal open reopens it for the new one', async () => {
    const { fixture, crm, store, state } = setup();
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(crm.openConversation).toHaveBeenCalledOnceWith(5);
    store.customerId.set(6);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise<void>((resolve) => setTimeout(resolve));
    expect(crm.openConversation).toHaveBeenCalledWith(6);
    expect(crm.openConversation).toHaveBeenCalledTimes(2);
    expect(state.conversation()?.id).toBe(9);
  });
});

