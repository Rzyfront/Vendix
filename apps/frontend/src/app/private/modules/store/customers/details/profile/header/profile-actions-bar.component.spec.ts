import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmInboxService } from '../../../crm/inbox/crm-inbox.service';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileActionsComponent } from './profile-actions-bar.component';

type ActionsState = {
  openNote(mode: 'note' | 'activity'): void;
  noteMode: () => string;
  noteOpen: () => boolean;
  goToPos(kind: 'order' | 'quotation' | 'booking'): void;
  openPaymentLink(): Promise<void>;
  linkOpen: () => boolean;
  hasPhone: () => boolean;
  hasEmail: () => boolean;
};

/** QUI-1219 S2 · Quick actions: POS shortcuts carry the customer; payment link opens the conversation first. */
describe('CustomerProfileActionsComponent', () => {
  function setup(customer: Record<string, unknown> = { email: 'a@x.co', phone: '3001112233' }) {
    const router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
    const toast = { info: jasmine.createSpy('info'), error: jasmine.createSpy('error') };
    const crm = { openConversation: jasmine.createSpy('openConversation').and.returnValue(of({ id: 9 })) };
    const inbox = { get: jasmine.createSpy('get').and.returnValue(of({ id: 9 })) };
    const store = {
      customerId: signal(5),
      customer: signal(customer),
      canUpdate: signal(true),
      canMessage: signal(true),
      canManageTasks: signal(true),
      formCustomer: signal({ id: 5, first_name: 'Ana', last_name: null }),
    };
    TestBed.configureTestingModule({
      imports: [CustomerProfileActionsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        { provide: Router, useValue: router },
        { provide: ToastService, useValue: toast },
        { provide: CrmService, useValue: crm },
        { provide: CrmInboxService, useValue: inbox },
      ],
    });
    TestBed.overrideComponent(CustomerProfileActionsComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(CustomerProfileActionsComponent);
    return { router, toast, crm, inbox, state: fixture.componentInstance as unknown as ActionsState };
  }

  it('opens the note modal in note or activity mode', () => {
    const { state } = setup();
    state.openNote('activity');
    expect(state.noteMode()).toBe('activity');
    expect(state.noteOpen()).toBeTrue();
  });

  it('order and quotation open the POS with the customer', () => {
    const { router, state } = setup();
    state.goToPos('order');
    state.goToPos('quotation');
    expect(router.navigate.calls.allArgs()).toEqual([
      [['/admin/pos'], { queryParams: { customer: 5 } }],
      [['/admin/pos'], { queryParams: { mode: 'quotation', customer: 5 } }],
    ]);
  });

  it('booking opens the POS and tells the person to add the service', () => {
    const { router, toast, state } = setup();
    state.goToPos('booking');
    expect(toast.info).toHaveBeenCalledOnceWith('Agrega el servicio para agendar la reserva.');
    expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/pos'], { queryParams: { customer: 5 } });
  });

  it('payment link opens the WhatsApp conversation before the modal', async () => {
    const { crm, inbox, state } = setup();
    await state.openPaymentLink();
    expect(crm.openConversation).toHaveBeenCalledOnceWith(5);
    expect(inbox.get).toHaveBeenCalledOnceWith(9);
    expect(state.linkOpen()).toBeTrue();
  });

  it('knows when the customer has no phone or email', () => {
    const { state } = setup({ email: null, phone: null });
    expect(state.hasPhone()).toBeFalse();
    expect(state.hasEmail()).toBeFalse();
  });
});
