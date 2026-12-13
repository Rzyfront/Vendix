import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { of } from 'rxjs';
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
    const quickReplies = {
      list: jasmine.createSpy('list').and.returnValue(of(REPLIES)),
      render: jasmine
        .createSpy('render')
        .and.callFake((id: number) =>
          of({ id, body: id === 1 ? 'Hola Ana Pérez' : 'Llega en 2 días' }),
        ),
    };
    const inbox = { send: jasmine.createSpy('send'), addNote: jasmine.createSpy('addNote') };
    const permissions = options.permissions ?? [
      'store:crm_inbox:manage',
      'store:quotations:create',
      'store:quotations:update',
    ];
    const auth = {
      hasPermission: (permission: string) => permissions.includes(permission),
      isOwner: () => false,
    };
    const toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    TestBed.configureTestingModule({
      imports: [MessageComposerComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmQuickRepliesService, useValue: quickReplies },
        { provide: CrmInboxService, useValue: inbox },
        { provide: QuotationsService, useValue: { createQuotation: jasmine.createSpy('createQuotation') } },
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
    return { fixture, quickReplies, toast, host: fixture.nativeElement as HTMLElement };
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

  it('outside the 24 h window the payment link and quotation buttons are disabled', async () => {
    const { fixture, host } = setup({ conversation: conversation({ window_open: false }) });
    await settle(fixture);
    const payment = host.querySelector('[data-testid="payment-link-button"]') as HTMLButtonElement;
    const quotation = host.querySelector('[data-testid="quotation-button"]') as HTMLButtonElement;
    expect(payment.disabled).toBeTrue();
    expect(quotation.disabled).toBeTrue();
    expect(host.textContent).toContain('usa una plantilla aprobada');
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
