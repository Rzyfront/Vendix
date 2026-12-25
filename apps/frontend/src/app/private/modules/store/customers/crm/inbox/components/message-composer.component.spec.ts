import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CrmInboxService, CrmQuickRepliesService } from '../crm-inbox.service';
import { CrmConversation, CrmQuickReply } from '../crm-inbox.interface';
import { filterQuickReplies, insertQuickReply, slashToken } from '../crm-quick-replies.utils';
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
 * inserts the chosen one with the conversation's data. QUI-1254: it no longer
 * offers the payment link nor the quotation; reply and internal note stay.
 */
describe('MessageComposerComponent · respuestas rápidas', () => {
  function setup(options: { conversation?: CrmConversation } = {}) {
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
      send: jasmine.createSpy('send').and.returnValue(of({ id: 800, channel: 'whatsapp' })),
      addNote: jasmine.createSpy('addNote').and.returnValue(of({ id: 801, channel: 'internal_note' })),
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
    return { fixture, quickReplies, inbox, toast, host: fixture.nativeElement as HTMLElement };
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

  const button = (host: HTMLElement, label: string) =>
    host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

  it('replying offers no payment link nor quotation, only the template and the send button', async () => {
    const { fixture, host } = setup();
    await settle(fixture);

    expect(host.querySelector('[data-testid="payment-link-button"]')).toBeNull();
    expect(host.querySelector('[data-testid="quotation-button"]')).toBeNull();
    expect(button(host, 'Enviar link de pago')).toBeNull();
    expect(button(host, 'Enviar cotización')).toBeNull();
    expect(host.querySelector('app-crm-payment-link-modal')).toBeNull();
    expect(host.querySelector('app-quotation-form-modal')).toBeNull();
    expect(button(host, 'Enviar plantilla')).not.toBeNull();
    expect(button(host, 'Enviar mensaje')).not.toBeNull();
  });

  it('outside the 24 h window the footer points to the template, without the payment link or quotation', async () => {
    const { fixture, host } = setup({ conversation: conversation({ window_open: false }) });
    await settle(fixture);

    expect(host.textContent).toContain('Usa «Enviar plantilla» para escribirle.');
    expect(host.textContent).not.toContain('link de pago');
    expect(host.textContent).not.toContain('cotización');
    expect(host.querySelector('[data-testid="payment-link-button"]')).toBeNull();
    expect(host.querySelector('[data-testid="quotation-button"]')).toBeNull();
    expect(button(host, 'Enviar plantilla')?.disabled).toBeFalse();
  });

  it('a reply still goes out with its text and its request id', async () => {
    const { fixture, inbox, host } = setup();
    const sent = jasmine.createSpy('sent');
    fixture.componentInstance.sent.subscribe(sent);
    await type(fixture, '  Hola Ana  ');

    button(host, 'Enviar mensaje')!.click();
    await settle(fixture);

    expect(inbox.send).toHaveBeenCalledOnceWith(5, {
      body: 'Hola Ana',
      client_request_id: jasmine.any(String),
    });
    expect(inbox.addNote).not.toHaveBeenCalled();
    expect(sent).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 800 }));
    expect(textarea(host).value).toBe('');
  });

  it('an internal note is still saved as a note, never sent to the customer', async () => {
    const { fixture, inbox, host } = setup();
    const sent = jasmine.createSpy('sent');
    fixture.componentInstance.sent.subscribe(sent);
    await settle(fixture);
    (Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((tab) =>
      tab.textContent?.includes('Nota interna'),
    ) as HTMLButtonElement).click();
    await type(fixture, 'Pidió envío a Medellín');

    expect(button(host, 'Enviar plantilla')).toBeNull();
    expect(host.querySelector('[data-testid="payment-link-button"]')).toBeNull();
    button(host, 'Guardar nota')!.click();
    await settle(fixture);

    expect(inbox.addNote).toHaveBeenCalledOnceWith(5, 'Pidió envío a Medellín', jasmine.any(String));
    expect(inbox.send).not.toHaveBeenCalled();
    expect(sent).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 801 }));
  });

  it('QUI-1337 · retrying the same template reuses its request id; other data is another send', async () => {
    const { fixture, inbox } = setup({ conversation: conversation({ window_open: false }) });
    inbox.send.and.returnValue(throwError(() => new Error('offline')));
    await settle(fixture);
    const composer = fixture.componentInstance as unknown as {
      sendTemplate(template: { name: string; language: string; variables: string[] }): Promise<void>;
    };
    const template = { name: 'promo', language: 'es_CO', variables: ['Ana'] };
    await composer.sendTemplate(template);
    await composer.sendTemplate({ ...template });
    await composer.sendTemplate({ ...template, variables: ['Luis'] });

    const requests = inbox.send.calls.allArgs().map(([, request]) => request);
    expect(requests[0].template).toEqual(template);
    expect(requests[1].client_request_id).toBe(requests[0].client_request_id);
    expect(requests[2].client_request_id).not.toBe(requests[0].client_request_id);
  });

  it('r1 H2 · retrying a note after a network error reuses its request id; the next note gets a new one', async () => {
    const { fixture, inbox, host, toast } = setup();
    inbox.addNote.and.returnValues(
      throwError(() => new Error('offline')),
      of({ id: 801, channel: 'internal_note' }),
      of({ id: 802, channel: 'internal_note' }),
    );
    await settle(fixture);
    (Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((tab) =>
      tab.textContent?.includes('Nota interna'),
    ) as HTMLButtonElement).click();
    await type(fixture, 'Pidió envío a Medellín');

    button(host, 'Guardar nota')!.click();
    await settle(fixture);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(textarea(host).value).toBe('Pidió envío a Medellín');

    button(host, 'Guardar nota')!.click();
    await settle(fixture);
    await type(fixture, 'Otra nota');
    button(host, 'Guardar nota')!.click();
    await settle(fixture);

    const [failed, retried, next] = inbox.addNote.calls.allArgs();
    expect(failed[2]).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(retried).toEqual([5, 'Pidió envío a Medellín', failed[2]]);
    expect(next[1]).toBe('Otra nota');
    expect(next[2]).not.toBe(failed[2]);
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
