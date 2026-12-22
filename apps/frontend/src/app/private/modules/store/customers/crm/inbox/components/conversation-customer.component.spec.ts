import { Component, input, output, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import type { AddressPayload } from '../../../../../../../shared/components';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import type { CreateCustomerRequest } from '../../../models/customer.model';
import { CustomersService } from '../../../services/customers.service';
import { CrmContactMatch, CrmConversation, CrmCustomerDetection } from '../crm-inbox.interface';
import { CrmInboxService } from '../crm-inbox.service';
import { ConversationCustomerComponent } from './conversation-customer.component';

/** The canonical form has its own spec: here only what it is given and emits. */
@Component({ selector: 'app-customer-modal', standalone: true, template: '' })
class CustomerModalStub {
  readonly isOpen = input(false);
  readonly customer = input<unknown>(null);
  readonly nameOnlyRequired = input(false);
  readonly initialValues = input<Partial<CreateCustomerRequest> | null>(null);
  readonly loading = input(false);
  readonly isOpenChange = output<boolean>();
  readonly closed = output<void>();
  readonly save = output<CreateCustomerRequest>();
  readonly addressData = output<AddressPayload>();
}

/** QUI-1256: the customer of a conversation, found, created or chosen. */
describe('ConversationCustomerComponent', () => {
  const base: CrmConversation = {
    id: 2,
    channel: 'whatsapp',
    contact_address: '+573005551234',
    contact_name: 'Laura Gómez',
    status: 'open',
    customer: null,
    assigned_user: null,
    social_channel_id: null,
    unread_count: 0,
    last_message_at: null,
    last_inbound_at: null,
    snoozed_until: null,
    closed_at: null,
    created_at: '2026-12-15T15:00:00.000Z',
    window_open: true,
    window_expires_at: null,
  };
  const laura = { id: 90, first_name: 'Laura', last_name: 'Gómez' };
  const linked: CrmConversation = { ...base, customer: laura };
  const match = (id: number, first_name: string): CrmContactMatch => ({
    id,
    first_name,
    last_name: 'Pérez',
    legal_name: null,
    email: `${first_name.toLowerCase()}@correo.co`,
    phone: '3005551234',
    document_number: `10${id}`,
  });
  const form = { first_name: 'Laura', last_name: 'Gómez', phone: '+573005551234' } as CreateCustomerRequest;
  const apiError = (status: number, error_code: string, message: string, details: unknown = null) =>
    throwError(() => ({ status, error: { error_code, message, details } }));

  let fixture: ComponentFixture<ConversationCustomerComponent>;
  let host: HTMLElement;
  let inbox: Record<'detectCustomer' | 'createCustomer' | 'linkCustomer' | 'get', jasmine.Spy>;
  let customers: { createCustomerAddress: jasmine.Spy };
  let toast: Record<'success' | 'error' | 'info', jasmine.Spy>;
  let changed: CrmConversation[];

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function render(
    options: {
      conversation?: CrmConversation;
      canLink?: boolean;
      canCreate?: boolean;
      matches?: CrmContactMatch[];
    } = {},
  ): Promise<void> {
    const conversation = options.conversation ?? base;
    inbox = {
      detectCustomer: jasmine
        .createSpy('detectCustomer')
        .and.returnValue(of({ conversation, matches: options.matches ?? [] })),
      createCustomer: jasmine.createSpy('createCustomer').and.returnValue(of(linked)),
      linkCustomer: jasmine.createSpy('linkCustomer').and.returnValue(of(linked)),
      get: jasmine.createSpy('get').and.returnValue(of(linked)),
    };
    customers = {
      createCustomerAddress: jasmine.createSpy('createCustomerAddress').and.returnValue(of({ id: 1 })),
    };
    toast = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
    };
    TestBed.configureTestingModule({
      imports: [ConversationCustomerComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmInboxService, useValue: inbox },
        { provide: CustomersService, useValue: customers },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.overrideComponent(ConversationCustomerComponent, {
      remove: { imports: [CustomerModalComponent] },
      add: { imports: [CustomerModalStub] },
    });
    await TestBed.compileComponents();
    fixture = TestBed.createComponent(ConversationCustomerComponent);
    fixture.componentRef.setInput('conversation', conversation);
    fixture.componentRef.setInput('canLink', options.canLink ?? true);
    fixture.componentRef.setInput('canCreate', options.canCreate ?? true);
    changed = [];
    fixture.componentInstance.changed.subscribe((value) => changed.push(value));
    host = fixture.nativeElement as HTMLElement;
    await settle();
  }

  const notice = () => host.querySelector('[data-testid="customer-notice"]');
  const action = () =>
    host.querySelector('[data-testid="customer-notice-action"]') as HTMLButtonElement;
  const formModal = () =>
    fixture.debugElement.query(By.directive(CustomerModalStub))?.componentInstance as
      | CustomerModalStub
      | undefined;
  const options = () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-testid="contact-matches"] label'));
  const button = (label: string) =>
    Array.from(document.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === label,
    ) as HTMLButtonElement;

  async function openForm(): Promise<CustomerModalStub> {
    action().click();
    await settle();
    return formModal()!;
  }

  async function save(data: CreateCustomerRequest = form): Promise<void> {
    formModal()!.save.emit(data);
    await settle();
  }

  it('offers «Crear cliente» when the number belongs to nobody', async () => {
    await render();
    expect(inbox.detectCustomer).toHaveBeenCalledOnceWith(2);
    expect(notice()?.textContent).toContain('Este número no está en tus clientes.');
    expect(action().textContent?.trim()).toBe('Crear cliente');
    expect(changed).toEqual([]);
  });

  it('shows nothing without the permission to create customers', async () => {
    await render({ canCreate: false });
    expect(notice()).toBeNull();
  });

  it('shows nothing and asks nothing when the conversation has a customer', async () => {
    await render({ conversation: linked });
    expect(notice()).toBeNull();
    expect(inbox.detectCustomer).not.toHaveBeenCalled();
  });

  it('tells the page when the server links the conversation on opening it', async () => {
    const answer = new Subject<CrmCustomerDetection>();
    await render();
    inbox.detectCustomer.and.returnValue(answer);
    fixture.componentRef.setInput('conversation', { ...base, id: 3 });
    await settle();
    // Meanwhile it does not say that the number is unknown.
    expect(notice()).toBeNull();
    answer.next({ conversation: { ...linked, id: 3 }, matches: [] });
    answer.complete();
    await settle();
    expect(changed).toEqual([{ ...linked, id: 3 }]);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('ignores the answer of a conversation that is no longer open', async () => {
    const answer = new Subject<CrmCustomerDetection>();
    await render();
    inbox.detectCustomer.and.returnValues(answer, of({ conversation: base, matches: [] }));
    fixture.componentRef.setInput('conversation', { ...base, id: 3 });
    await settle();
    fixture.componentRef.setInput('conversation', { ...base, id: 4 });
    await settle();
    answer.next({ conversation: { ...base, id: 3 }, matches: [match(1, 'Ana'), match(2, 'Beto')] });
    await settle();
    expect(action().textContent?.trim()).toBe('Crear cliente');
  });

  it('keeps «Crear cliente» when looking for the customer fails', async () => {
    await render();
    inbox.detectCustomer.and.returnValue(throwError(() => new Error('network')));
    fixture.componentRef.setInput('conversation', { ...base, id: 3 });
    await settle();
    expect(action().textContent?.trim()).toBe('Crear cliente');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('opens the canonical form with the number and the name of the profile', async () => {
    await render();
    const modal = await openForm();
    expect(modal.nameOnlyRequired()).toBeTrue();
    expect(modal.isOpen()).toBeTrue();
    expect(modal.customer()).toBeNull();
    expect(modal.initialValues()).toEqual({
      phone: '+573005551234',
      first_name: 'Laura',
      last_name: 'Gómez',
    });
  });

  it('QUI-1257: who hides the number is offered by the WhatsApp user', async () => {
    await render({
      conversation: {
        ...base,
        contact_address: 'CO.13491208655302741918',
        contact_hidden_phone: true,
        contact_username: 'laura.g',
      },
    });
    expect(host.textContent).toContain('Este usuario de WhatsApp no está en tus clientes.');
    const modal = await openForm();
    expect(modal.initialValues()).toEqual({
      whatsapp_username: 'laura.g',
      first_name: 'Laura',
      last_name: 'Gómez',
    });
  });

  it('in an email conversation the form carries the email', async () => {
    await render({
      conversation: { ...base, channel: 'email', contact_address: 'ana@correo.co', contact_name: null },
    });
    expect(notice()?.textContent).toContain('Este correo no está en tus clientes.');
    expect((await openForm()).initialValues()).toEqual({ email: 'ana@correo.co' });
  });

  it('saving creates the customer, links the conversation and closes the form', async () => {
    await render();
    await openForm();
    await save();
    expect(inbox.createCustomer).toHaveBeenCalledOnceWith(2, form);
    expect(changed).toEqual([linked]);
    expect(toast.success).toHaveBeenCalledWith('Cliente creado y vinculado a la conversación');
    expect(formModal()!.isOpen()).toBeFalse();
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
  });

  it('saves the address of the form on the new customer', async () => {
    await render();
    const modal = await openForm();
    modal.addressData.emit({
      address_line1: 'Calle 1',
      city: 'Medellín',
      state_province: 'Antioquia',
      country_code: 'CO',
      municipality_code: '05001',
    } as AddressPayload);
    await save();
    expect(customers.createCustomerAddress).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({
        customer_id: 90,
        address_line_1: 'Calle 1',
        city: 'Medellín',
        municipality_code: '05001',
      }),
    );
  });

  it('a customer that already exists is offered to link, never created again', async () => {
    await render();
    await openForm();
    inbox.createCustomer.and.returnValue(
      apiError(409, 'CRM_INBOX_007', 'Ya existe un cliente con estos datos en tu tienda.', {
        matches: [match(7, 'Laura')],
      }),
    );
    await save();
    expect(document.body.textContent).toContain('Este cliente ya existe');
    expect(options().length).toBe(1);
    expect(formModal()!.isOpen()).toBeTrue();
    expect(changed).toEqual([]);

    button('Vincular al existente').click();
    await settle();
    expect(inbox.linkCustomer).toHaveBeenCalledOnceWith(2, 7);
    expect(changed).toEqual([linked]);
    expect(toast.success).toHaveBeenCalledWith('Conversación vinculada a Laura Gómez');
    expect(formModal()!.isOpen()).toBeFalse();
    expect(options().length).toBe(0);
  });

  it('any other error is said and the form stays open with what was typed', async () => {
    await render();
    await openForm();
    const message = 'El correo o el documento ya está registrado en otra tienda de tu organización.';
    inbox.createCustomer.and.returnValue(apiError(409, 'CRM_INBOX_008', message));
    await save();
    expect(toast.error).toHaveBeenCalledWith(message);
    expect(formModal()!.isOpen()).toBeTrue();
    expect(changed).toEqual([]);
  });

  it('if somebody linked it first, it says so and shows that customer', async () => {
    await render();
    await openForm();
    const message = 'Esta conversación ya está vinculada a otro cliente.';
    inbox.createCustomer.and.returnValue(apiError(409, 'CRM_INBOX_006', message));
    await save();
    expect(toast.error).toHaveBeenCalledWith(message);
    expect(inbox.get).toHaveBeenCalledOnceWith(2);
    expect(changed).toEqual([linked]);
    expect(formModal()!.isOpen()).toBeFalse();
  });

  it('a second click while saving creates only one customer', async () => {
    await render();
    await openForm();
    const answer = new Subject<CrmConversation>();
    inbox.createCustomer.and.returnValue(answer);
    await save();
    await save();
    expect(inbox.createCustomer).toHaveBeenCalledTimes(1);
    expect(formModal()!.loading()).toBeTrue();
    answer.next(linked);
    answer.complete();
    await settle();
    expect(formModal()!.isOpen()).toBeFalse();
  });

  it('closes the form when the customer arrives from elsewhere, in real time', async () => {
    await render();
    await openForm();
    fixture.componentRef.setInput('conversation', linked);
    await settle();
    expect(formModal()!.isOpen()).toBeFalse();
    expect(toast.info).toHaveBeenCalledWith('La conversación ya quedó vinculada a Laura Gómez.');
    expect(notice()).toBeNull();
  });

  it('a refresh of the chat does not change what the form was given', async () => {
    await render();
    const modal = await openForm();
    const given = modal.initialValues();
    fixture.componentRef.setInput('conversation', { ...base, unread_count: 3 });
    await settle();
    expect(modal.isOpen()).toBeTrue();
    expect(modal.initialValues()).toBe(given);
    expect(inbox.detectCustomer).toHaveBeenCalledTimes(1);
  });

  describe('when several customers have the number', () => {
    const matches = [match(1, 'Ana'), match(2, 'Beto')];

    it('links none and offers to choose', async () => {
      await render({ matches });
      expect(changed).toEqual([]);
      expect(notice()?.textContent).toContain('Varios clientes tienen este número.');
      action().click();
      await settle();
      expect(options().map((option) => option.textContent)).toEqual([
        jasmine.stringContaining('Ana Pérez'),
        jasmine.stringContaining('Beto Pérez'),
      ]);
      expect(button('Vincular').disabled).toBeTrue();

      (options()[1].querySelector('input') as HTMLInputElement).click();
      await settle();
      button('Vincular').click();
      await settle();
      expect(inbox.linkCustomer).toHaveBeenCalledOnceWith(2, 2);
      expect(changed).toEqual([linked]);
    });

    it('does not offer it to who cannot manage the inbox', async () => {
      await render({ matches, canLink: false, canCreate: false });
      expect(notice()).toBeNull();
    });

    it('a failed link is said and the choice stays open', async () => {
      await render({ matches });
      action().click();
      await settle();
      (options()[0].querySelector('input') as HTMLInputElement).click();
      await settle();
      inbox.linkCustomer.and.returnValue(apiError(404, 'CUST_FIND_001', 'Customer not found'));
      button('Vincular').click();
      await settle();
      expect(toast.error).toHaveBeenCalledWith('No se encontró el cliente');
      expect(options().length).toBe(2);
      expect(changed).toEqual([]);
    });
  });

  it('one customer with an email nobody verified is confirmed by a person', async () => {
    await render({
      conversation: { ...base, channel: 'email', contact_address: 'ana@correo.co' },
      matches: [match(1, 'Ana')],
    });
    expect(notice()?.textContent).toContain('Un cliente tiene este correo.');
    expect(action().textContent?.trim()).toBe('Vincular cliente');
    action().click();
    await settle();
    expect(document.body.textContent).toContain('Confirma si es quien escribe.');
    button('Vincular').click();
    await settle();
    expect(inbox.linkCustomer).toHaveBeenCalledOnceWith(2, 1);
  });
});
