/**
 * QUI-1200 (P3, S2, D1, D2) · Logo de tamaño real.
 *
 * Historia: como dueño de una tienda, en Configuración → Plantillas →
 * Formatos de impresión muevo el control «Tamaño» del logo de 5 a 80 mm y la
 * vista previa y la impresión cambian de verdad (agranda y achica), en rollo y
 * en hoja. Si nunca toqué el tamaño, mi formato imprime igual que antes.
 *
 * - `sizing: 'exact'` → `<img style="width: <size_mm>mm; height: auto; …">`,
 *   acotado al ancho de contenido del papel (rollo 58 mm → 45 mm).
 * - Sin `sizing` → modo anterior (tope 64 px), congelado byte a byte por
 *   `print-output-parity.spec.ts`; aquí solo se comprueba que no se cuela el
 *   ancho exacto.
 * - Encabezado normal y encabezado fiscal usan el mismo helper.
 * - Vista previa e impresión salen del mismo `compose` (mismo motor), así que
 *   el ancho exacto es el mismo en ambas.
 */
import { PrintLayoutComposerService } from '../print-layout-composer.service';
import { PrintTemplateCompilerService } from '../print-template-compiler.service';
import { PrintFormatDefinition } from '../../interfaces/print-format.interface';
import { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';
import { resolvePrintGeometry } from '../../lib/print-geometry';
import {
  PRINT_LOGO_DEFAULT_SIZE_MM,
  resolveExactLogoWidthMm,
  ticketLogoPresets,
  withTicketLogoDefault,
} from '../../lib/print-logo-size';

const LOGO_URL = 'https://cdn.vendix.test/stores/22/logo.png';

const data: StandardPrintDataModel = {
  store: { name: 'Mi Tienda', tax_id: '900123456', logo_url: LOGO_URL },
  document: { id: 1, number: 'POS-1', date: '2026-12-09', date_formatted: '09/12/2026' },
  items: [],
  taxes: [],
  totals: { subtotal: 0, discount_total: 0, tax_total: 0, grand_total: 0 },
} as unknown as StandardPrintDataModel;

type Paper = 'thermal_58' | 'thermal_80' | 'letter' | 'a4' | 'half_letter';

function definition(
  paper: Paper,
  logo: PrintFormatDefinition['logo'],
  headerType: 'header' | 'fiscal_header' = 'header',
): PrintFormatDefinition {
  return {
    v: 2,
    paper: { format: paper, is_roll: paper.startsWith('thermal') } as PrintFormatDefinition['paper'],
    logo,
    sections: [{ id: 'sec_header', type: headerType, title: '', enabled: true, order: 1 }],
  };
}

function logoImgStyle(html: string): string {
  const match = html.match(/<img src="[^"]*logo\.png" alt="Logo"[^>]*style="([^"]*)"/);
  expect(match).not.toBeNull();
  return match![1];
}

function contentWidth(paper: Paper): number {
  return resolvePrintGeometry({ format: paper, is_roll: paper.startsWith('thermal') }).content_width_mm;
}

describe('QUI-1200 P3 · logo de tamaño real (compositor)', () => {
  const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());

  describe.each<Paper>(['thermal_58', 'thermal_80', 'letter', 'a4', 'half_letter'])('papel %s', (paper) => {
    it.each([5, 14, 17, 40, 80])('size_mm %d con sizing exact → ancho impreso exacto (acotado al papel)', (size) => {
      const html = composer.compose(definition(paper, { size_mm: size, sizing: 'exact' }), data);
      const expected = Math.min(size, contentWidth(paper));
      const style = logoImgStyle(html);
      expect(style).toContain(`width: ${expected}mm; height: auto; max-width: 100%`);
      expect(style).not.toContain('max-height');
    });

    it('agranda y achica: 5 mm < 40 mm (el tamaño ya no se queda en el tope de 17 mm)', () => {
      const small = logoImgStyle(composer.compose(definition(paper, { size_mm: 5, sizing: 'exact' }), data));
      const big = logoImgStyle(composer.compose(definition(paper, { size_mm: 40, sizing: 'exact' }), data));
      expect(small).toContain('width: 5mm');
      expect(big).toContain('width: 40mm');
    });

    it('encabezado fiscal usa el mismo tamaño exacto', () => {
      const html = composer.compose(definition(paper, { size_mm: 30, sizing: 'exact' }, 'fiscal_header'), data);
      expect(logoImgStyle(html)).toContain(`width: ${Math.min(30, contentWidth(paper))}mm`);
    });
  });

  it('rollo 58 mm: 80 mm se acota al ancho de contenido (45 mm)', () => {
    expect(contentWidth('thermal_58')).toBe(45);
    const html = composer.compose(definition('thermal_58', { size_mm: 80, sizing: 'exact' }), data);
    expect(logoImgStyle(html)).toContain('width: 45mm');
  });

  it('sizing exact sin size_mm usa el defecto 14 mm, el mismo que muestra el editor', () => {
    expect(PRINT_LOGO_DEFAULT_SIZE_MM).toBe(14);
    const html = composer.compose(definition('letter', { sizing: 'exact' }), data);
    expect(logoImgStyle(html)).toContain('width: 14mm');
  });

  it('position full con sizing exact ocupa el ancho completo', () => {
    const html = composer.compose(definition('a4', { position: 'full', size_mm: 30, sizing: 'exact' }), data);
    expect(logoImgStyle(html)).toContain('width: 100%; height: auto; max-width: 100%');
  });

  it('conserva alineación y opacidad en modo exacto', () => {
    const html = composer.compose(
      definition('thermal_80', { position: 'right', size_mm: 30, opacity: 60, sizing: 'exact' }),
      data,
    );
    expect(html).toMatch(/<div class="store-logo" style="text-align: right;"/);
    expect(logoImgStyle(html)).toContain('opacity: 0.6');
  });

  it('sin sizing conserva el modo anterior (tope 64 px), sin ancho exacto', () => {
    const html = composer.compose(definition('letter', { size_mm: 40 }), data);
    const style = logoImgStyle(html);
    expect(style).toContain('max-height: 64px; max-width: 64px');
    expect(style).not.toContain('width: 40mm');
  });

  it('vista previa tokenizada no cambia con sizing (el editor muestra la píldora del token)', () => {
    const exact = composer.compose(definition('letter', { size_mm: 40, sizing: 'exact' }), data, 'tokenized');
    const legacy = composer.compose(definition('letter', { size_mm: 40 }), data, 'tokenized');
    expect(exact).toContain('data-token="store.logo_url"');
    expect(exact.match(/<div class="store-logo"[^>]*>/)?.[0]).toBe(legacy.match(/<div class="store-logo"[^>]*>/)?.[0]);
  });
});

describe('resolveExactLogoWidthMm', () => {
  it('null sin bloque o sin sizing (modo anterior)', () => {
    expect(resolveExactLogoWidthMm(undefined, 72)).toBeNull();
    expect(resolveExactLogoWidthMm({ size_mm: 30 }, 72)).toBeNull();
  });

  it('acota al ancho disponible y redondea a 2 decimales', () => {
    expect(resolveExactLogoWidthMm({ size_mm: 80, sizing: 'exact' }, 48)).toBe(48);
    expect(resolveExactLogoWidthMm({ size_mm: 12.345, sizing: 'exact' }, 48)).toBe(12.35);
    expect(resolveExactLogoWidthMm({ position: 'full', size_mm: 10, sizing: 'exact' }, 72)).toBe(72);
    // r2 N5 — the editor's range 5..80 mm even when the schema let 100 or 3 in.
    expect(resolveExactLogoWidthMm({ size_mm: 100, sizing: 'exact' }, 196)).toBe(80);
    expect(resolveExactLogoWidthMm({ size_mm: 3, sizing: 'exact' }, 196)).toBe(5);
  });
});

/**
 * QUI-1442 · Como dueño, quiero que mi logo salga grande en los tickets sin
 * configurar nada, y que el tamaño que yo elegí no cambie.
 */
describe('QUI-1442 · tamaño del logo en los tickets', () => {
  const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());
  const printed = (def: PrintFormatDefinition, formatType = 'pos_sale_ticket', logoUrl: string | null = LOGO_URL) =>
    withTicketLogoDefault(def, formatType, logoUrl);

  it('sin tamaño elegido: 28 mm en papel de 80 mm y 20 mm en 58 mm, sin pasar de ese alto', () => {
    const wide = logoImgStyle(composer.compose(printed(definition('thermal_80', undefined)), data));
    expect(wide).toContain('width: 28mm; height: auto; max-width: 100%');
    expect(wide).toContain('max-height: 28mm');
    expect(wide).toContain('object-fit: contain');
    const narrow = logoImgStyle(composer.compose(printed(definition('thermal_58', undefined)), data));
    expect(narrow).toContain('width: 20mm');
  });

  it('cambiar solo la posición o la opacidad no es elegir tamaño', () => {
    expect(printed(definition('thermal_80', { position: 'left', opacity: 60 })).logo).toEqual({
      position: 'left',
      opacity: 60,
      size_mm: 28,
      sizing: 'fit',
    });
  });

  it.each([
    ['tamaño anterior', { size_mm: 14 }],
    ['tamaño exacto', { size_mm: 40, sizing: 'exact' as const }],
    ['Ancho', { position: 'full' as const }],
  ])('conserva lo que la tienda eligió: %s', (_name, logo) => {
    const def = definition('thermal_80', logo);
    expect(printed(def)).toBe(def);
  });

  it.each<Paper>(['letter', 'a4', 'half_letter'])('%s no cambia', (paper) => {
    const def = definition(paper, undefined);
    expect(printed(def)).toBe(def);
  });

  it('la comanda de cocina y el logo de Vendix (tienda sin logo) no cambian', () => {
    const def = definition('thermal_80', undefined);
    expect(printed(def, 'kitchen_ticket')).toBe(def);
    expect(printed(def, 'pos_sale_ticket', null)).toBe(def);
  });

  it('Pequeño, Mediano y Grande son proporcionales al papel', () => {
    expect(ticketLogoPresets({ format: 'thermal_80', is_roll: true })).toEqual({ small: 14, medium: 28, large: 42 });
    expect(ticketLogoPresets({ format: 'thermal_58', is_roll: true })).toEqual({ small: 10, medium: 20, large: 30 });
  });
});
