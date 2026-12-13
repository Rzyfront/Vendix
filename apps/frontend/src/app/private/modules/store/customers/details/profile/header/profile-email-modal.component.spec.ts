import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmSegmentsService } from '../../../crm/shared/crm-segments.service';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileEmailModalComponent } from './profile-email-modal.component';

type EmailState = {
  templates: () => unknown[];
  canSend: () => boolean;
  emailOptedOut: () => boolean;
  selectedId: { set(v: number | null): void };
  load(): Promise<void>;
  send(): Promise<void>;
};

/** QUI-1219 S2 · «Correo»: sends a library template to the customer's email. */
describe('CustomerProfileEmailModalComponent', () => {
  function setup(consent: string = 'opted_in', email = 'ana@x.co') {
    const crm = { sendTemplateEmail: jasmine.createSpy('sendTemplateEmail').and.returnValue(of({ sent_to: email })) };
    const segments = {
      emailTemplates: jasmine
        .createSpy('emailTemplates')
        .and.returnValue(of([{ id: 3, name: 'Bienvenida', subject: 'Hola', is_active: true }])),
    };
    const toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    const store = {
      customerId: signal(5),
      customer: signal({ email }),
      profile: signal({ consents: { email: consent } }),
      afterInteraction: jasmine.createSpy('afterInteraction'),
    };
    TestBed.configureTestingModule({
      imports: [CustomerProfileEmailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        { provide: CrmService, useValue: crm },
        { provide: CrmSegmentsService, useValue: segments },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.overrideComponent(CustomerProfileEmailModalComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(CustomerProfileEmailModalComponent);
    return { fixture, crm, toast, store, state: fixture.componentInstance as unknown as EmailState };
  }

  it('loads the library templates', async () => {
    const { state } = setup();
    await state.load();
    expect(state.templates().length).toBe(1);
  });

  it('cannot send until a template is chosen', async () => {
    const { state } = setup();
    await state.load();
    expect(state.canSend()).toBeFalse();
    state.selectedId.set(3);
    expect(state.canSend()).toBeTrue();
  });

  it('sends the template (its own subject), toasts, refreshes and closes', async () => {
    const { fixture, crm, toast, store, state } = setup();
    fixture.componentRef.setInput('isOpen', true);
    await state.load();
    state.selectedId.set(3);
    await state.send();
    expect(crm.sendTemplateEmail).toHaveBeenCalledOnceWith(5, { email_template_id: 3 });
    expect(toast.success).toHaveBeenCalledOnceWith('Correo enviado a ana@x.co');
    expect(store.afterInteraction).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('flags a customer who opted out of email', () => {
    expect(setup('opted_out').state.emailOptedOut()).toBeTrue();
  });

  it('cannot send when the customer has no email', async () => {
    const { state } = setup('unknown', '');
    await state.load();
    state.selectedId.set(3);
    expect(state.canSend()).toBeFalse();
  });
});
