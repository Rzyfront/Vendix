import { ComponentFixture, TestBed } from '@angular/core/testing';

import type { ImportAiRange } from '../../../../../../../shared/constants/imports-contract';
import { type ImportAiFile, firstPages } from '../../pages/run/analyze/analyze-ai-model';
import { importReviewProviders } from '../../pages/run/review/review.testing';
import { importConsentFixture, pagesTo } from '../../state/import-run.testing';
import { ImportPageRangePickerComponent } from './import-page-range-picker.component';

const pdf = (source_id: number, name: string, pages: number[], total = pages.length): ImportAiFile => ({
  source_id,
  name,
  kind: 'pdf',
  pages,
  total,
});

/** Como encargado, quiero elegir qué páginas lee la IA para no gastar en las que no me sirven. */
describe('Elegir páginas (u5-02, §14.4, §14.13)', () => {
  let fixture: ComponentFixture<ImportPageRangePickerComponent>;
  let sent: ImportAiRange[][];

  const settle = async (): Promise<void> => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const render = async (files: ImportAiFile[], suggested = files): Promise<void> => {
    TestBed.configureTestingModule({ imports: [ImportPageRangePickerComponent], providers: importReviewProviders() });
    fixture = TestBed.createComponent(ImportPageRangePickerComponent);
    document.body.appendChild(fixture.nativeElement);
    const { setInput } = { setInput: (name: string, value: unknown) => fixture.componentRef.setInput(name, value) };
    setInput('files', files);
    setInput('suggested', suggested);
    setInput('consent', importConsentFixture(Object.fromEntries(files.map((file) => [file.source_id, file.pages]))));
    setInput('isOpen', true);
    sent = [];
    fixture.componentInstance.confirmed.subscribe((ranges) => sent.push(ranges));
    await settle();
  };
  const dialog = (): HTMLElement => fixture.nativeElement.querySelector('[role="dialog"]');
  const inputs = (file: number): HTMLInputElement[] =>
    Array.from(dialog().querySelectorAll<HTMLInputElement>(`[data-file="${file}"] input`));
  const write = async (input: HTMLInputElement, value: string): Promise<void> => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  };
  const press = async (label: string, scope: ParentNode = dialog()): Promise<void> => {
    Array.from(scope.querySelectorAll('button'))
      .find((button) => button.textContent!.trim() === label)!
      .click();
    await settle();
  };
  const total = (): string => dialog().querySelector('[data-testid="total"]')!.textContent!.trim();

  afterEach(() => fixture.destroy());

  it('abre con lo que cabe, suma en vivo y envía los rangos', async () => {
    const files = [pdf(1, 'factura.pdf', pagesTo(14)), pdf(3, 'catalogo.pdf', pagesTo(25))];
    await render(files, firstPages(files, 22));
    expect(inputs(1).map((input) => input.value)).toEqual(['1', '14']);
    expect(inputs(3).map((input) => input.value)).toEqual(['1', '8']);
    expect(total()).toBe('22 páginas · ≈ 7 % de tu saldo');
    await write(inputs(3)[0], '5');
    expect(total()).toBe('18 páginas · ≈ 6 % de tu saldo');
    await press('Leer 18 páginas');
    expect(sent).toEqual([
      [
        { source_id: 1, from: 1, to: 14 },
        { source_id: 3, from: 5, to: 8 },
      ],
    ]);
    expect(dialog()).toBeNull();
  });

  it('una página que no existe se dice en su campo, con el foco ahí, y no envía', async () => {
    await render([pdf(1, 'factura.pdf', pagesTo(14))]);
    await write(inputs(1)[1], '20');
    expect(dialog().textContent).toContain('El PDF tiene 14 páginas');
    await press('Leer 0 páginas');
    expect(sent).toEqual([]);
    expect(document.activeElement).toBe(inputs(1)[1]);
    await write(inputs(1)[0], '9');
    await write(inputs(1)[1], '3');
    expect(dialog().textContent).toContain('Debe ser igual o mayor que «Desde»');
  });

  it('en un PDF mixto cuenta y envía solo las páginas sin texto', async () => {
    await render([pdf(1, 'mixto.pdf', [2, 5, 6], 10)]);
    expect(dialog().textContent).toContain('Las demás páginas ya se leyeron sin IA');
    await write(inputs(1)[0], '1');
    await write(inputs(1)[1], '10');
    await press('Leer 3 páginas');
    expect(sent).toEqual([
      [
        { source_id: 1, from: 2, to: 2 },
        { source_id: 1, from: 5, to: 6 },
      ],
    ]);
  });

  it('«Ninguna» y «Todas»; sin páginas pide elegir una', async () => {
    await render([pdf(1, 'a.pdf', pagesTo(4))]);
    await press('Ninguna');
    expect(total()).toBe('0 páginas');
    await press('Leer 0 páginas');
    expect(dialog().querySelector('[data-testid="problem"]')!.textContent).toBe('Elige al menos una página');
    await press('Todas');
    expect(dialog().querySelector('[data-testid="problem"]')).toBeNull();
    expect(total()).toContain('4 páginas');
    expect(sent).toEqual([]);
  });

  it('más de 50 páginas no se envían y dice el máximo', async () => {
    const files = [pdf(1, 'catalogo.pdf', pagesTo(60))];
    await render(files, firstPages(files));
    expect(inputs(1)[1].value).toBe('50');
    await press('Todas');
    expect(dialog().querySelector('[data-testid="problem"]')!.textContent).toBe('Elige hasta 50 páginas');
    await press('Leer 60 páginas');
    expect(sent).toEqual([]);
  });
});
