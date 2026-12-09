import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { WaTemplateDesign } from '../../../../../../../shared/constants/whatsapp-templates';
import { WhatsappTemplateCarouselEditorComponent } from './whatsapp-template-carousel-editor.component';
import { CarouselCardDraft, emptyCard } from './whatsapp-template-drafts';
import { WhatsappTemplatePreviewComponent } from './whatsapp-template-preview.component';
import { WhatsappTemplatesService } from './whatsapp-templates.service';

describe('QUI-1132 · P2-3 · tarjetas del carrusel y vista previa', () => {
  const api = { uploadMedia: jasmine.createSpy('uploadMedia') };

  beforeEach(() => {
    api.uploadMedia.calls.reset();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: {} }),
        { provide: WhatsappTemplatesService, useValue: api },
      ],
    });
  });

  function editor(cards: CarouselCardDraft[]) {
    const fixture = TestBed.createComponent(WhatsappTemplateCarouselEditorComponent);
    fixture.componentRef.setInput('cards', cards);
    fixture.detectChanges();
    const cmp = fixture.componentInstance as unknown as Record<string, any>;
    return { fixture, cmp, host: fixture.nativeElement as HTMLElement };
  }

  it('muestra cada tarjeta y agrega una nueva con los mismos botones', () => {
    const { fixture, cmp, host } = editor([emptyCard(['QUICK_REPLY', 'URL']), emptyCard(['QUICK_REPLY', 'URL'])]);
    expect(host.querySelectorAll('[data-testid^="wa-carousel-card-"]').length).toBe(2);

    cmp['addCard']();
    fixture.detectChanges();
    const cards = fixture.componentInstance.cards();
    expect(cards.length).toBe(3);
    expect(cards[2].buttons.map((b) => b.type)).toEqual(['QUICK_REPLY', 'URL']);
    expect(host.querySelectorAll('[data-testid^="wa-carousel-card-"]').length).toBe(3);
  });

  it('cambiar el tipo de un botón lo cambia en todas las tarjetas', () => {
    const { fixture, cmp } = editor([emptyCard(['QUICK_REPLY']), emptyCard(['QUICK_REPLY'])]);
    cmp['setButtonType'](0, 'PHONE_NUMBER');
    expect(fixture.componentInstance.cards().map((c) => c.buttons[0].type)).toEqual(['PHONE_NUMBER', 'PHONE_NUMBER']);
  });

  it('sube el archivo de una tarjeta con el formato elegido y pasar a video lo descarta', async () => {
    api.uploadMedia.and.returnValue(
      of({ format: 'IMAGE', media_handle: 'h1', media_key: 'k1', media_url: 'https://s/1', filename: 'c1.png' }),
    );
    const { fixture, cmp } = editor([emptyCard(['QUICK_REPLY']), emptyCard(['QUICK_REPLY'])]);
    const file = new File(['x'], 'c1.png', { type: 'image/png' });
    await cmp['onMediaPicked'](1, { target: { files: [file], value: '' } } as unknown as Event);
    expect(api.uploadMedia).toHaveBeenCalledWith(file, 'IMAGE');
    expect(fixture.componentInstance.cards()[1].media?.media_key).toBe('k1');

    const gif = new File(['x'], 'c.gif', { type: 'image/gif' });
    await cmp['onMediaPicked'](0, { target: { files: [gif], value: '' } } as unknown as Event);
    expect(api.uploadMedia).toHaveBeenCalledTimes(1);
    expect(cmp['mediaErrors']()[0]).toContain('JPG o PNG');

    cmp['setFormat']('VIDEO');
    expect(fixture.componentInstance.cardFormat()).toBe('VIDEO');
    expect(fixture.componentInstance.cards().every((c) => c.media === null)).toBeTrue();
  });

  function preview(design: WaTemplateDesign, bindings: unknown = null) {
    const fixture = TestBed.createComponent(WhatsappTemplatePreviewComponent);
    fixture.componentRef.setInput('design', design);
    fixture.componentRef.setInput('bindings', bindings);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const base: WaTemplateDesign = {
    name: 'promo',
    language: 'es',
    category: 'MARKETING',
    header: null,
    body: { text: 'Hola {{1}}', examples: ['Ana'] },
    footer: null,
    buttons: [],
  };

  it('la vista previa muestra las tarjetas con su texto y sus botones', () => {
    const host = preview(
      {
        ...base,
        format: 'CAROUSEL',
        carousel: {
          cards: [1, 2].map((n) => ({
            header: { format: 'IMAGE' as const, media_url: '' },
            body: { text: `Tarjeta {{1}} ${n}`, examples: ['Ana'] },
            buttons: [{ type: 'QUICK_REPLY' as const, text: 'Lo quiero' }],
          })),
        },
      },
      { body: [], cards: [{ body: ['customer.first_name'] }] },
    );
    const cards = host.querySelector('[data-testid="wa-preview-cards"]');
    expect(cards?.children.length).toBe(2);
    expect(cards?.textContent).toContain('Lo quiero');
    expect(cards?.textContent).toContain('Tarjeta Ana 2');
  });

  it('la vista previa de la oferta muestra el título y cuándo termina', () => {
    const host = preview(
      { ...base, format: 'LIMITED_TIME_OFFER', limited_time_offer: { text: 'Solo hoy', has_expiration: true } },
      { offer_expiration_hours: 48 },
    );
    const offer = host.querySelector('[data-testid="wa-preview-offer"]');
    expect(offer?.textContent).toContain('Solo hoy');
    expect(offer?.textContent).toContain('48 h');
  });
});
