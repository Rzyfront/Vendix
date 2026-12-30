import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { PrintFormatDefinition, PrintLogoBlock } from '../../../../../../core/models/print-formats.model';
import type { TicketLogoSizeChoice } from '../../../../../../core/lib/print-logo-size';
import { TicketLogoSizeComponent, offersTicketLogoSize } from './ticket-logo-size.component';

function ticket(logo?: PrintLogoBlock, format = 'thermal_80', extra: Partial<PrintFormatDefinition> = {}) {
  return {
    paper: { format, is_roll: format.startsWith('thermal'), copies: 1 },
    logo,
    sections: [{ id: 'sec_header', type: 'header', title: 'Encabezado', enabled: true, order: 1 }],
    ...extra,
  } as unknown as PrintFormatDefinition;
}

/**
 * QUI-1442 · Como dueño, abro la plantilla de un ticket y en la primera
 * pantalla elijo Pequeño, Mediano, Grande o los milímetros del logo; si mi
 * logo es muy pequeño, me avisa que se verá borroso.
 */
describe('TicketLogoSizeComponent (QUI-1442)', () => {
  let fixture: ComponentFixture<TicketLogoSizeComponent>;
  let changes: PrintFormatDefinition[];
  let applied: TicketLogoSizeChoice[];

  function setup(definition: PrintFormatDefinition, inputs: Record<string, unknown> = {}): void {
    TestBed.configureTestingModule({ imports: [TicketLogoSizeComponent], providers: [provideRouter([])] });
    fixture = TestBed.createComponent(TicketLogoSizeComponent);
    fixture.componentRef.setInput('definition', definition);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    changes = [];
    applied = [];
    fixture.componentInstance.definitionChanged.subscribe((next) => changes.push(next));
    fixture.componentInstance.applyToAll.subscribe((choice) => applied.push(choice));
    fixture.detectChanges();
  }

  const byTestId = <T extends HTMLElement>(id: string) =>
    (fixture.nativeElement as HTMLElement).querySelector(`[data-testid="${id}"]`) as T | null;
  const pressed = () => (fixture.nativeElement as HTMLElement).querySelector('[aria-pressed="true"]')?.textContent?.trim();
  const measure = (value: string) => {
    const field = byTestId<HTMLInputElement>('ticket-logo-mm')!;
    field.value = value;
    field.dispatchEvent(new Event('change'));
    return field;
  };
  const image = (width_px: number, height_px: number, own = true, vector = false) => ({
    previewLogo: { width_px, height_px, own, vector },
  });

  it('sin tamaño elegido marca Mediano, 28 mm (20 mm en papel de 58)', () => {
    setup(ticket());
    expect(pressed()).toBe('Mediano');
    expect(byTestId<HTMLInputElement>('ticket-logo-mm')!.value).toBe('28');
    fixture.componentRef.setInput('definition', ticket(undefined, 'thermal_58'));
    fixture.detectChanges();
    expect(byTestId<HTMLInputElement>('ticket-logo-mm')!.value).toBe('20');
  });

  it('Grande guarda 42 mm y conserva la posición; desde «Ancho» vuelve al centro', () => {
    setup(ticket({ position: 'left', opacity: 70 }));
    byTestId('ticket-logo-large')!.click();
    expect(changes.at(-1)!.logo).toEqual({ position: 'left', opacity: 70, size_mm: 42, sizing: 'fit' });
    fixture.componentRef.setInput('definition', ticket({ position: 'full' }));
    fixture.detectChanges();
    expect(pressed()).toBeUndefined();
    byTestId('ticket-logo-small')!.click();
    expect(changes.at(-1)!.logo).toEqual({ position: 'center', size_mm: 14, sizing: 'fit' });
  });

  it('a la medida: no pasa del ancho que imprime el papel y un campo vacío no cambia nada', () => {
    setup(ticket(undefined, 'thermal_58'));
    measure('70');
    expect(changes.at(-1)!.logo!.size_mm).toBe(45);
    const field = measure('');
    expect(changes.length).toBe(1);
    expect(field.value).toBe('20');
  });

  it('avisa que un logo de pocos píxeles se verá borroso; uno bueno o un SVG no', () => {
    setup(ticket(), image(120, 60));
    expect(byTestId('ticket-logo-blurry')!.textContent).toContain('al menos 230 píxeles');
    for (const good of [image(600, 300), image(20, 20, true, true)]) {
      fixture.componentRef.setInput('previewLogo', good.previewLogo);
      fixture.detectChanges();
      expect(byTestId('ticket-logo-blurry')).toBeNull();
    }
  });

  it('con lo que Vendix guarda (640 px), Grande sale nítido también con un logo cuadrado o vertical', () => {
    setup(ticket({ size_mm: 42, sizing: 'fit' }), image(200, 200));
    expect(byTestId('ticket-logo-blurry')!.textContent).toContain('al menos 340 píxeles');
    for (const stored of [image(640, 640), image(427, 640), image(340, 340)]) {
      fixture.componentRef.setInput('previewLogo', stored.previewLogo);
      fixture.detectChanges();
      expect(byTestId('ticket-logo-blurry')).toBeNull();
    }
  });

  it('nunca pide subir más píxeles de los que Vendix guarda: un logo vertical a todo el ancho', () => {
    setup(ticket({ position: 'full' }), image(427, 640));
    expect(byTestId('ticket-logo-blurry')!.textContent).toContain('Elige un tamaño menor');
    expect(byTestId('ticket-logo-blurry')!.textContent).not.toContain('píxeles');
    fixture.componentRef.setInput('previewLogo', image(400, 133).previewLogo);
    fixture.detectChanges();
    expect(byTestId('ticket-logo-blurry')!.textContent).toContain('al menos 560 píxeles');
  });

  it('sin logo propio invita a subirlo en vez de ofrecer tamaños', () => {
    setup(ticket(), image(500, 500, false));
    expect(byTestId('ticket-logo-missing')).not.toBeNull();
    expect(byTestId('ticket-logo-large')).toBeNull();
  });

  it('aplicar a todos manda el tamaño con nombre, o la medida si es propia', () => {
    setup(ticket({ size_mm: 42, sizing: 'fit' }), { canApplyToAll: true });
    byTestId('ticket-logo-apply-all')!.querySelector('button')!.click();
    fixture.componentRef.setInput('definition', ticket({ size_mm: 33, sizing: 'fit' }));
    fixture.detectChanges();
    byTestId('ticket-logo-apply-all')!.querySelector('button')!.click();
    expect(applied).toEqual([{ preset: 'large' }, { size_mm: 33 }]);
  });

  it('solo se ofrece en tickets que imprimen el logo: ni hojas, ni comanda, ni texto libre', () => {
    expect(offersTicketLogoSize('pos_sale_ticket', ticket())).toBeTrue();
    expect(offersTicketLogoSize('quotation', ticket(undefined, 'letter'))).toBeFalse();
    expect(offersTicketLogoSize('kitchen_ticket', ticket())).toBeFalse();
    expect(offersTicketLogoSize('pos_sale_ticket', ticket(undefined, 'thermal_80', { custom_template: '<p></p>' }))).toBeFalse();
    expect(offersTicketLogoSize('pos_sale_ticket', null)).toBeFalse();
  });
});
