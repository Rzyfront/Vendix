import { ComponentFixture, TestBed } from '@angular/core/testing';
import type {
  PrintFormatDefinition,
  PrintLogoBlock,
} from '../../../../../../../../core/models/print-formats.model';
import { PrintLogoPanelComponent } from '../logo-panel.component';

function definition(
  logo?: PrintLogoBlock,
  paper: Partial<PrintFormatDefinition['paper']> = { format: 'letter', is_roll: false },
): PrintFormatDefinition {
  return {
    paper: { copies: 1, ...paper },
    logo,
    sections: [{ id: 'sec_header', type: 'header', title: 'Encabezado', enabled: true, order: 1 }],
  } as unknown as PrintFormatDefinition;
}

/**
 * QUI-1200 P3 (S2, D1, D2) · Historia: como dueño, abro el Logo en el editor
 * de un formato de impresión; el tamaño que veo antes de tocarlo (14 mm) es
 * el mismo con el que imprime, y al moverlo de 5 a 80 mm el logo pasa a
 * imprimirse a ese ancho real. Si nunca lo toqué, el editor me avisa que usa
 * el tamaño anterior.
 */
describe('PrintLogoPanelComponent (QUI-1200 P3)', () => {
  let fixture: ComponentFixture<PrintLogoPanelComponent>;
  let emitted: PrintFormatDefinition[];

  async function setup(def: PrintFormatDefinition): Promise<void> {
    emitted = [];
    await TestBed.configureTestingModule({ imports: [PrintLogoPanelComponent] }).compileComponents();
    fixture = TestBed.createComponent(PrintLogoPanelComponent);
    fixture.componentRef.setInput('definition', def);
    fixture.componentInstance.definitionChanged.subscribe((next) => emitted.push(next));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const byTestId = <T extends HTMLElement>(id: string) =>
    root().querySelector(`[data-testid="${id}"]`) as T | null;

  it('sin size_mm muestra 14 mm, el mismo defecto con el que imprime', async () => {
    await setup(definition());
    expect(byTestId('logo-size-value')!.textContent!.trim()).toBe('14 mm');
    const range = byTestId<HTMLInputElement>('logo-size-range')!;
    expect(range.value).toBe('14');
    expect(range.min).toBe('5');
    expect(range.max).toBe('80');
  });

  it('QUI-1442: un ticket sin tamaño muestra 28 mm, sin aviso, y al moverlo guarda el lado más largo', async () => {
    await setup(definition(undefined, { format: 'thermal_80', is_roll: true }));
    expect(byTestId('logo-size-value')!.textContent!.trim()).toBe('28 mm');
    expect(byTestId('logo-legacy-sizing-note')).toBeNull();
    fixture.componentInstance.updateSize(40);
    expect(emitted.at(-1)!.logo).toEqual({ size_mm: 40, sizing: 'fit' });
  });

  it('sin sizing avisa que el logo usa el tamaño anterior', async () => {
    await setup(definition({ size_mm: 30 }));
    const note = byTestId('logo-legacy-sizing-note');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('Este logo usa el tamaño anterior (máximo 17 mm)');
    expect(note!.textContent).toContain('pasará a imprimirse al tamaño exacto');
  });

  it('con sizing exact no muestra el aviso', async () => {
    await setup(definition({ size_mm: 30, sizing: 'exact' }));
    expect(byTestId('logo-legacy-sizing-note')).toBeNull();
    expect(byTestId('logo-size-value')!.textContent!.trim()).toBe('30 mm');
  });

  it('mover el control escribe size_mm y sizing exact (agranda y achica en todo el rango)', async () => {
    await setup(definition({ position: 'center', opacity: 80 }));
    const range = byTestId<HTMLInputElement>('logo-size-range')!;
    for (const value of ['80', '5', '40']) {
      range.value = value;
      range.dispatchEvent(new Event('input'));
      range.dispatchEvent(new Event('change'));
    }
    const sizes = emitted.map((d) => d.logo?.size_mm);
    expect(sizes).toContain(80);
    expect(sizes).toContain(5);
    expect(emitted[emitted.length - 1].logo).toEqual({
      position: 'center',
      opacity: 80,
      size_mm: 40,
      sizing: 'exact',
    });
  });

  it('acota fuera de rango a 5..80', async () => {
    await setup(definition());
    fixture.componentInstance.updateSize(200);
    fixture.componentInstance.updateSize(1);
    expect(emitted.map((d) => d.logo?.size_mm)).toEqual([80, 5]);
  });

  it('un tamaño exacto guardado fuera de 5..80 (Vex o una plantilla, hasta 100) se muestra como imprime: 80 mm (r2 N5)', async () => {
    await setup(definition({ size_mm: 100, sizing: 'exact' }));
    expect(byTestId('logo-size-value')!.textContent!.trim()).toBe('80 mm');
    expect(byTestId<HTMLInputElement>('logo-size-range')!.value).toBe('80');
  });

  it('rollo de 58 mm avisa el máximo que imprime (45 mm)', async () => {
    await setup(definition(undefined, { format: 'thermal_58', is_roll: true }));
    expect(byTestId('logo-paper-max-note')!.textContent).toContain('como máximo a 45 mm');
  });

  it('con «Ancho» el control se deshabilita y lo explica', async () => {
    await setup(definition({ position: 'full', sizing: 'exact' }));
    expect(byTestId<HTMLInputElement>('logo-size-range')!.disabled).toBe(true);
    expect(byTestId('logo-full-width-note')).not.toBeNull();
    expect(byTestId('logo-size-value')!.textContent!.trim()).toBe('Ancho completo');
  });

  it('elegir «Ancho» pasa el logo al modo exacto (ocupa todo el ancho de verdad)', async () => {
    await setup(definition({ position: 'left', size_mm: 20 }));
    const full = Array.from(root().querySelectorAll<HTMLButtonElement>('button[aria-pressed]')).find((b) =>
      b.textContent!.includes('Ancho'),
    )!;
    full.click();
    expect(emitted.at(-1)!.logo).toEqual({ position: 'full', size_mm: 20, sizing: 'exact' });
    // Left, center or right keep the mode the format already had.
    fixture.componentInstance.updatePosition('center');
    expect(emitted.at(-1)!.logo!.sizing).toBeUndefined();
  });

  it('«Ancho» en el modo anterior dice lo que imprime y no promete el tope de 17 mm', async () => {
    await setup(definition({ position: 'full' }));
    expect(byTestId('logo-legacy-full-note')!.textContent).toContain('tamaño original');
    expect(byTestId('logo-full-width-note')).toBeNull();
    expect(byTestId('logo-legacy-sizing-note')).toBeNull();
    fixture.componentInstance.updatePosition('full');
    expect(emitted.at(-1)!.logo).toEqual({ position: 'full', sizing: 'exact' });
  });

  it('marca la alineación activa con aria-pressed', async () => {
    await setup(definition({ position: 'right' }));
    const pressed = Array.from(root().querySelectorAll('button[aria-pressed="true"]'));
    expect(pressed.length).toBe(1);
    expect(pressed[0].textContent).toContain('Der');
  });

  it('sin posición marca la que imprime: centro en rollo, izquierda en hoja (r2 N8)', async () => {
    await setup(definition(undefined, { format: 'thermal_80', is_roll: true }));
    const pressed = () => Array.from(root().querySelectorAll('button[aria-pressed="true"]'));
    expect(pressed().length).toBe(1);
    expect(pressed()[0].getAttribute('aria-label')).toBe('Logo centrado');

    fixture.componentRef.setInput('definition', definition());
    fixture.detectChanges();
    expect(pressed()[0].getAttribute('aria-label')).toBe('Logo a la izquierda');
  });
});
