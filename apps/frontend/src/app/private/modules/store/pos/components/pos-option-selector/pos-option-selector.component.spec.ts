import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import {
  PosOptionSelection,
  PosProductOption,
  PosProductOptionGroup,
} from '../../services/pos-product-options.service';
import { isCheckoutShortcutTarget } from '../../utils/pos-checkout-keys.util';
import { PosOptionSelectorComponent } from './pos-option-selector.component';

/**
 * QUI-994 (devuelto por QA) — Como cajero de una repostería en el POS, quiero
 * ver la miniatura de cada adición, o un ícono visible cuando el producto no
 * tiene foto, para reconocer la adición sin leer solo el nombre.
 *
 * El defecto: el ícono de respaldo estaba en el DOM pero pintado con el mismo
 * color que el fondo del recuadro (`bg-muted` = `text-text-secondary`), así que
 * se veía un cuadro gris vacío. Las pruebas miden los colores ya calculados
 * con los estilos globales, igual que lo midió QA en el navegador.
 */
describe('PosOptionSelectorComponent — miniatura de la adición', () => {
  const option = (
    id: number,
    name: string,
    imageUrl: string | null,
  ): PosProductOption => ({
    id,
    name,
    price_delta: 0,
    component_product: { id: 100 + id, name, image_url: imageUrl },
  });

  const group = (options: PosProductOption[]): PosProductOptionGroup => ({
    id: 1,
    name: 'Frutas',
    min_select: 0,
    max_select: 2,
    is_required: false,
    scope: 'per_unit',
    options,
  });

  const render = async (
    options: PosProductOption[],
  ): Promise<ComponentFixture<PosOptionSelectorComponent>> => {
    TestBed.configureTestingModule({
      imports: [PosOptionSelectorComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (value: number) => `$${value}`,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(PosOptionSelectorComponent);
    fixture.componentRef.setInput('productName', 'Torta de vainilla por encargo');
    fixture.componentRef.setInput('groups', [group(options)]);
    fixture.componentRef.setInput('basePrice', 78000);
    await fixture.whenStable();
    return fixture;
  };

  /** Recuadro de la miniatura dentro del botón de la adición `name`. */
  const thumbOf = (
    fixture: ComponentFixture<PosOptionSelectorComponent>,
    name: string,
  ): HTMLElement => {
    const buttons = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        'button[aria-pressed]',
      ),
    );
    const button = buttons.find((b) => b.textContent?.includes(name));
    expect(button).withContext(`botón de la adición ${name}`).toBeTruthy();
    const thumb = button!.querySelector<HTMLElement>('[data-testid="option-thumb"]');
    expect(thumb).withContext(`miniatura de ${name}`).toBeTruthy();
    return thumb!;
  };

  const rgb = (value: string): [number, number, number] => {
    const match = value.match(/rgba?\(([^)]+)\)/);
    expect(match).withContext(`color calculado "${value}"`).toBeTruthy();
    const [r, g, b] = match![1].split(',').map((part) => parseFloat(part));
    return [r, g, b];
  };

  /** Contraste WCAG entre dos colores sRGB opacos. */
  const contrast = (a: string, b: string): number => {
    const luminance = (color: string) => {
      const [r, g, bl] = rgb(color).map((channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  /** Color con el que se pinta el trazo del ícono y fondo del recuadro. */
  const fallbackColors = (thumb: HTMLElement) => {
    const svg = thumb.querySelector('app-icon svg') as SVGElement | null;
    expect(svg).withContext('svg del ícono de respaldo').toBeTruthy();
    return {
      icon: getComputedStyle(svg!).color,
      background: getComputedStyle(thumb).backgroundColor,
    };
  };

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('sin imagen muestra el ícono de respaldo con clases de contraste del design system', async () => {
    const fixture = await render([option(3, 'Fresas', null)]);
    const thumb = thumbOf(fixture, 'Fresas');

    expect(thumb.querySelector('img')).toBeNull();
    const icon = thumb.querySelector('app-icon');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('name')).toBe('image');
    expect(icon!.classList).toContain('text-text-secondary');
    // Recuadro neutro como la grilla de productos del POS, no el gris del texto.
    expect(thumb.classList).toContain('bg-surface-secondary');
    expect(thumb.classList).toContain('border-border');
    expect(thumb.classList).not.toContain('bg-muted');
  });

  it('sin imagen el ícono se distingue del fondo en tema claro', async () => {
    const fixture = await render([option(3, 'Fresas', null)]);
    const { icon, background } = fallbackColors(thumbOf(fixture, 'Fresas'));

    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    expect(icon).not.toBe(background);
    expect(contrast(icon, background)).toBeGreaterThan(2);
  });

  it('sin imagen el ícono se distingue del fondo en tema oscuro', async () => {
    document.documentElement.setAttribute('data-theme', 'dark');
    const fixture = await render([option(3, 'Fresas', null)]);
    const { icon, background } = fallbackColors(thumbOf(fixture, 'Fresas'));

    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    expect(icon).not.toBe(background);
    expect(contrast(icon, background)).toBeGreaterThan(3);
  });

  it('con imagen muestra la miniatura del producto y no el ícono', async () => {
    const fixture = await render([
      option(5, 'Vela de número', 'https://cdn.example/vela.webp'),
      option(3, 'Fresas', null),
    ]);
    const thumb = thumbOf(fixture, 'Vela de número');

    const img = thumb.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('https://cdn.example/vela.webp');
    expect(img!.getAttribute('alt')).toBe('Vela de número');
    expect(thumb.querySelector('app-icon')).toBeNull();
  });
});

/**
 * QUI-1325 — Como cajero o mesero, quiero buscar por nombre dentro de las
 * adiciones de un producto cuando son muchas, para encontrar rápido la que
 * pide el cliente.
 */
describe('PosOptionSelectorComponent — buscador de adiciones (QUI-1325)', () => {
  const group = (
    id: number,
    name: string,
    names: string[],
    rules: Partial<PosProductOptionGroup> = {},
  ): PosProductOptionGroup => ({
    id,
    name,
    min_select: 0,
    max_select: 0,
    is_required: false,
    scope: 'per_unit',
    options: names.map((optionName, index) => ({
      id: id * 100 + index,
      name: optionName,
      price_delta: 1000,
    })),
    ...rules,
  });

  const sauces = (rules: Partial<PosProductOptionGroup> = {}) =>
    group(1, 'Salsas', ['Piña', 'Ají dulce', 'Limón'], rules);
  const extras = (rules: Partial<PosProductOptionGroup> = {}) =>
    group(2, 'Extras', ['Queso', 'Tocineta', 'Maíz dulce'], rules);

  let fixture: ComponentFixture<PosOptionSelectorComponent>;
  let el: HTMLElement;
  let confirmed: PosOptionSelection[];

  const render = async (groups: PosProductOptionGroup[]): Promise<void> => {
    TestBed.configureTestingModule({
      imports: [PosOptionSelectorComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (value: number) => `$${value}`,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(PosOptionSelectorComponent);
    fixture.componentRef.setInput('productName', 'Hamburguesa');
    fixture.componentRef.setInput('groups', groups);
    fixture.componentRef.setInput('basePrice', 20000);
    confirmed = [];
    fixture.componentInstance.confirmed.subscribe((value) => confirmed.push(value));
    el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();
  };

  const searchInput = () => el.querySelector<HTMLInputElement>('app-inputsearch input');

  /** Espera el debounce (0 ms) del buscador compartido y el repintado. */
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fixture.whenStable();
  };

  const type = async (text: string): Promise<void> => {
    const input = searchInput()!;
    input.value = text;
    input.dispatchEvent(new Event('input'));
    await settle();
  };

  const optionButtons = () =>
    Array.from(el.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'));
  const optionButton = (name: string) =>
    optionButtons().find((b) => b.textContent?.includes(name))!;
  const visibleNames = () =>
    optionButtons().map((b) => b.querySelector('span.flex-1')!.textContent!.trim());
  const visibleGroups = () =>
    Array.from(el.querySelectorAll('section h4')).map((h) => h.textContent!.trim());
  const pick = async (name: string): Promise<void> => {
    optionButton(name).click();
    await fixture.whenStable();
  };
  const confirmButton = () =>
    Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Agregar'),
    )!;

  it('con 5 adiciones en total no muestra el buscador', async () => {
    await render([sauces(), group(2, 'Extras', ['Queso', 'Tocineta'])]);

    expect(searchInput()).toBeNull();
    expect(visibleNames().length).toBe(5);
  });

  it('con 6 adiciones sumando todos los grupos muestra el buscador', async () => {
    await render([sauces(), extras()]);

    expect(searchInput()).not.toBeNull();
    expect(searchInput()!.getAttribute('aria-label')).toBe('Buscar adición');
    expect(visibleNames().length).toBe(6);
  });

  it('filtra sin distinguir mayúsculas ni tildes y oculta los grupos sin coincidencias', async () => {
    await render([sauces(), extras()]);

    await type('LIMON');
    expect(visibleNames()).toEqual(['Limón']);
    expect(visibleGroups()).toEqual(['Salsas']);

    await type('dúlce');
    expect(visibleNames()).toEqual(['Ají dulce', 'Maíz dulce']);
    expect(visibleGroups()).toEqual(['Salsas', 'Extras']);
  });

  it('sin coincidencias muestra «Sin resultados» y al limpiar vuelven todas', async () => {
    await render([sauces(), extras()]);

    await type('chocolate');
    expect(visibleNames()).toEqual([]);
    expect(el.textContent).toContain('Sin resultados');

    el.querySelector<HTMLButtonElement>('button[aria-label="Limpiar búsqueda"]')!.click();
    await settle();
    expect(visibleNames().length).toBe(6);
    expect(el.textContent).not.toContain('Sin resultados');
  });

  it('conserva lo elegido, su nota y el precio al filtrar y al limpiar', async () => {
    await render([sauces(), extras()]);
    await pick('Piña');
    const note = el.querySelector<HTMLInputElement>('input[aria-label="Nota para Piña"]')!;
    note.value = 'poca';
    note.dispatchEvent(new Event('input'));

    await type('queso');
    await pick('Queso');
    expect(visibleNames()).toEqual(['Queso']);
    expect(el.textContent).toContain('$22000');

    await type('');
    expect(optionButton('Piña').getAttribute('aria-pressed')).toBe('true');
    expect(optionButton('Queso').getAttribute('aria-pressed')).toBe('true');
    expect(
      el.querySelector<HTMLInputElement>('input[aria-label="Nota para Piña"]')!.value,
    ).toBe('poca');

    await type('tocineta');
    confirmButton().click();
    expect(confirmed).toEqual([
      {
        option_ids: [100, 200],
        option_notes: [{ option_id: 100, note: 'poca' }],
        labels: ['Piña', 'Queso'],
        delta: 2000,
        delta_parts: { per_unit: 2000, per_line: 0 },
      },
    ]);
  });

  it('el mínimo de un grupo oculto por el filtro sigue bloqueando', async () => {
    await render([sauces({ is_required: true, min_select: 1 }), extras()]);

    await type('queso');
    expect(visibleGroups()).toEqual(['Extras']);
    expect(confirmButton().disabled).toBeTrue();
    expect(el.textContent).toContain('Elige 1 opción en Salsas');
  });

  it('el máximo cuenta las elegidas que el filtro oculta', async () => {
    await render([sauces({ max_select: 2 }), extras()]);
    await pick('Piña');
    await pick('Ají dulce');

    await type('limon');
    expect(optionButton('Limón').disabled).toBeTrue();
    expect(el.textContent).toContain('Opcional: hasta 2 · 2 de 2 elegidas');
  });

  it('mientras queda cupo no muestra la pista de elegidas', async () => {
    await render([sauces({ max_select: 2 }), extras()]);
    await pick('Piña');

    expect(el.textContent).not.toContain('elegidas');
  });

  it('un grupo sin límite sigue sin límite al filtrar', async () => {
    await render([sauces(), extras()]);
    await pick('Piña');

    await type('limon');
    expect(optionButton('Limón').disabled).toBeFalse();
    expect(el.textContent).toContain('Opcional: hasta 3');
    await pick('Limón');

    await type('');
    expect(optionButton('Piña').getAttribute('aria-pressed')).toBe('true');
    expect(optionButton('Limón').getAttribute('aria-pressed')).toBe('true');
  });

  it('Enter en el buscador vacío no dispara el atajo de cobro del POS', async () => {
    await render([sauces(), extras()]);
    // Como en el POS: el modal vive dentro de app-pos-product-selection.
    const host = document.createElement('app-pos-product-selection');
    document.body.appendChild(host);
    host.appendChild(el);

    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    searchInput()!.dispatchEvent(event);

    expect(isCheckoutShortcutTarget(searchInput())).toBeTrue();
    expect(event.defaultPrevented).toBeTrue();
    host.remove();
  });

  const clearButton = () =>
    el.querySelector<HTMLButtonElement>('button[aria-label="Limpiar búsqueda"]');

  it('tras pulsar la «X» el foco vuelve al buscador de adiciones', async () => {
    await render([sauces(), extras()]);
    await type('queso');

    clearButton()!.focus();
    expect(document.activeElement).toBe(clearButton());
    clearButton()!.click();
    await settle();

    expect(clearButton()).toBeNull();
    expect(visibleNames().length).toBe(6);
    expect(document.activeElement).toBe(searchInput());
  });

  it('Enter sobre la «X» limpia: no se cancela su clic nativo', async () => {
    await render([sauces(), extras()]);
    await type('queso');

    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    // Un evento sintético no genera el clic nativo: se emula como el navegador,
    // que solo lo dispara si nadie canceló el keydown.
    if (clearButton()!.dispatchEvent(event)) clearButton()!.click();
    await settle();

    expect(event.defaultPrevented).toBeFalse();
    expect(searchInput()!.value).toBe('');
    expect(visibleNames().length).toBe(6);
    expect(document.activeElement).toBe(searchInput());
  });

  it('con puntero fino el buscador toma el foco al abrir', async () => {
    spyOn(window, 'matchMedia').and.returnValue({ matches: true } as MediaQueryList);
    await render([sauces(), extras()]);
    await settle();

    expect(window.matchMedia).toHaveBeenCalledWith('(pointer: fine)');
    expect(document.activeElement).toBe(searchInput());
  });

  it('en celular no toma el foco al abrir (no despliega el teclado)', async () => {
    spyOn(window, 'matchMedia').and.returnValue({ matches: false } as MediaQueryList);
    await render([sauces(), extras()]);
    await settle();

    expect(document.activeElement).not.toBe(searchInput());
  });

  it('por defecto (POS) no muestra cantidad ni la emite', async () => {
    await render([sauces()]);
    expect(el.querySelector('[data-testid="option-quantity"]')).toBeNull();
    await pick('Piña');
    confirmButton().click();
    expect(confirmed.length).toBe(1);
    expect('quantity' in confirmed[0]).toBeFalse();
  });

  it('con cantidad (mesa) abre en la cantidad pedida y la emite al agregar', async () => {
    await render([sauces()]);
    fixture.componentRef.setInput('showQuantity', true);
    fixture.componentRef.setInput('initialQuantity', 3);
    await fixture.whenStable();
    const qty = el.querySelector<HTMLElement>('[data-testid="option-quantity"]')!;
    expect(qty).not.toBeNull();
    expect(qty.querySelector<HTMLInputElement>('input')!.value).toBe('3');

    (qty.querySelector('[aria-label="Aumentar cantidad"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    await pick('Piña');
    confirmButton().click();
    expect(confirmed[0].quantity).toBe(4);
    expect(confirmed[0].option_ids).toEqual([100]);
  });

  it('la región viva de «Sin resultados» existe antes de tener texto', async () => {
    await render([sauces(), extras()]);
    const status = el.querySelector<HTMLElement>('[role="status"]')!;
    expect(status.textContent).toBe('');

    await type('chocolate');
    expect(el.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe('Sin resultados');
  });
});

describe('PosOptionSelectorComponent — selección inicial (QUI-1312)', () => {
  const option = (id: number, name: string): PosProductOption => ({ id, name, price_delta: 1000 });
  const groups: PosProductOptionGroup[] = [
    { id: 1, name: 'Extras', min_select: 0, max_select: 2, is_required: false, scope: 'per_unit', options: [option(5, 'Queso'), option(6, 'Tocineta')] },
    { id: 2, name: 'Término', min_select: 1, max_select: 1, is_required: true, scope: 'per_unit', options: [option(8, 'Medio'), option(9, 'Bien asada')] },
  ];
  const render = async (inputs: Record<string, unknown> = {}) => {
    TestBed.configureTestingModule({
      imports: [PosOptionSelectorComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (value: number) => `$${value}` } },
      ],
    });
    const fixture = TestBed.createComponent(PosOptionSelectorComponent);
    for (const [name, value] of Object.entries({ productName: 'Hamburguesa', groups, ...inputs })) {
      fixture.componentRef.setInput(name, value);
    }
    const emitted: PosOptionSelection[] = [];
    fixture.componentInstance.confirmed.subscribe((selection) => emitted.push(selection));
    await fixture.whenStable();
    return { selector: fixture.componentInstance, host: fixture.nativeElement as HTMLElement, emitted };
  };

  it('sin selección inicial (POS y mesas) abre en blanco', async () => {
    const { selector, host, emitted } = await render();
    expect(host.querySelectorAll('[aria-pressed="true"]').length).toBe(0);
    expect(host.querySelectorAll('input[type="text"]').length).toBe(0);
    expect(selector.totalDelta()).toBe(0);
    selector.onConfirm();
    expect(emitted).toEqual([]);
  });

  it('abre con lo ya elegido y sus notas, y confirmar no pierde nada', async () => {
    const { selector, host, emitted } = await render({
      initialOptionIds: [5, 8],
      initialNotes: [{ option_id: 5, note: 'aparte' }],
    });
    expect(host.querySelectorAll('[aria-pressed="true"]').length).toBe(2);
    expect(selector.totalDelta()).toBe(2000);
    selector.toggle(groups[0], groups[0].options[1]);
    selector.onConfirm();
    expect(emitted[0].option_ids).toEqual([5, 6, 8]);
    expect(emitted[0].option_notes).toEqual([{ option_id: 5, note: 'aparte' }]);
  });
});
