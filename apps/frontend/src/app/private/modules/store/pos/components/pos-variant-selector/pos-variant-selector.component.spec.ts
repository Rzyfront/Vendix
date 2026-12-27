import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { rememberImageSizes } from '../../../../../../shared/utils/image-sizes.util';
import { PosCartService } from '../../services/pos-cart.service';
import { PosProductVariant, Product } from '../../services/pos-product.service';
import { PosVariantSelectorComponent } from './pos-variant-selector.component';

/**
 * QUI-1211 — Como cajero en el POS, quiero un selector de variantes claro, con
 * un botón de cerrar que se vea en modo claro y oscuro, para elegir la variante
 * correcta rápido y sin confusiones.
 *
 * Pasos: abrir el POS, tocar un producto con variantes, ver el producto arriba,
 * las variantes con precio y stock, tocar una (se agrega de una) o cerrar con
 * la X, la tecla Escape o tocando fuera. Las agotadas dicen «Agotado» y solo se
 * pueden tocar si la tienda permite sobreventa.
 */
describe('PosVariantSelectorComponent — rediseño QUI-1211', () => {
  const allowNegativeStock = signal(false);
  const cartItems = signal<unknown[]>([]);

  const product = {
    id: 'p-1',
    name: 'Camiseta básica de algodón peinado edición especial',
    price: 50000,
    track_inventory: true,
    minStock: 3,
    has_variants: true,
  } as unknown as Product;

  const variant = (
    id: number,
    values: string[],
    stock: number,
    extra: Partial<PosProductVariant> = {},
  ): PosProductVariant => ({
    id,
    sku: `CAM-${id}`,
    price_override: null,
    final_price: 59500,
    cost_price: null,
    stock,
    is_available: stock > 0,
    is_active: true,
    attributes: values.map((value, index) => ({
      attribute_name: index === 0 ? 'Talla' : 'Color',
      attribute_value: value,
    })) as PosProductVariant['attributes'],
    ...extra,
  });

  const render = async (
    variants: PosProductVariant[],
  ): Promise<ComponentFixture<PosVariantSelectorComponent>> => {
    TestBed.configureTestingModule({
      imports: [PosVariantSelectorComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PosCartService, useValue: { allowNegativeStock, cartItems } },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (value: number) => `$${value}`,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(PosVariantSelectorComponent);
    fixture.componentRef.setInput('product', product);
    fixture.componentRef.setInput('variants', variants);
    await fixture.whenStable();
    return fixture;
  };

  const el = (fixture: ComponentFixture<PosVariantSelectorComponent>) =>
    fixture.nativeElement as HTMLElement;

  const options = (fixture: ComponentFixture<PosVariantSelectorComponent>) =>
    Array.from(
      el(fixture).querySelectorAll<HTMLButtonElement>('[data-testid="variant-option"]'),
    );

  const optionByText = (
    fixture: ComponentFixture<PosVariantSelectorComponent>,
    text: string,
  ): HTMLButtonElement => {
    const found = options(fixture).find((b) => b.textContent?.includes(text));
    expect(found).withContext(`variante ${text}`).toBeTruthy();
    return found!;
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

  const closeColors = (fixture: ComponentFixture<PosVariantSelectorComponent>) => {
    const button = el(fixture).querySelector<HTMLElement>(
      '[data-testid="variant-selector-close"]',
    )!;
    const svg = button.querySelector('app-icon svg') as SVGElement | null;
    expect(svg).withContext('svg del ícono X').toBeTruthy();
    return {
      icon: getComputedStyle(svg!).color,
      background: getComputedStyle(button).backgroundColor,
    };
  };

  beforeEach(() => {
    allowNegativeStock.set(false);
    cartItems.set([]);
  });

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('el botón de cerrar tiene ícono X, nombre accesible y no usa el gris bg-muted', async () => {
    const fixture = await render([variant(1, ['M'], 8)]);
    const button = el(fixture).querySelector<HTMLButtonElement>(
      '[data-testid="variant-selector-close"]',
    );

    expect(button).not.toBeNull();
    expect(button!.getAttribute('aria-label')).toBe('Cerrar selección de variante');
    expect(button!.querySelector('app-icon')!.getAttribute('name')).toBe('x');
    expect(button!.classList).not.toContain('bg-muted');
    expect(button!.classList).toContain('bg-surface');
  });

  it('el ícono de cerrar contrasta con su fondo en tema claro', async () => {
    const fixture = await render([variant(1, ['M'], 8)]);
    const { icon, background } = closeColors(fixture);

    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    expect(contrast(icon, background)).toBeGreaterThan(4.5);
  });

  it('el ícono de cerrar contrasta con su fondo en tema oscuro', async () => {
    document.documentElement.setAttribute('data-theme', 'dark');
    const fixture = await render([variant(1, ['M'], 8)]);
    const { icon, background } = closeColors(fixture);

    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    expect(contrast(icon, background)).toBeGreaterThan(4.5);
  });

  it('cierra con el botón X, con la tecla Escape y tocando fuera del modal', async () => {
    const fixture = await render([variant(1, ['M'], 8)]);
    const closed = jasmine.createSpy('closed');
    fixture.componentInstance.closed.subscribe(closed);

    el(fixture)
      .querySelector<HTMLButtonElement>('[data-testid="variant-selector-close"]')!
      .click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    el(fixture)
      .querySelector<HTMLElement>('[data-testid="variant-selector-overlay"]')!
      .click();

    expect(closed).toHaveBeenCalledTimes(3);
  });

  it('tocar dentro del modal no lo cierra', async () => {
    const fixture = await render([variant(1, ['M'], 8)]);
    const closed = jasmine.createSpy('closed');
    fixture.componentInstance.closed.subscribe(closed);

    el(fixture).querySelector<HTMLElement>('[role="dialog"]')!.click();

    expect(closed).not.toHaveBeenCalled();
  });

  it('muestra el producto, el resumen de opciones y la instrucción', async () => {
    const fixture = await render([
      variant(1, ['M', 'Rojo'], 8),
      variant(2, ['L', 'Azul'], 8),
    ]);
    const text = el(fixture).textContent ?? '';

    expect(el(fixture).querySelector('#pos-variant-selector-title')!.textContent)
      .toContain(product.name);
    expect(
      el(fixture).querySelector('[data-testid="variant-selector-summary"]')!.textContent!.trim(),
    ).toBe('2 variantes · Talla, Color');
    expect(text).toContain('Toca una variante para agregarla al carrito');
    expect(optionByText(fixture, 'M / Rojo').textContent).toContain('$59500');
  });

  it('tocar una variante disponible la agrega de una (emite la variante)', async () => {
    const fixture = await render([variant(1, ['M'], 8)]);
    const selected = jasmine.createSpy('selected');
    fixture.componentInstance.variantSelected.subscribe(selected);

    optionByText(fixture, 'M').click();

    expect(selected).toHaveBeenCalledTimes(1);
    expect(selected.calls.mostRecent().args[0].id).toBe(1);
  });

  it('sin sobreventa la agotada dice «Agotado», se ve atenuada y no se puede tocar', async () => {
    const fixture = await render([variant(1, ['M'], 8), variant(2, ['XL'], 0)]);
    const selected = jasmine.createSpy('selected');
    fixture.componentInstance.variantSelected.subscribe(selected);
    const soldOut = optionByText(fixture, 'XL');

    expect(soldOut.textContent).toContain('Agotado');
    expect(soldOut.textContent).not.toContain('Sobreventa');
    expect(soldOut.disabled).toBeTrue();
    expect(soldOut.classList).toContain('opacity-60');
    soldOut.click();
    expect(selected).not.toHaveBeenCalled();
    expect(optionByText(fixture, 'M').textContent).not.toContain('Agotado');
  });

  it('con sobreventa la agotada dice «Agotado» y «Sobreventa» y sí se puede tocar', async () => {
    allowNegativeStock.set(true);
    const fixture = await render([variant(2, ['XL'], 0)]);
    const selected = jasmine.createSpy('selected');
    fixture.componentInstance.variantSelected.subscribe(selected);
    const soldOut = optionByText(fixture, 'XL');

    expect(soldOut.textContent).toContain('Agotado');
    expect(soldOut.textContent).toContain('Sobreventa');
    expect(soldOut.disabled).toBeFalse();
    soldOut.click();
    expect(selected).toHaveBeenCalledTimes(1);
  });

  it('muestra stock por variante: disponibles, últimas y sin inventario', async () => {
    const fixture = await render([
      variant(1, ['M'], 8),
      variant(2, ['L'], 2),
      variant(3, ['S'], 0, { effective_track_inventory: false }),
    ]);

    expect(optionByText(fixture, 'M').textContent).toContain('8 disp.');
    expect(optionByText(fixture, 'L').textContent).toContain('Últimas 2');
    const untracked = optionByText(fixture, 'S');
    expect(untracked.textContent).toContain('Disponible');
    expect(untracked.disabled).toBeFalse();
  });

  it('marca la variante que ya está en el carrito con su cantidad', async () => {
    cartItems.set([
      { id: 'c1', itemType: 'product', product: { id: 'p-1' }, variant_id: 2, quantity: 3 },
      { id: 'c2', itemType: 'product', product: { id: 'p-9' }, variant_id: 1, quantity: 5 },
    ]);
    const fixture = await render([variant(1, ['M'], 8), variant(2, ['L'], 8)]);
    const inCart = optionByText(fixture, 'L');

    expect(inCart.querySelector('[data-testid="variant-option-in-cart"]')!.textContent)
      .toContain('3 en carrito');
    expect(inCart.classList).toContain('border-primary');
    expect(
      optionByText(fixture, 'M').querySelector('[data-testid="variant-option-in-cart"]'),
    ).toBeNull();
  });

  it('lista en celular y grilla de tarjetas desde tablet (768 px, el corte de celular del POS)', async () => {
    const fixture = await render([variant(1, ['M'], 8)]);
    const container = el(fixture).querySelector<HTMLElement>(
      '[data-testid="variant-selector-options"]',
    )!;

    expect(container.classList).toContain('flex-col');
    expect(container.classList).toContain('md:grid');
    expect(container.classList).toContain('md:grid-cols-2');
    expect(container.classList).toContain('lg:grid-cols-3');
    expect(container.className).not.toContain('sm:');
    expect(
      el(fixture).querySelector('[data-testid="variant-selector-dialog"]')!.className,
    ).toContain('md:max-w-2xl');
  });

  it('en celular las insignias van bajo el nombre y solo el precio queda fijo a la derecha', async () => {
    allowNegativeStock.set(true);
    const fixture = await render([variant(2, ['XL', 'Rojo'], 0)]);
    const option = optionByText(fixture, 'XL / Rojo');
    const info = option.querySelector<HTMLElement>('[data-testid="variant-option-info"]')!;
    const price = option.querySelector<HTMLElement>('[data-testid="variant-option-price"]')!;

    expect(info.classList).toContain('min-w-0');
    expect(info.textContent).toContain('Agotado');
    expect(info.textContent).toContain('Sobreventa');
    expect(price.textContent).not.toContain('Agotado');
    expect(price.textContent).toContain('$59500');
  });

  it('en oferta el precio va en color neutro, tachando el anterior, con la insignia «Oferta»', async () => {
    const fixture = await render([
      variant(1, ['M'], 8, {
        is_on_sale: true,
        sale_price: 40000,
        final_price: 47600,
        regular_final_price: 59500,
      }),
    ]);
    const option = optionByText(fixture, 'M');
    const price = option.querySelector<HTMLElement>('[data-testid="variant-option-price"]')!;

    expect(option.querySelector('[data-testid="variant-option-badges"]')!.textContent)
      .toContain('Oferta');
    expect(price.querySelector('.line-through')!.textContent).toContain('$59500');
    expect(price.querySelector('.text-error')).toBeNull();
  });

  it('cada variante se anuncia con su nombre, precio y stock, más la instrucción', async () => {
    const fixture = await render([variant(1, ['M'], 8)]);
    const option = optionByText(fixture, 'M');

    expect(option.hasAttribute('aria-label')).toBeFalse();
    expect(option.getAttribute('aria-describedby')).toBe('pos-variant-selector-hint');
    expect(el(fixture).querySelector('#pos-variant-selector-hint')!.textContent)
      .toContain('Toca una variante para agregarla al carrito');
    expect(option.textContent).toContain('$59500');
    expect(option.textContent).toContain('8 disp.');
  });

  it('el foco no se escapa del diálogo con Tab ni con Shift+Tab', async () => {
    const fixture = await render([variant(1, ['M'], 8), variant(2, ['L'], 8)]);
    document.body.appendChild(fixture.nativeElement);
    const dialog = el(fixture).querySelector<HTMLElement>('[role="dialog"]')!;
    const close = dialog.querySelector<HTMLElement>('[data-testid="variant-selector-close"]')!;
    const last = optionByText(fixture, 'L');
    const press = (shiftKey: boolean): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      (document.activeElement ?? document.body).dispatchEvent(event);
      return event;
    };

    // Shift+Tab desde la X (primer elemento): vuelve al último elemento.
    close.focus();
    expect(press(true).defaultPrevented).toBeTrue();
    expect(document.activeElement).toBe(last);
    // Tab desde el último: vuelve a la X.
    expect(press(false).defaultPrevented).toBeTrue();
    expect(document.activeElement).toBe(close);
    // En medio del diálogo, Tab sigue su curso normal.
    optionByText(fixture, 'M').focus();
    expect(press(false).defaultPrevented).toBeFalse();
    // Si el foco quedó fuera del diálogo, Tab lo regresa adentro.
    document.body.focus();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(press(false).defaultPrevented).toBeTrue();
    expect(document.activeElement).toBe(close);
    fixture.nativeElement.remove();
  });

  it('con dos columnas la foto pide al menos el ancho de su tarjeta', async () => {
    const image_url = 'https://img.invalid/variante.webp';
    rememberImageSizes({
      [image_url]: { base: `${image_url}/`, widths: [160, 480, 800], width: 1200, height: 900 },
    });
    const fixture = await render([variant(1, ['M'], 8, { image_url })]);
    const image = el(fixture).querySelector('[data-testid="variant-option-thumb"] img')!;

    // Tarjeta: ~287 px con dos columnas (768 a 1023 px) y ~210 px con tres.
    expect(image.getAttribute('sizes')).toBe(
      '(max-width: 767px) 112px, (max-width: 1023px) 300px, 240px',
    );
  });

  it('al cerrarse devuelve el foco a quien lo abrió (no al body)', async () => {
    const opener = document.createElement('button');
    opener.textContent = 'Camiseta';
    document.body.appendChild(opener);
    opener.focus();

    const fixture = await render([variant(1, ['M'], 8)]);
    document.body.appendChild(fixture.nativeElement);
    fixture.nativeElement
      .querySelector('[data-testid="variant-selector-close"]')
      .focus();
    expect(document.activeElement).not.toBe(opener);

    fixture.destroy();

    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
