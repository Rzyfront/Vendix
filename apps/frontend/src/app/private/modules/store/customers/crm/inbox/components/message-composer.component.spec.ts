import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { CrmInboxService, CrmQuickRepliesService } from '../crm-inbox.service';
import { CrmConversation, CrmQuickReply } from '../crm-inbox.interface';
import { filterQuickReplies, insertQuickReply, slashToken } from '../crm-quick-replies.utils';
import { VoiceRecorder, VoiceRecorderState } from '../voice-recorder';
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
      uploadAttachment: jasmine
        .createSpy('uploadAttachment')
        .and.callFake((_id: number, type: string, file: File) =>
          of({ type, key: `k/${file.name}`, filename: file.name, mime: file.type, size_bytes: file.size, url: null }),
        ),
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
    const state = signal<VoiceRecorderState>('idle');
    const seconds = signal(0);
    const voice = {
      state,
      seconds,
      active: () => state() !== 'idle',
      longEnough: () => seconds() >= 1,
      start: jasmine.createSpy('start').and.callFake(async () => {
        state.set('recording');
        return null as string | null;
      }),
      finish: jasmine.createSpy('finish').and.callFake(async () => {
        state.set('idle');
        return new File(['OggS'], 'nota-de-voz.ogg', { type: 'audio/ogg' }) as File | null;
      }),
      cancel: jasmine.createSpy('cancel').and.callFake(() => state.set('idle')),
    };
    // Modals and icons are stubs; the textarea keeps its real ngModel.
    TestBed.overrideComponent(MessageComposerComponent, {
      set: {
        imports: [FormsModule],
        schemas: [CUSTOM_ELEMENTS_SCHEMA],
        providers: [{ provide: VoiceRecorder, useValue: voice }],
      },
    });
    const fixture: ComponentFixture<MessageComposerComponent> =
      TestBed.createComponent(MessageComposerComponent);
    fixture.componentRef.setInput('conversation', options.conversation ?? conversation());
    fixture.componentRef.setInput('canReply', true);
    return { fixture, quickReplies, inbox, toast, voice, host: fixture.nativeElement as HTMLElement };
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
    await type(fixture, 'Hola');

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

  describe('QUI-1524 · fotos, videos y documentos', () => {
    const preview = (host: HTMLElement) => host.querySelector('[data-testid="attachment-preview"]');
    const photo = () => new File(['foto'], 'foto.png', { type: 'image/png' });
    const pdf = () => new File(['%PDF-1.7'], 'Cotización.pdf', { type: 'application/pdf' });

    async function choose(
      fixture: ComponentFixture<MessageComposerComponent>,
      kind: 'photo' | 'video' | 'audio' | 'document' | 'sticker',
      file: File,
    ) {
      await settle(fixture);
      const input = (fixture.nativeElement as HTMLElement).querySelector(
        `[data-testid="${kind}-input"]`,
      ) as HTMLInputElement;
      const files = new DataTransfer();
      files.items.add(file);
      input.files = files.files;
      input.dispatchEvent(new Event('change'));
      await settle(fixture);
    }

    async function send(fixture: ComponentFixture<MessageComposerComponent>) {
      button(fixture.nativeElement as HTMLElement, 'Enviar mensaje')!.click();
      await settle(fixture);
    }

    it('the clip offers everything WhatsApp takes, and a click outside closes the menu', async () => {
      const { fixture, host } = setup();
      await settle(fixture);
      button(host, 'Adjuntar archivo')!.click();
      await settle(fixture);
      const items = Array.from(host.querySelectorAll('[role="menuitem"]')).map((i) => i.textContent?.trim());
      expect(items).toEqual(['Foto', 'Video', 'Audio', 'Documento', 'Sticker']);
      document.body.click();
      await settle(fixture);
      expect(host.querySelector('[role="menu"]')).toBeNull();
    });

    it('a photo shows its thumbnail, name and size, and the X removes it', async () => {
      const { fixture, host, inbox } = setup();
      await choose(fixture, 'photo', photo());
      expect(preview(host)?.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/);
      expect(preview(host)?.textContent).toContain('foto.png');
      expect(preview(host)?.textContent).toContain('4 B');
      expect(inbox.uploadAttachment).not.toHaveBeenCalled();

      button(host, 'Quitar archivo')!.click();
      await settle(fixture);
      expect(preview(host)).toBeNull();
      expect(button(host, 'Enviar mensaje')).toBeNull();
      expect(button(host, 'Grabar nota de voz')).not.toBeNull();
    });

    it('sends the file with the text as its caption and clears the box', async () => {
      const { fixture, host, inbox } = setup();
      const sent = jasmine.createSpy('sent');
      fixture.componentInstance.sent.subscribe(sent);
      await choose(fixture, 'photo', photo());
      await type(fixture, ' Mira ');
      await send(fixture);

      expect(inbox.uploadAttachment).toHaveBeenCalledOnceWith(5, 'image', jasmine.any(File));
      expect(inbox.send).toHaveBeenCalledOnceWith(5, {
        body: 'Mira',
        attachments: [{ type: 'image', key: 'k/foto.png', filename: 'foto.png', mime: 'image/png' }],
        client_request_id: jasmine.any(String),
      });
      expect(sent).toHaveBeenCalledTimes(1);
      expect(preview(host)).toBeNull();
      expect(textarea(host).value).toBe('');
    });

    it('a document goes out without text', async () => {
      const { fixture, host, inbox } = setup();
      await choose(fixture, 'document', pdf());
      expect(preview(host)?.querySelector('img')).toBeNull();
      await send(fixture);
      const request = inbox.send.calls.mostRecent().args[1];
      expect(request.body).toBeUndefined();
      expect(request.attachments[0].filename).toBe('Cotización.pdf');
    });

    it('a video goes out as a video; another format or more than 16 MB does not', async () => {
      const { fixture, host, inbox, toast } = setup();
      await choose(fixture, 'video', new File(['x'], 'clip.mov'));
      await choose(fixture, 'video', new File([new Uint8Array(16 * 1024 * 1024 + 1)], 'largo.mp4'));
      expect(toast.error).toHaveBeenCalledTimes(2);
      expect(preview(host)).toBeNull();

      await choose(fixture, 'video', new File(['x'], 'demo.mp4', { type: 'video/mp4' }));
      await send(fixture);
      expect(inbox.uploadAttachment).toHaveBeenCalledOnceWith(5, 'video', jasmine.any(File));
      expect(inbox.send.calls.mostRecent().args[1].attachments[0].type).toBe('video');
    });

    it('a video can be played before sending; one this browser cannot read shows an icon and still goes', async () => {
      const { fixture, host, inbox } = setup();
      await settle(fixture);
      const input = host.querySelector('[data-testid="video-input"]') as HTMLInputElement;
      expect(input.accept).toBe('video/mp4');
      // Not a real video: the browser fires `error` on its own time.
      const created = spyOn(URL, 'createObjectURL').and.returnValue('blob:video-1');
      const revoked = spyOn(URL, 'revokeObjectURL');
      const composer = fixture.componentInstance as unknown as {
        attachment: { (): { preview: string | null } | null };
        dropPreview(pending: unknown): void;
      };
      const file = new File(['x'], 'demo.mp4', { type: 'video/mp4' });
      const files = new DataTransfer();
      files.items.add(file);
      input.files = files.files;
      input.dispatchEvent(new Event('change'));
      fixture.detectChanges();
      const video = preview(host)?.querySelector('video');
      expect(created).toHaveBeenCalledOnceWith(file);
      expect(video?.controls).toBeTrue();
      expect(video?.getAttribute('src')).toBe('blob:video-1#t=0.1');
      expect(preview(host)?.textContent).toContain('demo.mp4');

      video!.dispatchEvent(new Event('error'));
      await settle(fixture);
      expect(composer.attachment()?.preview).toBeNull();
      expect(preview(host)?.querySelector('video')).toBeNull();
      expect(revoked).toHaveBeenCalledWith('blob:video-1');

      await type(fixture, 'Así funciona');
      await send(fixture);
      expect(inbox.send.calls.mostRecent().args[1]).toEqual({
        body: 'Así funciona',
        attachments: [{ type: 'video', key: 'k/demo.mp4', filename: 'demo.mp4', mime: 'video/mp4' }],
        client_request_id: jasmine.any(String),
      });
    });

    it('a sticker shows itself and goes alone: the text stays in the box', async () => {
      const { fixture, host, inbox, toast } = setup();
      await choose(fixture, 'sticker', new File(['x'], 'foto.png'));
      await choose(fixture, 'sticker', new File([new Uint8Array(500 * 1024 + 1)], 'grande.webp'));
      expect(toast.error).toHaveBeenCalledTimes(2);
      expect(preview(host)).toBeNull();

      await type(fixture, 'Para después');
      await choose(fixture, 'sticker', new File(['x'], 'hola.webp', { type: 'image/webp' }));
      expect(preview(host)?.querySelector('img')?.alt).toBe('Sticker por enviar');
      expect(host.textContent).toContain('El sticker sale solo');
      await send(fixture);
      expect(inbox.uploadAttachment).toHaveBeenCalledOnceWith(5, 'sticker', jasmine.any(File));
      expect(inbox.send).toHaveBeenCalledOnceWith(5, {
        attachments: [{ type: 'sticker', key: 'k/hola.webp', filename: 'hola.webp', mime: 'image/webp' }],
        client_request_id: jasmine.any(String),
      });
      expect(preview(host)).toBeNull();
      expect(textarea(host).value).toBe('Para después');
    });

    it('an audio file goes alone, and its retry is not a second message', async () => {
      const { fixture, host, inbox, toast } = setup();
      await choose(fixture, 'audio', new File(['x'], 'cancion.wav'));
      expect(toast.error).toHaveBeenCalledTimes(1);
      inbox.send.and.returnValues(throwError(() => new Error('offline')), of({ id: 800, channel: 'whatsapp' }));
      await choose(fixture, 'audio', new File(['x'], 'saludo.mp3', { type: 'audio/mpeg' }));
      expect(preview(host)?.textContent).toContain('saludo.mp3');
      await send(fixture);
      await type(fixture, 'Otra cosa');
      await send(fixture);
      const [first, second] = inbox.send.calls.allArgs().map(([, request]) => request);
      expect(second).toEqual(first);
      expect(second.body).toBeUndefined();
      expect(second.attachments[0].type).toBe('audio');
      expect(textarea(host).value).toBe('Otra cosa');
    });

    it('a heavy file stopped without an answer talks about its size; a light one does not', async () => {
      const { fixture, host, inbox } = setup();
      const problem = () => host.querySelector('[data-testid="attachment-error"]')?.textContent;
      inbox.uploadAttachment.and.returnValue(throwError(() => ({ status: 0, error: new ProgressEvent('error') })));
      await choose(fixture, 'document', new File([new Uint8Array(21 * 1024 * 1024)], 'plano.pdf'));
      await send(fixture);
      expect(problem()).toContain('muy pesado');

      await choose(fixture, 'document', pdf());
      await send(fixture);
      expect(problem()).toBeTruthy();
      expect(problem()).not.toContain('muy pesado');
    });

    it('the X cancels an upload in progress: nothing is sent and the text stays', async () => {
      const { fixture, host, inbox, toast } = setup();
      const upload = new Subject<unknown>();
      inbox.uploadAttachment.and.returnValue(upload);
      await choose(fixture, 'photo', photo());
      await type(fixture, 'Mira');
      await send(fixture);
      expect(textarea(host).disabled).toBeTrue();

      button(host, 'Cancelar envío')!.click();
      await settle(fixture);
      expect(upload.observed).toBeFalse();
      expect(preview(host)).toBeNull();
      expect(textarea(host).disabled).toBeFalse();
      expect(textarea(host).value).toBe('Mira');
      expect(inbox.send).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('once the file is stored and the message is going out, it can no longer be cancelled', async () => {
      const { fixture, host, inbox } = setup();
      inbox.send.and.returnValue(new Subject<unknown>());
      await choose(fixture, 'photo', photo());
      await send(fixture);
      expect(button(host, 'Cancelar envío')).toBeNull();
      expect(button(host, 'Quitar archivo')!.disabled).toBeTrue();
    });

    it('a failed send says why, keeps the file, and the retry neither uploads nor sends twice', async () => {
      const { fixture, host, inbox } = setup();
      inbox.send.and.returnValues(
        throwError(() => ({
          error: { error_code: 'CRM_INBOX_004', message: 'No pudimos poner el mensaje en cola. Intenta de nuevo.' },
        })),
        of({ id: 800, channel: 'whatsapp' }),
      );
      await choose(fixture, 'photo', photo());
      await send(fixture);
      expect(host.querySelector('[data-testid="attachment-error"]')?.textContent).toContain('No pudimos poner');

      await send(fixture);
      expect(inbox.uploadAttachment).toHaveBeenCalledTimes(1);
      const [first, second] = inbox.send.calls.allArgs().map(([, request]) => request.client_request_id);
      expect(second).toBe(first);
      expect(preview(host)).toBeNull();
    });

    it('when the API says the 24 h window closed, it explains it and offers the templates', async () => {
      const { fixture, host, inbox } = setup();
      inbox.uploadAttachment.and.returnValue(
        throwError(() => ({ error: { error_code: 'CRM_WINDOW_CLOSED', message: 'Pasaron más de 24 horas.' } })),
      );
      await choose(fixture, 'photo', photo());
      await send(fixture);
      expect(inbox.send).not.toHaveBeenCalled();
      expect(host.textContent).toContain('Pasaron más de 24 horas desde el último mensaje del cliente');
      expect(button(host, 'Adjuntar archivo')).toBeNull();
      const templates = host.querySelector('[data-testid="window-closed-templates"]') as HTMLButtonElement;
      templates.click();
      await settle(fixture);
      const composer = fixture.componentInstance as unknown as { templateOpen(): boolean };
      expect(composer.templateOpen()).toBeTrue();

      // The customer writes again: the window is open.
      fixture.componentRef.setInput(
        'conversation',
        conversation({ last_inbound_at: new Date(Date.now() + 1000).toISOString() }),
      );
      await settle(fixture);
      expect(button(host, 'Enviar mensaje')!.disabled).toBeFalse();
    });

    it('rejects another format or a heavy photo, and a text too long for a caption', async () => {
      const { fixture, host, toast } = setup();
      await choose(fixture, 'document', new File(['x'], 'virus.exe'));
      await choose(fixture, 'photo', new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'grande.jpg'));
      expect(toast.error).toHaveBeenCalledTimes(2);
      expect(preview(host)).toBeNull();

      await type(fixture, 'a'.repeat(1025));
      await choose(fixture, 'photo', photo());
      expect(host.querySelector('[data-testid="caption-too-long"]')).not.toBeNull();
      expect(button(host, 'Enviar mensaje')!.disabled).toBeTrue();
    });

    it('changing the chat during the upload never touches the new one', async () => {
      const { fixture, host, inbox } = setup();
      const sent = jasmine.createSpy('sent');
      fixture.componentInstance.sent.subscribe(sent);
      const upload = new Subject<unknown>();
      inbox.uploadAttachment.and.returnValue(upload);
      await choose(fixture, 'photo', photo());
      await send(fixture);
      expect(preview(host)?.textContent).toContain('Enviando…');

      fixture.componentRef.setInput('conversation', conversation({ id: 6 }));
      await type(fixture, 'Para el otro');
      upload.next({ type: 'image', key: 'k', filename: 'foto.png', mime: 'image/png' });
      await settle(fixture);

      expect(inbox.send.calls.mostRecent().args[0]).toBe(5);
      expect(sent).not.toHaveBeenCalled();
      expect(textarea(host).value).toBe('Para el otro');
    });

    it('there is no clip in an internal note nor outside WhatsApp', async () => {
      const { fixture, host } = setup({ conversation: conversation({ channel: 'sms' }) });
      await settle(fixture);
      expect(button(host, 'Adjuntar archivo')).toBeNull();
    });

    it('outside the 24 h window there is no clip nor free text, only the templates', async () => {
      const { fixture, host } = setup({ conversation: conversation({ window_open: false }) });
      await settle(fixture);
      expect(button(host, 'Adjuntar archivo')).toBeNull();
      expect(host.querySelector('input[type="file"]')).toBeNull();
      expect(textarea(host).disabled).toBeTrue();
      expect(button(host, 'Enviar mensaje')!.disabled).toBeTrue();
      expect(button(host, 'Enviar plantilla')!.disabled).toBeFalse();
      expect(host.querySelector('[data-testid="window-closed-templates"]')).not.toBeNull();
    });
  });

  describe('QUI-1524 · nota de voz', () => {
    const bar = (host: HTMLElement) => host.querySelector('[data-testid="voice-bar"]');
    const pending = (host: HTMLElement) => host.querySelector('[data-testid="attachment-preview"]');

    async function click(fixture: ComponentFixture<MessageComposerComponent>, label: string) {
      button(fixture.nativeElement as HTMLElement, label)!.click();
      await settle(fixture);
    }

    async function record(ctx: ReturnType<typeof setup>, seconds: number) {
      await settle(ctx.fixture);
      await click(ctx.fixture, 'Grabar nota de voz');
      ctx.voice.seconds.set(seconds);
      await settle(ctx.fixture);
    }

    it('the microphone gives way to «send» when there is text', async () => {
      const { fixture, host } = setup();
      await settle(fixture);
      expect(button(host, 'Grabar nota de voz')).not.toBeNull();
      await type(fixture, 'Hola');
      expect(button(host, 'Grabar nota de voz')).toBeNull();
      expect(button(host, 'Enviar mensaje')).not.toBeNull();
    });

    it('records with its time and sends the audio alone', async () => {
      const ctx = setup();
      const { fixture, host, inbox } = ctx;
      const sent = jasmine.createSpy('sent');
      fixture.componentInstance.sent.subscribe(sent);
      await record(ctx, 0.5);
      expect(bar(host)?.textContent).toContain('0:00');
      expect(button(host, 'Enviar nota de voz')!.disabled).toBeTrue();

      ctx.voice.seconds.set(67.8);
      await settle(fixture);
      expect(bar(host)?.textContent).toContain('1:07');
      await click(fixture, 'Enviar nota de voz');

      expect(inbox.uploadAttachment).toHaveBeenCalledOnceWith(5, 'audio', jasmine.any(File));
      expect(inbox.send).toHaveBeenCalledOnceWith(5, {
        attachments: [{ type: 'audio', key: 'k/nota-de-voz.ogg', filename: 'nota-de-voz.ogg', mime: 'audio/ogg' }],
        client_request_id: jasmine.any(String),
      });
      expect(sent).toHaveBeenCalledTimes(1);
      expect(bar(host)).toBeNull();
      expect(pending(host)).toBeNull();
    });

    it('cancelling uploads and sends nothing', async () => {
      const ctx = setup();
      const { fixture, host, inbox, voice } = ctx;
      await record(ctx, 5);
      voice.cancel.calls.reset();
      await click(fixture, 'Cancelar grabación');
      expect(voice.cancel).toHaveBeenCalledTimes(1);
      expect(bar(host)).toBeNull();
      expect(pending(host)).toBeNull();
      expect(voice.finish).not.toHaveBeenCalled();
      expect(inbox.uploadAttachment).not.toHaveBeenCalled();
      expect(inbox.send).not.toHaveBeenCalled();
    });

    it('a failed send keeps the note; text written meanwhile neither goes with it nor changes the retry', async () => {
      const ctx = setup();
      const { fixture, host, inbox } = ctx;
      inbox.send.and.returnValues(
        throwError(() => new Error('offline')),
        of({ id: 800, channel: 'whatsapp' }),
      );
      await record(ctx, 7);
      await click(fixture, 'Enviar nota de voz');
      expect(pending(host)?.textContent).toContain('Nota de voz');
      expect(pending(host)?.textContent).toContain('0:07');
      expect(host.querySelector('[data-testid="attachment-error"]')).not.toBeNull();

      await type(fixture, 'Otra cosa');
      await click(fixture, 'Enviar mensaje');
      const [first, second] = inbox.send.calls.allArgs().map(([, request]) => request);
      expect(second).toEqual(first);
      expect(second.body).toBeUndefined();
      expect(inbox.uploadAttachment).toHaveBeenCalledTimes(1);
      expect(pending(host)).toBeNull();
      expect(textarea(host).value).toBe('Otra cosa');
    });

    it('says why it cannot record or save', async () => {
      const ctx = setup();
      const { fixture, inbox, toast, voice } = ctx;
      voice.start.and.resolveTo('El navegador no tiene permiso para usar el micrófono.');
      await settle(fixture);
      await click(fixture, 'Grabar nota de voz');
      expect(toast.error.calls.mostRecent().args[0]).toContain('permiso');

      voice.start.and.callFake(async () => {
        voice.state.set('recording');
        return null;
      });
      voice.finish.and.callFake(async () => {
        voice.state.set('idle');
        return null;
      });
      await record(ctx, 3);
      await click(fixture, 'Enviar nota de voz');
      expect(toast.error.calls.mostRecent().args[0]).toContain('No se pudo guardar');
      expect(inbox.uploadAttachment).not.toHaveBeenCalled();
    });

    it('says what it is waiting for, and does not offer to send a note that is too short', async () => {
      const ctx = setup();
      const { fixture, host, voice } = ctx;
      const status = () => host.querySelector('[data-testid="voice-status"]')?.textContent;
      await settle(fixture);
      voice.state.set('starting');
      await settle(fixture);
      expect(status()).toContain('Permite el uso del micrófono');
      voice.state.set('preparing');
      await settle(fixture);
      expect(status()).toContain('Preparando el micrófono');
      expect(host.querySelector('[data-testid="voice-time"]')).toBeNull();

      voice.seconds.set(0.4);
      voice.state.set('stopped');
      await settle(fixture);
      expect(status()).toContain('Descártala y graba otra');
      expect(status()).not.toContain('Envíala');
      expect(button(host, 'Enviar nota de voz')!.disabled).toBeTrue();
      voice.seconds.set(4);
      await settle(fixture);
      expect(status()).toContain('Envíala o descártala');
    });

    it('changing the chat throws the recording away', async () => {
      const ctx = setup();
      await record(ctx, 5);
      ctx.voice.cancel.calls.reset();
      ctx.fixture.componentRef.setInput('conversation', conversation({ id: 6 }));
      await settle(ctx.fixture);
      expect(ctx.voice.cancel).toHaveBeenCalledTimes(1);
      expect(bar(ctx.host)).toBeNull();
      expect(ctx.inbox.uploadAttachment).not.toHaveBeenCalled();
    });

    it('there is no microphone outside the 24 h window, outside WhatsApp nor in a note', async () => {
      const { fixture, host } = setup({ conversation: conversation({ window_open: false }) });
      await settle(fixture);
      expect(button(host, 'Grabar nota de voz')).toBeNull();
      fixture.componentRef.setInput('conversation', conversation({ channel: 'sms' }));
      await settle(fixture);
      expect(button(host, 'Grabar nota de voz')).toBeNull();
      fixture.componentRef.setInput('conversation', conversation());
      await settle(fixture);
      expect(button(host, 'Grabar nota de voz')).not.toBeNull();
      (Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((tab) =>
        tab.textContent?.includes('Nota interna'),
      ) as HTMLButtonElement).click();
      await settle(fixture);
      expect(button(host, 'Grabar nota de voz')).toBeNull();
    });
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
