import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, Subject } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmInboxService } from '../../../crm/inbox/crm-inbox.service';
import { PaymentLinkModalComponent } from '../../../crm/inbox/components/payment-link-modal.component';
import { TaskFormModalComponent } from '../../../crm/shared/task-form-modal.component';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileActionsComponent } from './profile-actions-bar.component';
import { CustomerProfileEmailModalComponent } from './profile-email-modal.component';
import { CustomerProfileNoteModalComponent } from './profile-note-modal.component';
import { CustomerProfileWhatsappModalComponent } from './profile-whatsapp-modal.component';

type ActionsState = {
  noteMode: () => string;
  noteOpen: () => boolean;
  emailOpen: () => boolean;
  taskOpen: () => boolean;
  linkOpen: () => boolean;
  linkConversation: () => unknown;
  whatsappOpen: () => boolean;
};

interface Perms {
  canUpdate: boolean;
  canMessage: boolean;
  canManageTasks: boolean;
  canUsePos: boolean;
  canQuote: boolean;
}

const ALL: Perms = {
  canUpdate: true,
  canMessage: true,
  canManageTasks: true,
  canUsePos: true,
  canQuote: true,
};

/**
 * QUI-1219 S2, QUI-1250 S2/S3 · Contact chips and quick actions, rendered:
 * what each permission shows, what is offered without phone or email and
 * what each chip or action opens.
 */
