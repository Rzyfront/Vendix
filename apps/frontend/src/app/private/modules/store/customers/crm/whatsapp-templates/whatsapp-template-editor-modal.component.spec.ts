import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { WhatsappTemplateEditorModalComponent } from './whatsapp-template-editor-modal.component';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import { WhatsappTemplateDesignChatService } from './whatsapp-template-design-chat.service';
import { WaTemplateRow } from './whatsapp-templates.interface';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';

function row(overrides: Partial<WaTemplateRow> = {}): WaTemplateRow {
  return {
    id: 7,
    name: 'oferta',
    language: 'es',
    category: 'MARKETING',
    status: 'DRAFT',
    design: {
      name: 'oferta',
      language: 'es',
      category: 'MARKETING',
      header: null,
      body: { text: 'Hola {{1}}, en {{2}} hay oferta.', examples: ['Laura', 'Tienda'] },
      footer: null,
      buttons: [],
    },
    variable_bindings: { header: '', body: ['customer.first_name', ''], buttons: [] },
    rejection_reason: null,
    send_blocker: null,
    editable_in_vendix: true,
    meta_template_id: null,
    submitted_at: null,
    synced_at: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

describe('WhatsappTemplateEditorModalComponent', () => {
  const api = {
    create: jasmine.createSpy('create'),
    update: jasmine.createSpy('update'),
    submit: jasmine.createSpy('submit'),
    uploadMedia: jasmine.createSpy('uploadMedia'),
  };

  let lastFixture: ComponentFixture<WhatsappTemplateEditorModalComponent>;

  function setup(template: WaTemplateRow | null) {
    TestBed.configureTestingModule({
      imports: [WhatsappTemplateEditorModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: {} }),
        { provide: WhatsappTemplatesService, useValue: api },
        { provide: WhatsappTemplateDesignChatService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { vexEnabled: () => false } },
        { provide: AuthFacade, useValue: { isOwner: () => true, isAdmin: () => false } },
        { provide: PlanPaywallService, useValue: { requireFeature: () => true } },
      ],
    });
    const fixture = TestBed.createComponent(WhatsappTemplateEditorModalComponent);
    fixture.componentRef.setInput('template', template);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    lastFixture = fixture;
    return fixture.componentInstance as unknown as Record<string, any>;
  }

  beforeEach(() => {
    Object.values(api).forEach((spy) => spy.calls.reset());
    api.create.and.callFake((payload: unknown) => of({ ...row(), payload }));
    api.update.and.callFake((_id: number, payload: unknown) => of({ ...row(), payload }));
  });

  it('loads the bindings object and saves it as an object', async () => {
    const cmp = setup(row());
    expect(cmp['bindingAt'](0)).toBe('customer.first_name');
    cmp['setBinding'](1, 'store.name');
    await cmp['saveDraft']();
    const payload = api.update.calls.mostRecent().args[1];
    expect(payload.variable_bindings).toEqual({
      header: '',
      body: ['customer.first_name', 'store.name'],
      buttons: [],
    });
  });

  it('QUI-1199 · E-W4 · tope de 10 variables: no inserta la 11, avisa y no guarda un borrador que lo supera', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `dato {{${i + 1}}}`).join(', ');
    const cmp = setup(row());
    cmp['setBodyText'](`Hola ${ten} fin.`);
    lastFixture.detectChanges();
    expect(cmp['variableRows']().length).toBe(10);
    cmp['insertVariable']();
    expect(cmp['bodyText']()).not.toContain('{{11}}');
    expect(lastFixture.nativeElement.textContent).toContain('Máximo 10 variables en el cuerpo');

    cmp['setBodyText'](`Hola ${ten}, y {{11}} fin.`);
    await cmp['saveDraft']();
    expect(api.update).not.toHaveBeenCalled();
    lastFixture.detectChanges();
    expect(lastFixture.nativeElement.textContent).toContain('El cuerpo admite hasta 10 variables; tiene 11.');
    expect(cmp['variableRows']().length).toBe(10);
  });

  it('accepts the old string[] shape', () => {
    const cmp = setup(row({ variable_bindings: ['{first_name}'] as any }));
    expect(cmp['bindingAt'](0)).toBe('customer.first_name');
  });

  it('authentication hides the body and sends the authentication design', async () => {
    const cmp = setup(row());
    cmp['setCategory']('AUTHENTICATION');
    cmp['authExpiry'].set('10');
    expect(cmp['isAuth']()).toBeTrue();
    await cmp['saveDraft']();
    const design = api.update.calls.mostRecent().args[1].design;
    expect(design.category).toBe('AUTHENTICATION');
    expect(design.authentication).toEqual({
      security_recommendation: true,
      code_expiration_minutes: 10,
      button_text: 'Copiar código',
    });
    expect(design.buttons).toEqual([]);
    expect(api.update.calls.mostRecent().args[1].variable_bindings).toEqual({
      header: '',
      body: [],
      buttons: [],
    });
  });

  it('uploading media fills the header and saves it without the signed URL', async () => {
    api.uploadMedia.and.returnValue(
      of({ format: 'IMAGE', media_handle: 'h1', media_key: 'k1', media_url: 'https://s/x', filename: 'a.png' }),
    );
    const cmp = setup(row());
    cmp['setHeaderKind']('IMAGE');
    const file = new File(['x'], 'a.png', { type: 'image/png' });
    await cmp['onMediaPicked']({ target: { files: [file], value: '' } } as unknown as Event);
    expect(api.uploadMedia).toHaveBeenCalledWith(file, 'IMAGE');
    expect(cmp['design']().header).toEqual(
      jasmine.objectContaining({ format: 'IMAGE', media_handle: 'h1', media_key: 'k1' }),
    );
    await cmp['saveDraft']();
    const header = api.update.calls.mostRecent().args[1].design.header;
    expect(header).toEqual({ format: 'IMAGE', media_handle: 'h1', media_key: 'k1', filename: 'a.png' });
  });

  it('rejects a file of the wrong type before uploading', async () => {
    const cmp = setup(row());
    cmp['setHeaderKind']('IMAGE');
    const file = new File(['x'], 'a.gif', { type: 'image/gif' });
    await cmp['onMediaPicked']({ target: { files: [file], value: '' } } as unknown as Event);
    expect(api.uploadMedia).not.toHaveBeenCalled();
    expect(cmp['mediaError']()).toContain('JPG o PNG');
  });

  describe('QUI-1132 · P2-3 · carrusel y oferta por tiempo limitado', () => {
    const media = (n: number) => ({
      media_handle: `h${n}`,
      media_key: `k${n}`,
      media_url: `https://s/${n}`,
      filename: `c${n}.png`,
    });
    const filledCard = (n: number) => ({
      media: media(n),
      text: `Tarjeta ${n} para {{1}}`,
      examples: ['Ana'],
      bindings: [n === 1 ? 'customer.first_name' : ''],
      buttons: [{ type: 'URL', text: 'Ver', url: 'https://tienda.co/p/{{1}}', example: 'https://tienda.co/p/42', phone_number: '' }],
      button_bindings: ['order.number'],
    });

    it('el carrusel arranca con dos tarjetas y se guarda con su archivo, sin URL firmada, y sus datos por tarjeta', async () => {
      const cmp = setup(row());
      cmp['setFormat']('CAROUSEL');
      expect(cmp['cards']().length).toBe(2);
      cmp['cards'].set([filledCard(1), filledCard(2)]);
      expect(cmp['issues']()).toEqual([]);

      await cmp['saveDraft']();
      const payload = api.update.calls.mostRecent().args[1];
      expect(payload.design.format).toBe('CAROUSEL');
      expect(payload.design.header).toBeNull();
      expect(payload.design.footer).toBeNull();
      expect(payload.design.buttons).toEqual([]);
      expect(payload.design.carousel.cards[0]).toEqual({
        header: { format: 'IMAGE', media_handle: 'h1', media_key: 'k1', filename: 'c1.png' },
        body: { text: 'Tarjeta 1 para {{1}}', examples: ['Ana'] },
        buttons: [{ type: 'URL', text: 'Ver', url: 'https://tienda.co/p/{{1}}', example: 'https://tienda.co/p/42' }],
      });
      expect(payload.variable_bindings).toEqual({
        header: '',
        body: ['customer.first_name', ''],
        buttons: [],
        cards: [
          { body: ['customer.first_name'], buttons: ['order.number'] },
          { body: [''], buttons: ['order.number'] },
        ],
      });
    });

    it('al abrir un carrusel guardado recupera tarjetas, archivo y datos', () => {
      const design = {
        ...row().design,
        format: 'CAROUSEL' as const,
        carousel: {
          cards: [1, 2].map((n) => ({
            header: { format: 'VIDEO' as const, media_handle: `h${n}`, media_key: `k${n}`, media_url: `https://s/${n}`, filename: `c${n}.mp4` },
            body: { text: `Tarjeta ${n}`, examples: [] },
            buttons: [{ type: 'QUICK_REPLY' as const, text: 'Lo quiero' }],
          })),
        },
      };
      const cmp = setup(
        row({
          design,
          variable_bindings: {
            header: '',
            body: ['customer.first_name', ''],
            buttons: [],
            cards: [{ body: [], buttons: [''] }, { body: [], buttons: [''] }],
          },
        }),
      );
      expect(cmp['format']()).toBe('CAROUSEL');
      expect(cmp['cardFormat']()).toBe('VIDEO');
      expect(cmp['cards']().map((c: { media: { media_key: string } }) => c.media.media_key)).toEqual(['k1', 'k2']);
      expect(cmp['design']().carousel.cards[1].header).toEqual(
        jasmine.objectContaining({ format: 'VIDEO', media_key: 'k2' }),
      );
    });

    it('muestra las tarjetas en lugar del encabezado y los botones, y la sección de la oferta', () => {
      const cmp = setup(row());
      cmp['setFormat']('CAROUSEL');
      lastFixture.detectChanges();
      const host = lastFixture.nativeElement as HTMLElement;
      expect(host.querySelector('app-wa-carousel-editor')).not.toBeNull();
      expect(host.querySelectorAll('[data-testid^="wa-carousel-card-"]').length).toBe(2);
      expect(host.querySelector('[data-testid="wa-media-section"]')).toBeNull();

      cmp['setFormat']('LIMITED_TIME_OFFER');
      lastFixture.detectChanges();
      expect(host.querySelector('app-wa-carousel-editor')).toBeNull();
      expect(host.querySelector('[data-testid="wa-offer-section"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="wa-offer-hours"]')).not.toBeNull();
    });

    it('fuera de marketing el formato vuelve a estándar', () => {
      const cmp = setup(row());
      cmp['setFormat']('CAROUSEL');
      cmp['setCategory']('UTILITY');
      expect(cmp['format']()).toBe('STANDARD');
      expect(cmp['design']().format).toBeUndefined();
    });

    it('la oferta propone código y enlace, guarda título, cuenta regresiva y horas, y rechaza horas fuera de rango', async () => {
      const cmp = setup(row());
      cmp['setFormat']('LIMITED_TIME_OFFER');
      expect(cmp['buttons']().map((b: { type: string }) => b.type)).toEqual(['COPY_CODE', 'URL']);
      expect(cmp['headerKindOptions']().map((o: { value: string }) => o.value)).toEqual(['NONE', 'IMAGE', 'VIDEO']);
      expect(cmp['buttonTypeOptions']().map((o: { value: string }) => o.value)).toEqual(['URL', 'COPY_CODE']);
      cmp['setOfferText']('Solo hoy');
      cmp['patchButton'](0, 'example', 'NAVIDAD20');
      cmp['patchButton'](1, 'text', 'Comprar');
      cmp['patchButton'](1, 'url', 'https://tienda.co');
      cmp['setOfferHours'](48);
      expect(cmp['issues']()).toEqual([]);

      await cmp['saveDraft']();
      const payload = api.update.calls.mostRecent().args[1];
      expect(payload.design.format).toBe('LIMITED_TIME_OFFER');
      expect(payload.design.limited_time_offer).toEqual({ text: 'Solo hoy', has_expiration: true });
      expect(payload.design.footer).toBeNull();
      expect(payload.variable_bindings.offer_expiration_hours).toBe(48);

      cmp['setOfferHours'](0);
      expect(cmp['issues']().map((i: { field: string }) => i.field)).toContain('variable_bindings.offer_expiration_hours');
      cmp['setOfferExpires'](false);
      expect(cmp['issues']()).toEqual([]);
    });
  });
});
