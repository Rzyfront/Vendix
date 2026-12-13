import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CrmInboxService } from '../crm-inbox.service';
import { CrmConversation } from '../crm-inbox.interface';
import { PaymentLinkModalComponent } from './payment-link-modal.component';

type ModalState = {
  source: { set(v: 'amount' | 'order'): void };
  amount: { set(v: number | null): void };
  description: { set(v: string): void };
  orderId: { set(v: number | null): void };
  orders: () => { id: number }[];
  canSubmit: () => boolean;
  submit(): Promise<void>;
};

/**
 * QUI-1218 · Payment link modal: free amount or the balance of an order,
 * one client request id per opening. The template is stubbed: the logic is
 * what is pinned here.
 */
describe('PaymentLinkModalComponent', () => {
  function setup(customer: CrmConversation['customer'] = { id: 7, first_name: 'Ana', last_name: 'Pérez' } as CrmConversation['customer']) {
    const inbox = {
      sendPaymentLink: jasmine
        .createSpy('sendPaymentLink')
        .and.returnValue(of({ payment_request_id: 3, url: 'https://t/pagar/x', message: { id: 77 } })),
      payableOrders: jasmine
        .createSpy('payableOrders')
        .and.returnValue(of([{ id: 11, order_number: 'P-11', grand_total: 90000, remaining_balance: 40000 }])),
    };
    const toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    TestBed.configureTestingModule({
      imports: [PaymentLinkModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmInboxService, useValue: inbox },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.overrideComponent(PaymentLinkModalComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(PaymentLinkModalComponent);
    fixture.componentRef.setInput('conversation', { id: 5, customer } as CrmConversation);
    const sent = jasmine.createSpy('sent');
    fixture.componentInstance.sent.subscribe(sent);
    const state = fixture.componentInstance as unknown as ModalState;
    return { fixture, inbox, toast, sent, state };
  }

  async function open(fixture: ReturnType<typeof setup>['fixture']) {
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  it('sends a free amount with its concept and closes', async () => {
    const { fixture, inbox, toast, sent, state } = setup();
    await open(fixture);
    expect(state.canSubmit()).toBeFalse();

    state.amount.set(50000);
    state.description.set('  Anticipo ');
    expect(state.canSubmit()).toBeTrue();
    await state.submit();

    expect(inbox.sendPaymentLink).toHaveBeenCalledOnceWith(5, {
      amount: 50000,
      description: 'Anticipo',
      client_request_id: jasmine.any(String),
    });
    expect(toast.success).toHaveBeenCalledOnceWith('Link de pago enviado');
    expect(sent).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 77 }));
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('an amount of 0 cannot be sent', async () => {
    const { fixture, inbox, state } = setup();
    await open(fixture);
    state.amount.set(0);
    expect(state.canSubmit()).toBeFalse();
    await state.submit();
    expect(inbox.sendPaymentLink).not.toHaveBeenCalled();
  });

  it('from an order: loads the payable orders and sends the chosen one', async () => {
    const { fixture, inbox, state } = setup();
    await open(fixture);
    state.source.set('order');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(inbox.payableOrders).toHaveBeenCalledOnceWith(5);
    expect(state.orders().length).toBe(1);
    expect(state.canSubmit()).toBeFalse();

    state.orderId.set(11);
    expect(state.canSubmit()).toBeTrue();
    await state.submit();
    expect(inbox.sendPaymentLink).toHaveBeenCalledOnceWith(5, {
      order_id: 11,
      description: undefined,
      client_request_id: jasmine.any(String),
    });
  });

  it('a retry after an error reuses the request id; a new opening uses another', async () => {
    const { fixture, inbox, toast, state } = setup();
    await open(fixture);
    state.amount.set(1000);
    inbox.sendPaymentLink.and.returnValue(throwError(() => new Error('red')));
    await state.submit();
    expect(toast.error).toHaveBeenCalled();
    expect(fixture.componentInstance.isOpen()).toBeTrue();

    inbox.sendPaymentLink.and.returnValue(of({ payment_request_id: 3, url: 'u', message: { id: 1 } }));
    await state.submit();
    const [first, second] = inbox.sendPaymentLink.calls.allArgs().map((args) => args[1].client_request_id);
    expect(second).toBe(first);

    fixture.componentInstance.isOpen.set(false);
    fixture.detectChanges();
    await open(fixture);
    state.amount.set(1000);
    await state.submit();
    expect(inbox.sendPaymentLink.calls.mostRecent().args[1].client_request_id).not.toBe(first);
  });
});