describe('CustomerProfileActionsComponent', () => {
  let fixture: ComponentFixture<CustomerProfileActionsComponent>;

  async function setup(
    perms: Partial<Perms> = {},
    customer: Record<string, unknown> = { email: 'a@x.co', phone: '3001112233' },
    profile: { has_whatsapp_chat?: boolean } | null = { has_whatsapp_chat: false },
  ) {
    const p = { ...ALL, ...perms };
    const router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
    const toast = { info: jasmine.createSpy('info'), error: jasmine.createSpy('error') };
    const crm = { openConversation: jasmine.createSpy('openConversation').and.returnValue(of({ id: 9 })) };
    const inbox = {
      get: jasmine
        .createSpy('get')
        .and.returnValue(of({ id: 9, channel: 'whatsapp', window_open: true })),
    };
    const store = {
      customerId: signal(5),
      customer: signal(customer),
      profile: signal(profile),
      canUpdate: signal(p.canUpdate),
      canMessage: signal(p.canMessage),
      canManageTasks: signal(p.canManageTasks),
      canUsePos: signal(p.canUsePos),
      canQuote: signal(p.canQuote),
      formCustomer: signal({ id: 5, first_name: 'Ana', last_name: null }),
      afterInteraction: jasmine.createSpy('afterInteraction'),
      afterTaskSaved: jasmine.createSpy('afterTaskSaved'),
    };
    await TestBed.configureTestingModule({
      imports: [CustomerProfileActionsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomerProfileStore, useValue: store },
        { provide: Router, useValue: router },
        { provide: ToastService, useValue: toast },
        { provide: CrmService, useValue: crm },
        { provide: CrmInboxService, useValue: inbox },
      ],
    })
      .overrideComponent(CustomerProfileActionsComponent, {
        remove: {
          imports: [
            PaymentLinkModalComponent,
            TaskFormModalComponent,
            CustomerProfileEmailModalComponent,
            CustomerProfileNoteModalComponent,
            CustomerProfileWhatsappModalComponent,
          ],
        },
        add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(CustomerProfileActionsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    return { router, toast, crm, inbox, store, state: fixture.componentInstance as unknown as ActionsState };
  }

  const host = () => fixture.nativeElement as HTMLElement;
  const q = (testId: string) => host().querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  /** The native button of an action (app-button wraps one). */
  const btn = (testId: string) =>
    (q(testId)?.tagName === 'BUTTON' ? q(testId) : q(testId)?.querySelector('button')) as HTMLButtonElement | null;

  async function openMore(): Promise<void> {
    (q('action-more')!.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
  }

  it('with every permission shows every action and the «Más» options', async () => {
    await setup();
    for (const id of ['action-note', 'action-email', 'action-whatsapp', 'action-task', 'action-activity']) {
      expect(q(id)).withContext(id).not.toBeNull();
    }
    await openMore();
    for (const id of ['action-order', 'action-quotation', 'action-booking', 'action-payment-link']) {
      expect(q(id)).withContext(id).not.toBeNull();
    }
  });

  it('hides each action without its permission', async () => {
    await setup({ canUpdate: false, canMessage: false, canManageTasks: false });
    for (const id of ['action-note', 'action-email', 'action-whatsapp', 'action-task', 'action-activity']) {
      expect(q(id)).withContext(id).toBeNull();
    }
  });

  describe('QUI-1250 S2 · contact chips', () => {
    it('shows the phone as a call link and the email address in full (F3: the email was an empty icon)', async () => {
      await setup({}, { email: 'e2e-envio-nocoords@roku.vendix.local', phone: '+57 300 123-4567' });
      const phone = q('contact-phone') as HTMLAnchorElement;
      expect(phone.getAttribute('href')).toBe('tel:+573001234567');
      expect(phone.textContent).toContain('+57 300 123-4567');
      expect(q('action-email')!.textContent).toContain('e2e-envio-nocoords@roku.vendix.local');
      expect(q('action-whatsapp')!.textContent).toContain('WhatsApp');
    });

    it('without permission to write from the Bandeja the email is a plain mailto link and there is no WhatsApp chip', async () => {
      await setup({ canMessage: false });
      expect((q('contact-email') as HTMLAnchorElement).getAttribute('href')).toBe('mailto:a@x.co');
      expect(q('action-email')).toBeNull();
      expect(q('action-whatsapp')).toBeNull();
    });

    it('offers «Agregar teléfono» and «Agregar correo» when they are missing, and they ask for «Editar»', async () => {
      await setup({}, { email: '', phone: null });
      const edit = jasmine.createSpy('editRequested');
      fixture.componentInstance.editRequested.subscribe(edit);
      expect(q('contact-phone')).toBeNull();
      expect(q('action-email')).toBeNull();
      expect(q('action-whatsapp')).toBeNull();
      expect(q('add-phone')!.textContent).toContain('Agregar teléfono');
      expect(q('add-email')!.textContent).toContain('Agregar correo');
      q('add-phone')!.click();
      q('add-email')!.click();
      expect(edit).toHaveBeenCalledTimes(2);
    });

    it('does not offer «Agregar» without permission to edit the customer', async () => {
      await setup({ canUpdate: false }, { email: '', phone: null });
      expect(q('add-phone')).toBeNull();
      expect(q('add-email')).toBeNull();
    });
  });

  describe('QUI-1257 · customer with WhatsApp user and no phone', () => {
    const onlyUser = { email: '', phone: null, whatsapp_username: 'laura.g' };

    it('who never wrote cannot be written: the reason is on screen, not a button that fails', async () => {
      await setup({}, onlyUser);
      expect(q('contact-whatsapp-user')!.textContent).toContain('@laura.g');
      expect(q('action-whatsapp')).toBeNull();
      expect(q('whatsapp-user-reason')!.textContent).toContain('WhatsApp aún no permite escribir por usuario');
      await openMore();
      expect(btn('action-payment-link')!.disabled).toBeTrue();
    });

    it('who already wrote is answered from the profile', async () => {
      const { state } = await setup({}, onlyUser, { has_whatsapp_chat: true });
      expect(q('action-whatsapp')!.textContent).toContain('WhatsApp · @laura.g');
      expect(q('whatsapp-user-reason')).toBeNull();
      q('action-whatsapp')!.click();
      expect(state.whatsappOpen()).toBeTrue();
      await openMore();
      expect(btn('action-payment-link')!.disabled).toBeFalse();
    });

    it('with phone the button writes to the number and shows the user', async () => {
      await setup({}, { ...onlyUser, phone: '3001112233' });
      expect(q('action-whatsapp')!.textContent).toContain('@laura.g');
      expect(q('whatsapp-user-reason')).toBeNull();
    });

    it('gives no reason until the profile answers, nor to who cannot write', async () => {
      await setup({}, onlyUser, null);
      expect(q('whatsapp-user-reason')).toBeNull();
      TestBed.resetTestingModule();
      await setup({ canMessage: false }, onlyUser);
      expect(q('contact-whatsapp-user')).not.toBeNull();
      expect(q('whatsapp-user-reason')).toBeNull();
    });
  });

  describe('r1 H3 · «Más» respects POS and quotation permissions', () => {
    it('without POS access hides order, quotation and booking', async () => {
      await setup({ canUsePos: false, canQuote: false });
      await openMore();
      expect(q('action-order')).toBeNull();
      expect(q('action-quotation')).toBeNull();
      expect(q('action-booking')).toBeNull();
      expect(q('action-payment-link')).not.toBeNull();
    });

    it('POS access without quotations hides only the quotation', async () => {
      await setup({ canQuote: false });
      await openMore();
      expect(q('action-order')).not.toBeNull();
      expect(q('action-booking')).not.toBeNull();
      expect(q('action-quotation')).toBeNull();
    });

    it('hides «Más» when none of its options is allowed', async () => {
      await setup({ canUsePos: false, canQuote: false, canMessage: false });
      expect(q('action-more')).toBeNull();
    });
  });

  it('without phone the payment link is disabled', async () => {
    await setup({}, { email: 'a@x.co', phone: null });
    await openMore();
    expect(btn('action-payment-link')!.disabled).toBeTrue();
    expect(q('action-payment-link')!.getAttribute('title')).toBe('El cliente no tiene teléfono registrado');
  });

  it('QUI-1250 S3 · renames «Llamada o actividad» to «Registro de actividad» and keeps every action a small chip', async () => {
    await setup();
    expect(q('action-activity')!.textContent?.trim()).toBe('Registro de actividad');
    expect(host().textContent).not.toContain('Llamada o actividad');
    for (const id of ['action-note', 'action-task', 'action-activity']) {
      expect(q(id)!.className).withContext(id).toContain('h-8');
    }
    // «Más» uses the compact dropdown trigger: same 32 px pill as the chips.
    expect(q('action-more')!.querySelector('button[aria-haspopup="menu"]')!.className).toContain('h-8');
  });

  it('opens the note modal in note or activity mode, and the task and email modals', async () => {
    const { state } = await setup();
    btn('action-activity')!.click();
    expect(state.noteMode()).toBe('activity');
    expect(state.noteOpen()).toBeTrue();
    btn('action-task')!.click();
    expect(state.taskOpen()).toBeTrue();
    btn('action-email')!.click();
    expect(state.emailOpen()).toBeTrue();
  });

  it('order and quotation open the POS with the customer', async () => {
    const { router } = await setup();
    await openMore();
    btn('action-order')!.click();
    await openMore();
    btn('action-quotation')!.click();
    expect(router.navigate.calls.allArgs()).toEqual([
      [['/admin/pos'], { queryParams: { customer: 5 } }],
      [['/admin/pos'], { queryParams: { mode: 'quotation', customer: 5 } }],
    ]);
  });

  it('booking opens the POS and tells the person to add the service', async () => {
    const { router, toast } = await setup();
    await openMore();
    btn('action-booking')!.click();
    expect(toast.info).toHaveBeenCalledOnceWith('Agrega el servicio para agendar la reserva.');
    expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/pos'], { queryParams: { customer: 5 } });
  });

  it('payment link opens the WhatsApp conversation before the modal', async () => {
    const { crm, inbox, state } = await setup();
    await openMore();
    btn('action-payment-link')!.click();
    await new Promise<void>((resolve) => setTimeout(resolve));
    expect(crm.openConversation).toHaveBeenCalledOnceWith(5);
    expect(inbox.get).toHaveBeenCalledOnceWith(9);
    expect(state.linkOpen()).toBeTrue();
  });

  it('r2 H1 · «Más» is outside the scrolling row, so its menu is never clipped', async () => {
    await setup();
    const scroller = q('actions-scroll')!;
    expect(scroller.classList).toContain('overflow-x-auto');
    expect(scroller.contains(q('action-note'))).toBeTrue();
    expect(scroller.contains(q('action-more'))).toBeFalse();
    await openMore();
    const menu = q('action-more')!.querySelector('[role="menu"]')!;
    expect(menu).not.toBeNull();
    // No element of the bar between the menu and the host clips it.
    let node: HTMLElement | null = menu.parentElement;
    while (node && node !== host()) {
      expect(Array.from(node.classList).filter((name) => name.startsWith('overflow-')))
        .withContext(node.className)
        .toEqual([]);
      node = node.parentElement;
    }
  });

  describe('r2 H4 · payment link outside the 24 h window', () => {
    it('explains it and opens the WhatsApp composer (templates) instead of the link form', async () => {
      const { inbox, toast, state } = await setup();
      inbox.get.and.returnValue(of({ id: 9, channel: 'whatsapp', window_open: false }));
      await openMore();
      btn('action-payment-link')!.click();
      await new Promise<void>((resolve) => setTimeout(resolve));
      expect(toast.info).toHaveBeenCalledOnceWith(
        'Fuera de la ventana de 24 h el link de pago y la cotización no se envían como texto libre: usa una plantilla aprobada.',
        undefined,
        5000,
      );
      expect(state.whatsappOpen()).toBeTrue();
      expect(state.linkOpen()).toBeFalse();
    });
  });

  it('r2 H9 · a late conversation of the previous customer is dropped', async () => {
    const { crm, store, state } = await setup();
    const pending = new Subject<{ id: number }>();
    crm.openConversation.and.returnValue(pending);
    await openMore();
    btn('action-payment-link')!.click();
    store.customerId.set(6);
    pending.next({ id: 9 });
    pending.complete();
    await new Promise<void>((resolve) => setTimeout(resolve));
    expect(state.linkOpen()).toBeFalse();
    expect(state.whatsappOpen()).toBeFalse();
  });

  it('r5 H5 · the payment link of the previous customer is unmounted on switching', async () => {
    const { store, state } = await setup();
    await openMore();
    btn('action-payment-link')!.click();
    await new Promise<void>((resolve) => setTimeout(resolve));
    expect(state.linkOpen()).toBeTrue();

    store.customerId.set(6);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(state.linkOpen()).toBeFalse();
    expect(state.linkConversation()).toBeNull();
  });

  it('QUI-1250 F6 · the modals sit in an out-of-flow wrapper, so they never add gaps to the header layout', async () => {
    await setup();
    // The host has no box: its rows are items of the header layout.
    expect(host().classList).toContain('contents');
    const modals = q('profile-modals')!;
    expect(modals.classList).toContain('absolute');
    expect(modals.querySelector('app-customer-profile-note-modal')).not.toBeNull();
    expect(q('actions-toolbar')!.querySelector('app-customer-profile-note-modal')).toBeNull();
    expect(q('contact-chips')!.querySelector('app-customer-profile-note-modal')).toBeNull();
  });

  it('QUI-1250 S5 · phone order: contact before the indicators (order-3), actions after them', async () => {
    await setup();
    expect(q('contact-chips')!.classList).toContain('order-2');
    expect(q('actions-toolbar')!.classList).toContain('order-4');
    // Desktop: the actions share the contact line.
    expect(q('actions-toolbar')!.classList).toContain('lg:order-2');
  });
});
