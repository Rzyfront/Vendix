import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { WaTemplateBindings, WaTemplateDesign } from '../../../../../../../shared/constants/whatsapp-templates';
import { WhatsappTemplatePreviewComponent } from './whatsapp-template-preview.component';

const STANDARD: WaTemplateDesign = {
  name: 'pedido_listo',
  language: 'es',
  category: 'UTILITY',
  header: { format: 'TEXT', text: 'Hola {{1}}', example: 'Ana' },
  body: { text: 'Tu pedido {{1}} de {{2}} está listo.', examples: ['#1024', 'Mi Tienda'] },
  footer: { text: 'Responde STOP para no recibir más mensajes' },
  buttons: [
    { type: 'QUICK_REPLY', text: 'Gracias' },
    { type: 'URL', text: 'Ver pedido', url: 'https://tienda.vendix.com/pedido/{{1}}' },
    { type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+573001112233' },
    { type: 'COPY_CODE', example: 'ABC123' },
  ],
};

/** QUI-1199 P16 · B8: the WhatsApp editor previews the template as a chat message. */
describe('WhatsappTemplatePreviewComponent (QUI-1199 P16)', () => {
  let fixture: ComponentFixture<WhatsappTemplatePreviewComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [WhatsappTemplatePreviewComponent] }).compileComponents();
    fixture = TestBed.createComponent(WhatsappTemplatePreviewComponent);
  });

  function render(design: WaTemplateDesign, bindings: WaTemplateBindings | null = null): HTMLElement {
    fixture.componentRef.setInput('design', design);
    fixture.componentRef.setInput('bindings', bindings);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const lines = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('.bubble p:not([data-testid="wa-preview-time"])')).map((p) => p.textContent!.trim());
  const buttons = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('[data-testid="wa-preview-buttons"] > div')).map((button) => ({
      label: button.textContent!.trim(),
      hasIcon: button.querySelector('app-icon') !== null,
    }));

  it('pinta encabezado, cuerpo con los ejemplos, pie y botones como una burbuja de chat', () => {
    const host = render(STANDARD);
    const chat = host.querySelector('[data-testid="wa-preview"]')!;
    expect(chat.getAttribute('role')).toBe('group');
    expect(chat.getAttribute('aria-label')).toBe('Vista previa del mensaje');
    expect(lines(host)).toEqual([
      'Hola Ana',
      'Tu pedido #1024 de Mi Tienda está listo.',
      'Responde STOP para no recibir más mensajes',
    ]);
    expect(buttons(host).map((button) => button.label)).toEqual(['Gracias', 'Ver pedido', 'Llamar', 'Copiar código']);
    expect(buttons(host).every((button) => button.hasIcon)).toBeTrue();
  });

  it('r4 H8 · el cuerpo sale con el formato de WhatsApp (sin los símbolos) y la burbuja lleva la hora', () => {
    const host = render({ ...STANDARD, body: { text: 'Hola *{{1}}*, tu pedido _está listo_ ~mañana~ ```A-1```', examples: ['Ana'] } });
    const body = host.querySelector('[data-testid="wa-preview-body"]')!;
    expect(body.textContent).toBe('Hola Ana, tu pedido está listo mañana A-1');
    const styled = (cls: string) => Array.from(body.querySelectorAll(`span.${cls}`)).map((span) => span.textContent);
    expect(styled('font-bold')).toEqual(['Ana']);
    expect(styled('italic')).toEqual(['está listo']);
    expect(styled('line-through')).toEqual(['mañana']);
    expect(styled('font-mono')).toEqual(['A-1']);
    expect(body.innerHTML).not.toContain('<strong');
    expect(host.querySelector('[data-testid="wa-preview-time"]')!.textContent!.trim()).toMatch(/\d{1,2}:\d{2}/);
  });

  it('una variable ligada a un dato de la tienda muestra su valor de ejemplo del catálogo', () => {
    const host = render(STANDARD, { header: 'customer.first_name', body: ['', 'store.name'], buttons: [] });
    expect(lines(host)).toEqual([
      'Hola María',
      'Tu pedido #1024 de Tienda Demo está listo.',
      'Responde STOP para no recibir más mensajes',
    ]);
  });

  it('se actualiza en vivo al cambiar el diseño', () => {
    const host = render(STANDARD);
    render({ ...STANDARD, body: { text: 'Pedido {{1}} enviado.', examples: ['#2048'] }, footer: null, buttons: [] });
    expect(lines(host)).toEqual(['Hola Ana', 'Pedido #2048 enviado.']);
    expect(buttons(host)).toEqual([]);
  });

  it('sin cuerpo explica dónde aparecerá el mensaje', () => {
    const host = render({ ...STANDARD, header: null, body: { text: '', examples: [] }, footer: null });
    expect(host.textContent).toContain('El cuerpo del mensaje aparecerá aquí.');
  });

  it('un encabezado de imagen muestra la imagen con texto alternativo', () => {
    const host = render({
      ...STANDARD,
      header: { format: 'IMAGE', media_url: 'https://cdn.vendix.com/promo.jpg', filename: 'promo.jpg' },
    });
    const image = host.querySelector('[data-testid="wa-preview-image"]') as HTMLImageElement;
    expect(image.src).toBe('https://cdn.vendix.com/promo.jpg');
    expect(image.alt).toBe('promo.jpg');
  });

  it('autenticación usa el texto fijo de Meta con el código y el botón de copiar, sin pie', () => {
    const host = render({
      ...STANDARD,
      category: 'AUTHENTICATION',
      authentication: { security_recommendation: true, code_expiration_minutes: 10, button_text: 'Copiar código' },
    });
    expect(host.textContent).toContain('123456');
    expect(host.textContent).not.toContain('Responde STOP');
    expect(buttons(host).map((button) => button.label)).toEqual(['Copiar código']);
  });

  it('en miniatura pinta el mismo mensaje a la mitad, recortado y fuera del teclado', () => {
    const host = render(STANDARD);
    expect(host.hasAttribute('inert')).toBeFalse();

    fixture.componentRef.setInput('thumbnail', true);
    fixture.detectChanges();
    host.style.width = '128px';
    host.style.height = '144px';
    expect(host.hasAttribute('inert')).toBeTrue();
    expect(lines(host)).toContain('Tu pedido #1024 de Mi Tienda está listo.');
    expect(getComputedStyle(host).overflow).toBe('hidden');
    const chat = host.querySelector<HTMLElement>('[data-testid="wa-preview"]')!;
    expect(chat.offsetWidth).toBe(256);
    expect(Math.round(chat.getBoundingClientRect().width)).toBe(128);
  });
});
