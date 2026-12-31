import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { NEVER, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../../../../../core/services/menu-filter.service';
import { ModalComponent } from '../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { phoneLayout } from '../../../../../../../shared/testing/phone-layout';
import { CrmInboxService } from '../crm-inbox.service';
import { CrmInboxTemplate, CrmInboxTemplates, CrmTemplateInput } from '../crm-inbox.interface';
import { TemplatePickerModalComponent } from './template-picker-modal.component';

const PROMO: CrmInboxTemplate = {
  id: 31,
  name: 'promo_sistema_ventas_restaurantes',
  language: 'es_CO',
  category: 'MARKETING',
  design: {
    name: 'promo_sistema_ventas_restaurantes',
    language: 'es_CO',
    category: 'MARKETING',
    header: null,
    body: { text: 'Hola {{1}}, conoce la facturación para {{2}} hoy.', examples: ['María', 'tu negocio'] },
    footer: null,
    buttons: [],
  },
  fields: [
    { key: 'body.0', label: 'Variable 1 · Cliente: Nombre', example: 'María', value: 'Ana' },
    { key: 'body.1', label: 'Variable 2', example: 'tu negocio', value: '' },
  ],
};
const SIMPLE: CrmInboxTemplate = {
  ...PROMO,
  id: 32,
  name: 'horario_navidad',
  category: 'UTILITY',
  design: { ...PROMO.design, body: { text: 'Abrimos *hasta las 8*.', examples: [] } },
  fields: [],
};
const CATALOG: CrmInboxTemplates = { connected: true, hidden_count: 0, templates: [PROMO, SIMPLE] };

/** The profile of the customer opens the picker from inside its own modal. */
@Component({
  imports: [ModalComponent, TemplatePickerModalComponent],
  template: `
    <app-modal [isOpen]="true" title="Enviar WhatsApp" size="sm">
      <app-crm-template-picker-modal [isOpen]="true" [conversationId]="5"></app-crm-template-picker-modal>
    </app-modal>
  `,
})
class ProfileHostComponent {}

describe('TemplatePickerModalComponent (QUI-1337)', () => {
  let fixture: ComponentFixture<unknown>;
  let inbox: jasmine.SpyObj<CrmInboxService>;
  let picked: CrmTemplateInput[];
  /** The window of the picker: it opens from the page, not from its component. */
  const host = () =>
    document.querySelector('[data-testid="template-picker"]')!.closest<HTMLElement>('[data-vendix-modal-wrapper]')!;
  const find = <T extends HTMLElement>(selector: string) => host().querySelector<T>(selector);
  const button = (text: string) =>
    Array.from(host().querySelectorAll('button')).find((b) => b.textContent?.includes(text))!;

  const options = () => Array.from(host().querySelectorAll<HTMLButtonElement>('[data-testid="template-option"]'));
  /** The message in full size, not the miniatures of the list. */
  const message = () => find('[data-testid="template-details"] [data-testid="wa-preview-body"]');

  /** The page of Karma lives in a frame: its width decides the breakpoints. */
  const frame = window.frameElement as HTMLElement | null;
  const frameStyle = frame?.getAttribute('style') ?? null;
  function windowWidth(width: number) {
    frame!.style.width = `${width}px`;
    expect(window.innerWidth).toBe(width);
  }
  afterEach(() => {
    if (frameStyle === null) frame?.removeAttribute('style');
    else frame?.setAttribute('style', frameStyle);
  });

  async function settle() {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    await fixture.whenStable();
  }

  function configure(response: ReturnType<CrmInboxService['templates']>, canOpenTemplates = true) {
    inbox = jasmine.createSpyObj<CrmInboxService>('CrmInboxService', ['templates']);
    inbox.templates.and.returnValue(response);
    TestBed.configureTestingModule({
      imports: [TemplatePickerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CrmInboxService, useValue: inbox },
        { provide: AuthFacade, useValue: { isOwner: () => false, hasPermission: () => canOpenTemplates } },
        { provide: MenuFilterService, useValue: { isPanelPathVisible: () => true } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('comma_dot'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: String,
          },
        },
      ],
    });
  }

  async function open(response: ReturnType<CrmInboxService['templates']>, canOpenTemplates = true) {
    configure(response, canOpenTemplates);
    const picker = TestBed.createComponent(TemplatePickerModalComponent);
    fixture = picker;
    picker.componentRef.setInput('conversationId', 5);
    picker.componentRef.setInput('isOpen', true);
    picked = [];
    picker.componentInstance.picked.subscribe((value) => picked.push(value));
    await settle();
  }

  async function search(text: string) {
    const box = find<HTMLInputElement>('input[placeholder^="Escribe parte"]')!;
    box.value = text;
    box.dispatchEvent(new Event('input'));
    // The search box waits for a pause in the typing.
    await new Promise((resolve) => setTimeout(resolve, 320));
    await settle();
    return options();
  }

  it('busca por nombre o por texto sin acentos y muestra categoría, idioma y extracto', async () => {
    await open(of(CATALOG));
    expect(inbox.templates).toHaveBeenCalledOnceWith(5);
    expect((await search('')).length).toBe(2);
    const noMatch = find('[data-testid="templates-no-match"][role="status"]')!;
    expect(noMatch.textContent).toBe('');

    const [byText, ...rest] = await search('facturacion');
    expect(rest.length).toBe(0);
    expect(byText.textContent).toContain('promo_sistema_ventas_restaurantes');
    expect(byText.textContent).toContain('Marketing · Español (Colombia)');
    expect(byText.textContent).toContain('Hola …, conoce la facturación');

    const [byName, ...others] = await search('horario navidad');
    expect(others.length).toBe(0);
    // Without the marks of the format of WhatsApp.
    expect(byName.textContent).toContain('Abrimos hasta las 8.');
    expect(byName.textContent).not.toContain('*');
    expect((await search('zzz')).length).toBe(0);
    expect(noMatch.textContent).toContain('Ninguna plantilla coincide');
    // The same live region of the start, so that a screen reader announces it.
    expect(find('[data-testid="templates-no-match"]')).toBe(noMatch);
  });

  it('toma el idioma de la plantilla, no deja enviar incompleta y previsualiza lo escrito', async () => {
    await open(of(CATALOG));
    (await search('restaurantes'))[0].click();
    await settle();

    expect(find('[data-testid="template-language"]')!.textContent).toContain('Español (Colombia)');
    const inputs = Array.from(host().querySelectorAll<HTMLInputElement>('[data-testid="template-fields"] input'));
    expect(inputs.map((input) => input.value)).toEqual(['Ana', '']);
    expect(message()!.textContent).toBe(
      'Hola Ana, conoce la facturación para {{2}} hoy.',
    );
    expect(button('Enviar plantilla').disabled).toBeTrue();
    expect(find('[data-testid="template-incomplete"]')).not.toBeNull();

    inputs[1].value = ' restaurantes ';
    inputs[1].dispatchEvent(new Event('input'));
    await settle();
    expect(message()!.textContent).toBe(
      'Hola Ana, conoce la facturación para restaurantes hoy.',
    );
    button('Enviar plantilla').click();
    expect(picked).toEqual([
      { name: PROMO.name, language: 'es_CO', variables: ['Ana', 'restaurantes'] },
    ]);
  });

  it('QUI-1495: una de publicidad fuera del horario dice cuándo saldrá antes de enviarla', async () => {
    const wait = () => find('[data-testid="template-advertising-wait"]');
    await open(of({ ...CATALOG, advertising_waits_until: '2026-10-26T12:00:00Z' }));
    (await search('restaurantes'))[0].click();
    await settle();
    expect(wait()!.textContent).toMatch(/lunes.*26 de octubre.*7:00/);

    (await search('horario'))[0].click();
    await settle();
    expect(wait()).toBeNull();
  });

  it('QUI-1495: dentro del horario no avisa nada', async () => {
    await open(of({ ...CATALOG, advertising_waits_until: null }));
    (await search('restaurantes'))[0].click();
    await settle();
    expect(find('[data-testid="template-advertising-wait"]')).toBeNull();
  });

  it('las variables fuera del cuerpo viajan con su clave', async () => {
    const template: CrmInboxTemplate = {
      ...PROMO,
      fields: [
        { key: 'header', label: 'Encabezado', example: '', value: 'Ana' },
        { key: 'body.0', label: 'Variable 1', example: '', value: 'uno' },
        { key: 'body.1', label: 'Variable 2', example: '', value: 'dos' },
        { key: 'button.0', label: 'Final del enlace', example: '', value: 'promo' },
      ],
    };
    await open(of({ ...CATALOG, templates: [template] }));
    (await search(''))[0].click();
    await settle();
    button('Enviar plantilla').click();
    expect(picked).toEqual([
      {
        name: PROMO.name,
        language: 'es_CO',
        variables: ['uno', 'dos'],
        parameters: [
          { key: 'header', value: 'Ana' },
          { key: 'button.0', value: 'promo' },
        ],
      },
    ]);
  });

  it('una plantilla sin variables queda lista al elegirla', async () => {
    await open(of(CATALOG));
    (await search('horario'))[0].click();
    await settle();
    button('Enviar plantilla').click();
    expect(picked).toEqual([{ name: 'horario_navidad', language: 'es_CO', variables: [] }]);
  });

  it('sin plantillas aprobadas lo explica y enlaza a Plantillas', async () => {
    await open(of({ connected: true, hidden_count: 1, templates: [] }));
    expect(find('[data-testid="templates-empty"]')!.textContent).toContain('no hay plantillas aprobadas');
    expect(find<HTMLAnchorElement>('[data-testid="templates-empty"] a')!.getAttribute('href')).toBe(
      '/admin/settings/templates/whatsapp',
    );
    expect(find('[data-testid="templates-hidden"]')!.textContent).toContain('Una plantilla aprobada no aparece');
    expect(button('Enviar plantilla').disabled).toBeTrue();
  });

  it('quien no puede abrir Plantillas recibe a quién pedirlas, sin enlace', async () => {
    await open(of({ connected: true, hidden_count: 0, templates: [] }), false);
    expect(find('[data-testid="templates-empty"]')!.textContent).toContain('Pide a quien administra');
    expect(find('[data-testid="templates-empty"] a')).toBeNull();
  });

  it('muestra la carga y, si falla, deja reintentar', async () => {
    await open(NEVER);
    expect(find('[data-testid="templates-loading"]')).not.toBeNull();
    TestBed.resetTestingModule();

    await open(throwError(() => new Error('offline')));
    expect(find('[data-testid="templates-error"]')).not.toBeNull();
    inbox.templates.and.returnValue(of(CATALOG));
    button('Reintentar').click();
    await settle();
    expect(options().length).toBe(2);
  });

  it('cada plantilla lleva su miniatura, fuera del teclado, y la elegida se ve completa', async () => {
    await open(of(CATALOG));
    expect(find('[data-testid="template-none-chosen"]')).not.toBeNull();
    expect(message()).toBeNull();
    const miniatures = options().map((option) => option.querySelector<HTMLElement>('app-wa-template-preview')!);
    expect(miniatures.map((miniature) => miniature.hasAttribute('inert'))).toEqual([true, true]);
    expect(miniatures[0].textContent).toContain('Hola María, conoce la facturación para tu negocio hoy.');

    options()[1].click();
    await settle();
    expect(options().map((option) => option.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
    expect(find('[data-testid="template-name"]')!.textContent).toContain('horario_navidad');
    expect(message()!.textContent).toBe('Abrimos hasta las 8.');
    expect(message()!.closest('app-wa-template-preview')!.hasAttribute('inert')).toBeFalse();
  });

  it('volver a tocar la elegida conserva lo escrito', async () => {
    await open(of(CATALOG));
    options()[0].click();
    await settle();
    const input = host().querySelectorAll<HTMLInputElement>('[data-testid="template-fields"] input')[1];
    input.value = 'restaurantes';
    input.dispatchEvent(new Event('input'));
    await settle();
    options()[0].click();
    await settle();
    expect(message()!.textContent).toContain('para restaurantes hoy');
  });

  it('desde el modal del perfil cubre la pantalla, no el recuadro del perfil, y se retira con él', async () => {
    configure(of(CATALOG));
    fixture = TestBed.createComponent(ProfileHostComponent);
    await settle();
    const box = host().getBoundingClientRect();
    expect(Math.round(box.width)).toBe(document.documentElement.clientWidth);
    expect(Math.round(box.height)).toBe(document.documentElement.clientHeight);
    expect(host().querySelector('[role="dialog"]')!.className).toContain('md:max-w-5xl');

    fixture.destroy();
    expect(document.querySelector('[data-testid="template-picker"]')).toBeNull();
  });

  it('en un teléfono de 390 px la lista y la elegida se turnan a pantalla completa', async () => {
    await open(of(CATALOG));
    const phone = (controls: string[]) => phoneLayout(host(), { root: '[role="dialog"]', width: 390, controls });
    const list = '[data-testid="template-list"]';
    const details = '[data-testid="template-details"]';
    // The phone of the helper is 640 px high.
    expect(await phone([list, details])).toEqual({ viewportWidth: 390, height: 640, clipped: [details] });
    options()[0].click();
    await settle();
    expect((await phone([list])).clipped).toEqual([list]);
    expect(find('[data-testid="template-details"]')!.classList).toContain('flex');

    button('Elegir otra').click();
    await settle();
    expect((await phone([list, details])).clipped).toEqual([details]);
    expect(options()[0].getAttribute('aria-pressed')).toBe('true');
  });

  it('en un teléfono solo se puede enviar la plantilla que está a la vista', async () => {
    windowWidth(390);
    await open(of(CATALOG));
    const canSend = () => button('Enviar plantilla').getClientRects().length > 0;
    options()[1].click();
    await settle();
    expect(canSend()).toBeTrue();

    // The chosen one stays chosen, but the search leaves only another in view.
    button('Elegir otra').click();
    await settle();
    expect((await search('restaurantes')).length).toBe(1);
    expect(canSend()).toBeFalse();
    // On a desktop the chosen one is always beside the list.
    windowWidth(1280);
    expect(canSend()).toBeTrue();

    windowWidth(390);
    options()[0].click();
    await settle();
    expect(canSend()).toBeTrue();
  });

  it('al elegir con el teclado el foco pasa a los datos; con el ratón se queda en la lista', async () => {
    windowWidth(1280);
    await open(of(CATALOG));
    options()[0].focus();
    options()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await settle();
    expect(document.activeElement).toBe(options()[0]);

    // Enter or Space on a button is a click without `detail`.
    options()[1].focus();
    options()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await settle();
    expect(document.activeElement).toBe(find('[data-testid="template-details"]'));
  });

  it('en 390 px ni la lista ni la plantilla elegida se salen de la ventana', async () => {
    await open(of(CATALOG));
    const content = find('[data-testid="template-picker"]')!;
    // 390 px minus the padding of the full-screen modal.
    content.style.width = '366px';
    expect(content.scrollWidth).toBeLessThanOrEqual(366);
    options()[0].click();
    await settle();
    expect(message()).not.toBeNull();
    expect(content.scrollWidth).toBeLessThanOrEqual(366);
  });
});
