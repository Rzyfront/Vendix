import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { CrmInboxService, CrmQuickRepliesService } from '../crm-inbox.service';
import { CrmConversation, CrmQuickReply } from '../crm-inbox.interface';
import { filterQuickReplies, insertQuickReply, slashToken } from '../crm-quick-replies.utils';
import { QuotationsService } from '../../../../quotations/services/quotations.service';
import { MessageComposerComponent } from './message-composer.component';

const REPLIES: CrmQuickReply[] = [
  { id: 1, title: 'Saludo', shortcut: 'hola', body: 'Hola {{cliente}}', category: 'Ventas', is_active: true },
  { id: 2, title: 'Tiempo de envío', shortcut: 'envio', body: 'Llega en 2 días', category: 'Envíos', is_active: true },
  { id: 3, title: 'Vieja', shortcut: 'vieja', body: 'x', category: null, is_active: false },
];

function conversation(overrides: Partial<CrmConversation> = {}): CrmConversation {
  return {
    id: 5,
    channel: 'whatsapp',
    contact_address: '+573001112233',
    status: 'open',
    customer: { id: 7, first_name: 'Ana', last_name: 'Pérez' },
    assigned_user: null,
    social_channel_id: 1,
    unread_count: 0,
    last_message_at: null,
    last_inbound_at: new Date().toISOString(),
    snoozed_until: null,
    closed_at: null,
    created_at: new Date().toISOString(),
    window_open: true,
    window_expires_at: null,
    ...overrides,
  } as CrmConversation;
}

/**
 * QUI-1218 · Composer of the inbox: «/» opens the store's quick replies and
 * inserts the chosen one with the conversation's data; payment link and
 * quotation buttons respect the 24 h WhatsApp window.
 */
