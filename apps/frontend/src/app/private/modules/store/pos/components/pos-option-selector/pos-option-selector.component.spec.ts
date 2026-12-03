import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import {
  PosProductOption,
  PosProductOptionGroup,
} from '../../services/pos-product-options.service';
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
