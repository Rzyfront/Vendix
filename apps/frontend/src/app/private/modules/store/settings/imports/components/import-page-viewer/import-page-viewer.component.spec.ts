import { signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, of, throwError } from 'rxjs';

import { importReviewProviders } from '../../pages/run/review/review.testing';
import { importSourceFixture } from '../../state/import-run.testing';
import { IMPORT_PANEL_SCREEN } from '../import-table-editor/table-editor-model';
import { type ImportPageReader, ImportPageViewerComponent, importRowLine } from './import-page-viewer.component';

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/** Como encargado, en Revisar, quiero ver la hoja original al lado de lo leído, para comparar sin abrir el archivo. */
describe('ImportPageViewer (u5-03, §14.4 «Origen» · §11.2)', () => {
  const panel = signal(true);
  let fixture: ComponentFixture<ImportPageViewerComponent>;
  let reader: jasmine.Spy<ImportPageReader>;
  const show = (inputs: Record<string, unknown> = {}): HTMLElement => {
    fixture = TestBed.createComponent(ImportPageViewerComponent);
    const all = { isOpen: true, source: importSourceFixture({ format: 'pdf', file_name: 'factura.pdf', pages_total: 3 }), reader, ...inputs };
    for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  const button = (label: string): HTMLButtonElement | undefined =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button')).find(
      (entry) => entry.getAttribute('aria-label') === label || entry.textContent!.trim() === label,
    );
  beforeEach(() => {
    panel.set(true);
    reader = jasmine.createSpy('reader').and.returnValue(of({ image_url: PIXEL }));
    TestBed.configureTestingModule({ providers: [...importReviewProviders(), { provide: IMPORT_PANEL_SCREEN, useValue: panel }] });
  });

  it('desde 1280 px es un panel; por debajo, un diálogo', () => {
    expect(show().querySelector('aside')!.getAttribute('aria-label')).toBe('Documento original');
    panel.set(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('aside')).toBeNull();
    expect(fixture.nativeElement.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('«Mejorar con IA» no sale en una página escrita a mano o excluida (u5-31)', () => {
    show({ canImprove: true, page: 2, source: importSourceFixture({ format: 'pdf', pages_total: 3, pages_not_rereadable: [2] }) });
    expect(button('Mejorar con IA')).toBeUndefined();
    button('Página siguiente')!.click();
    fixture.detectChanges();
    expect(button('Mejorar con IA')).toBeDefined();
  });

  it('pasa de página sin salirse y cada una se vuelve a pedir', () => {
    const el = show();
    expect(el.textContent).toContain('pág. 1 de 3');
    expect(button('Página anterior')!.disabled).toBeTrue();
    button('Página siguiente')!.click();
    fixture.detectChanges();
    button('Página siguiente')!.click();
    fixture.detectChanges();
    expect(el.textContent).toContain('pág. 3 de 3');
    expect(button('Página siguiente')!.disabled).toBeTrue();
    expect(reader.calls.allArgs()).toEqual([[1, 1], [1, 2], [1, 3]]);
    expect(el.querySelector('img')!.alt).toBe('Página 3 de factura.pdf');
  });

  it('una página con texto marca la línea de la fila que se mira', () => {
    reader.and.returnValue(of({ text: 'FACTURA 12\nCamisa Azul  2  45.000\nGorra  1  20.000', text_truncated: true }));
    const el = show({ row: ['camisa azul', '45.000'] });
    expect(el.querySelector('mark')!.textContent).toBe('Camisa Azul  2  45.000');
    expect(el.textContent).toContain('Mostramos solo el comienzo del texto');
    expect(importRowLine(['uno', 'dos'], ['tres', 'cuatro'])).toBe(-1);
  });

  it('cargando y con error dice qué pasa, y se puede reintentar', () => {
    reader.and.returnValue(NEVER);
    expect(show().querySelector('[aria-label="Cargando la página"]')).not.toBeNull();
    reader.and.returnValue(throwError(() => new Error('x')));
    fixture.componentInstance.read();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No pudimos mostrar esta página; intenta de nuevo');
    reader.and.returnValue(of({ image_url: PIXEL }));
    button('Reintentar')!.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('img')).not.toBeNull();
  });

  it('«Excluir página», «Escribir a mano» y, si se puede, «Mejorar con IA» dicen de qué página', () => {
    show({ page: 2 });
    const asked: string[] = [];
    fixture.componentInstance.exclude.subscribe((page) => asked.push(`exclude ${page}`));
    fixture.componentInstance.writeByHand.subscribe((page) => asked.push(`manual ${page}`));
    fixture.componentInstance.improve.subscribe((page) => asked.push(`improve ${page}`));
    expect(button('Mejorar con IA')).toBeUndefined();
    fixture.componentRef.setInput('canImprove', true);
    fixture.detectChanges();
    for (const label of ['Excluir página', 'Escribir a mano', 'Mejorar con IA']) button(label)!.click();
    expect(asked).toEqual(['exclude 2', 'manual 2', 'improve 2']);
    fixture.componentRef.setInput('readOnly', true);
    fixture.detectChanges();
    expect(button('Excluir página')).toBeUndefined();
  });
});