describe('MessageComposerComponent · respuestas rápidas', () => {
  function setup(options: { conversation?: CrmConversation; permissions?: string[] } = {}) {
    const version = signal(0);
    const quickReplies = {
      version: version.asReadonly(),
      bump: () => version.update((v) => v + 1),
      list: jasmine.createSpy('list').and.returnValue(of(REPLIES)),
      render: jasmine
        .createSpy('render')
        .and.callFake((id: number) =>
          of({ id, body: id === 1 ? 'Hola Ana Pérez' : 'Llega en 2 días' }),
        ),
    };
    const inbox = {
      send: jasmine.createSpy('send'),
      addNote: jasmine.createSpy('addNote'),
      shareQuotation: jasmine
        .createSpy('shareQuotation')
        .and.returnValue(of({ quotation_id: 40, message: { id: 900 } })),
    };
    const quotations = {
      createQuotation: jasmine
        .createSpy('createQuotation')
        .and.returnValue(of({ id: 40, quotation_number: 'COT-0040' })),
    };
    const permissions = options.permissions ?? [
      'store:crm_inbox:manage',
      'store:quotations:create',
      'store:quotations:update',
    ];
    const auth = {
      hasPermission: (permission: string) => permissions.includes(permission),
      isOwner: () => false,
    };
    const toast = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
      warning: jasmine.createSpy('warning'),
    };
    TestBed.configureTestingModule({
      imports: [MessageComposerComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmQuickRepliesService, useValue: quickReplies },
        { provide: CrmInboxService, useValue: inbox },
        { provide: QuotationsService, useValue: quotations },
        { provide: AuthFacade, useValue: auth },
        { provide: ToastService, useValue: toast },
      ],
    });
    // Modals and icons are stubs; the textarea keeps its real ngModel.
    TestBed.overrideComponent(MessageComposerComponent, {
      set: { imports: [FormsModule], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    const fixture: ComponentFixture<MessageComposerComponent> =
      TestBed.createComponent(MessageComposerComponent);
    fixture.componentRef.setInput('conversation', options.conversation ?? conversation());
    fixture.componentRef.setInput('canReply', true);
    return { fixture, quickReplies, inbox, quotations, toast, host: fixture.nativeElement as HTMLElement };
  }

  async function settle(fixture: ComponentFixture<unknown>) {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const textarea = (host: HTMLElement) => host.querySelector('textarea') as HTMLTextAreaElement;

  async function type(fixture: ComponentFixture<MessageComposerComponent>, value: string) {
    await settle(fixture);
    const area = textarea(fixture.nativeElement as HTMLElement);
    area.value = value;
    area.dispatchEvent(new Event('input'));
    await settle(fixture);
  }

  const popover = (host: HTMLElement) => host.querySelector('[data-testid="quick-replies-popover"]');
  const options = (host: HTMLElement) =>
    Array.from(host.querySelectorAll<HTMLButtonElement>('[role="option"]'));

  it('typing «/» lists the active replies of the store, loaded once', async () => {
    const { fixture, quickReplies, host } = setup();
    await settle(fixture);
    expect(popover(host)).toBeNull();

    await type(fixture, '/');
    expect(popover(host)).not.toBeNull();
    const rows = options(host).map((o) => o.textContent ?? '');
    expect(rows.length).toBe(2);
    expect(rows[0]).toContain('/hola');
    expect(rows[0]).toContain('Saludo');
    expect(rows[1]).toContain('/envio');
    expect(rows[1]).toContain('Tiempo de envío');

    await type(fixture, 'Buenas /env');
    expect(options(host).length).toBe(1);
    expect(options(host)[0].textContent).toContain('/envio');
    expect(quickReplies.list).toHaveBeenCalledOnceWith(true);
  });

  it('choosing a reply inserts its text with the variables replaced in place of «/atajo»', async () => {
    const { fixture, quickReplies, host } = setup();
    await type(fixture, 'Buenas /hol');
    options(host)[0].click();
    await settle(fixture);

    expect(quickReplies.render).toHaveBeenCalledOnceWith(1, 5);
    expect(textarea(host).value).toBe('Buenas Hola Ana Pérez');
    expect(popover(host)).toBeNull();
  });

  it('Enter picks the highlighted reply and the arrows move the highlight', async () => {
    const { fixture, quickReplies, host } = setup();
    await type(fixture, '/');
    textarea(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    textarea(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle(fixture);
    expect(quickReplies.render).toHaveBeenCalledOnceWith(2, 5);
    expect(textarea(host).value).toBe('Llega en 2 días');
  });

  it('Escape closes the list and a «/» inside a word does not open it', async () => {
    const { fixture, host } = setup();
    await type(fixture, '/');
    textarea(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await settle(fixture);
    expect(popover(host)).toBeNull();

    await type(fixture, 'http://tienda');
    expect(popover(host)).toBeNull();
  });

  it('a reply created in the manager shows up in the «/» list without reloading', async () => {
    const { fixture, quickReplies, host } = setup();
    quickReplies.list.and.returnValue(of([]));
    await type(fixture, '/');
    expect(host.querySelector('[data-testid="quick-replies-empty"]')).not.toBeNull();

    await type(fixture, '');
    quickReplies.list.and.returnValue(of(REPLIES));
    quickReplies.bump(); // what create/update/remove of the service do
    await type(fixture, '/');

    expect(quickReplies.list).toHaveBeenCalledTimes(2);
    expect(options(host).map((o) => o.textContent ?? '')[0]).toContain('/hola');
  });

  it('outside the 24 h window the payment link and quotation buttons open the template picker', async () => {
    const { fixture, toast, host } = setup({ conversation: conversation({ window_open: false }) });
    await settle(fixture);
    const component = fixture.componentInstance as unknown as {
      templateOpen: () => boolean;
      paymentOpen: () => boolean;
      quotationOpen: () => boolean;
    };
    const payment = host.querySelector('[data-testid="payment-link-button"]') as HTMLButtonElement;
    const quotation = host.querySelector('[data-testid="quotation-button"]') as HTMLButtonElement;
    expect(payment.disabled).toBeFalse();
    expect(quotation.disabled).toBeFalse();
    expect(host.textContent).toContain('usa una plantilla aprobada');

    payment.click();
    await settle(fixture);
    expect(component.templateOpen()).toBeTrue();
    expect(component.paymentOpen()).toBeFalse();
    expect(toast.info).toHaveBeenCalledWith(jasmine.stringContaining('usa una plantilla aprobada'), undefined, 5000);

    (fixture.componentInstance as unknown as { templateOpen: { set(v: boolean): void } }).templateOpen.set(false);
    quotation.click();
    await settle(fixture);
    expect(component.templateOpen()).toBeTrue();
    expect(component.quotationOpen()).toBeFalse();
  });

  it('inside the window both buttons are available; quotation needs its permission', async () => {
    const withQuotes = setup();
    await settle(withQuotes.fixture);
    const payment = withQuotes.host.querySelector('[data-testid="payment-link-button"]') as HTMLButtonElement;
    expect(payment.disabled).toBeFalse();
    expect(withQuotes.host.querySelector('[data-testid="quotation-button"]')).not.toBeNull();

    TestBed.resetTestingModule();
    const seller = setup({ permissions: ['store:crm_inbox:manage'] });
    await settle(seller.fixture);
    expect(seller.host.querySelector('[data-testid="payment-link-button"]')).not.toBeNull();
    expect(seller.host.querySelector('[data-testid="quotation-button"]')).toBeNull();
  });

  it('creating a quotation without permission to send it (update) hides the button', async () => {
    const { fixture, host } = setup({
      permissions: ['store:crm_inbox:manage', 'store:quotations:create'],
    });
    await settle(fixture);
    expect(host.querySelector('[data-testid="quotation-button"]')).toBeNull();
  });

  it('a conversation without customer disables the quotation button with the reason', async () => {
    const { fixture, host } = setup({ conversation: conversation({ customer: null }) });
    await settle(fixture);
    const quotation = host.querySelector('[data-testid="quotation-button"]') as HTMLButtonElement;
    expect(quotation.disabled).toBeTrue();
    expect(quotation.title).toBe('Vincula un cliente a la conversación para enviarle una cotización');
    const payment = host.querySelector('[data-testid="payment-link-button"]') as HTMLButtonElement;
    expect(payment.disabled).toBeFalse();
  });

  type QuotationHost = { createAndShareQuotation(dto: unknown): Promise<void>; quotationOpen: () => boolean };
  const QUOTE_DTO = { customer_id: 7, items: [{ product_id: 1, quantity: 2, unit_price: 1000 }] };

  it('a quotation created from the chat is shared with the conversation', async () => {
    const { fixture, inbox, quotations, toast } = setup();
    await settle(fixture);
    const sent = jasmine.createSpy('sent');
    fixture.componentInstance.sent.subscribe(sent);

    await (fixture.componentInstance as unknown as QuotationHost).createAndShareQuotation(QUOTE_DTO);

    expect(quotations.createQuotation).toHaveBeenCalledOnceWith(jasmine.objectContaining({ customer_id: 7 }));
    expect(inbox.shareQuotation).toHaveBeenCalledOnceWith(5, 40, jasmine.any(String));
    expect(toast.success).toHaveBeenCalledOnceWith('Cotización COT-0040 enviada');
    expect(sent).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 900 }));
  });

  it('a quotation created but not shared says so and keeps the modal closed', async () => {
    const { fixture, inbox, toast } = setup();
    await settle(fixture);
    inbox.shareQuotation.and.returnValue(throwError(() => new Error('boom')));
    const component = fixture.componentInstance as unknown as QuotationHost;

    await component.createAndShareQuotation(QUOTE_DTO);

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnceWith(
      jasmine.stringMatching(/^La cotización COT-0040 se creó, pero no se pudo enviar/),
    );
    expect(component.quotationOpen()).toBeFalse();
  });

  it('a quotation shared but left in draft warns instead of confirming', async () => {
    const { fixture, inbox, toast } = setup();
    await settle(fixture);
    inbox.shareQuotation.and.returnValue(of({ quotation_id: 40, quotation_sent: false, message: { id: 900 } }));
    await (fixture.componentInstance as unknown as QuotationHost).createAndShareQuotation(QUOTE_DTO);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledOnceWith(
      'La cotización COT-0040 llegó al chat, pero sigue en borrador: márcala como enviada en Cotizaciones.',
    );
  });

  it('a quotation without products is not created', async () => {
    const { fixture, quotations, toast } = setup();
    await settle(fixture);
    await (fixture.componentInstance as unknown as QuotationHost).createAndShareQuotation({ items: [] });
    expect(quotations.createQuotation).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnceWith('La cotización necesita al menos un producto.');
  });
});

describe('crm-quick-replies.utils', () => {
  it('finds the «/» token at the end of the draft', () => {
    expect(slashToken('/')).toEqual({ query: '', start: 0 });
    expect(slashToken('Hola /env')).toEqual({ query: 'env', start: 5 });
    expect(slashToken('Hola\n/env')).toEqual({ query: 'env', start: 5 });
    expect(slashToken('Hola /env ')).toBeNull();
    expect(slashToken('a/b')).toBeNull();
  });

  it('filters by shortcut, title or category without accents and skips inactive ones', () => {
    expect(filterQuickReplies(REPLIES, 'envios').map((r) => r.id)).toEqual([2]);
    expect(filterQuickReplies(REPLIES, 'SALUDO').map((r) => r.id)).toEqual([1]);
    expect(filterQuickReplies(REPLIES, 'vieja')).toEqual([]);
    expect(filterQuickReplies(REPLIES, '').map((r) => r.id)).toEqual([1, 2]);
  });

  it('replaces only the token', () => {
    expect(insertQuickReply('Hola /env', { query: 'env', start: 5 }, 'Llega en 2 días')).toBe(
      'Hola Llega en 2 días',
    );
  });
});
