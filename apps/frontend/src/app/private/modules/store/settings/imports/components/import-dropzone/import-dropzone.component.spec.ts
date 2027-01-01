import { TestBed } from '@angular/core/testing';

import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import { ImportDropzoneComponent, importFormatsLine } from './import-dropzone.component';
import { IMPORT_ENABLED_SCOPE, IMPORT_LIMITS } from '../../../../../../../shared/constants/import-decisions';

describe('ImportDropzone (u5-01, §14.4)', () => {
  const setup = () => {
    const fixture = TestBed.createComponent(ImportDropzoneComponent);
    const emitted: File[][] = [];
    fixture.componentInstance.filesSelected.subscribe((files) => emitted.push(files));
    fixture.detectChanges();
    return { fixture, emitted, el: fixture.nativeElement as HTMLElement };
  };

  const zone = (el: HTMLElement): HTMLElement => el.querySelector('[data-testid="zone"]')!;

  const capture = () => new File([new Uint8Array([137, 80, 78, 71])], 'captura.png', { type: 'image/png' });

  it('«Elegir archivo» es un botón con aria-describedby a la línea de formatos', () => {
    const { el } = setup();
    const button = el.querySelector('button')!;
    expect(button.getAttribute('type')).toBe('button');
    const described = el.querySelector(`#${button.getAttribute('aria-describedby')}`)!;
    expect(described.textContent).toContain(importFormatsLine(false));
    const input = el.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.multiple).toBeTrue();
    expect(button.contains(input)).toBeFalse();
    expect(button.textContent).toContain('Elegir archivo');
  });

  it('grande al empezar: Vex, los formatos y los límites a la vista; con archivos queda una fila corta', () => {
    const { fixture, el } = setup();
    expect(el.querySelector('app-import-vex')).not.toBeNull();
    expect(el.textContent).toContain('Suelta aquí tu Excel');
    const chips = Array.from(el.querySelectorAll('li')).map((chip) => chip.textContent!.trim());
    expect(chips).toEqual(['Excel', 'CSV', 'Texto con columnas', 'Hasta 10 archivos', 'Hasta 10.000 registros']);
    fixture.componentRef.setInput('compact', true);
    fixture.detectChanges();
    expect(el.querySelector('app-import-vex')).toBeNull();
    expect(el.querySelectorAll('li').length).toBe(0);
    expect(el.querySelector('button')!.textContent).toContain('Agregar archivo');
    for (const icon of ['upload-cloud', 'plus']) expect(Object.keys(ICON_REGISTRY)).toContain(icon);
  });

  it('tocar cualquier parte de la caja abre el selector una sola vez, también desde el botón', () => {
    const { fixture, el } = setup();
    const opened = spyOn(el.querySelector<HTMLInputElement>('input[type="file"]')!, 'click');
    zone(el).click();
    expect(opened).toHaveBeenCalledTimes(1);
    el.querySelector('button')!.click();
    expect(opened).toHaveBeenCalledTimes(2);
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    zone(el).click();
    el.querySelector('button')!.click();
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it('la línea de formatos sale del alcance encendido, sin PDF ni fotos', () => {
    expect(importFormatsLine(false)).toBe(
      `Excel, CSV o texto con columnas · hasta ${IMPORT_LIMITS.maxFilesPerRun} archivos`,
    );
    expect(importFormatsLine(true)).toBe('Excel o CSV');
  });

  it('al encender formatos y texto libre en otra fase, la línea los nombra sola', () => {
    const scope = { formats: [...IMPORT_ENABLED_SCOPE.formats, 'pdf', 'jpg'], free_text: true };
    expect(importFormatsLine(false, scope)).toBe(
      `Excel, CSV, PDF, fotos o texto · hasta ${IMPORT_LIMITS.maxFilesPerRun} archivos`,
    );
  });

  it('el selector de archivos solo ofrece los formatos encendidos', () => {
    const { el } = setup();
    expect(el.querySelector('input[type="file"]')!.getAttribute('accept')).toBe('.xlsx,.xls,.csv,.tsv,.txt');
  });

  it('Ctrl+V de una captura la agrega', () => {
    const { emitted } = setup();
    const data = new DataTransfer();
    data.items.add(capture());
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
    expect(emitted.length).toBe(1);
    expect(emitted[0][0].name).toBe('captura.png');
  });

  it('pegar texto en un campo no se toma como archivo', () => {
    const { emitted } = setup();
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    const data = new DataTransfer();
    data.items.add(capture());
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
    textarea.remove();
    expect(emitted.length).toBe(0);
  });

  it('soltar archivos los emite y muestra «Suelta para subir» al arrastrar', () => {
    const { fixture, emitted, el } = setup();
    const box = zone(el);
    const data = new DataTransfer();
    data.items.add(new File(['a,b'], 'a.csv', { type: 'text/csv' }));
    data.items.add(new File(['x'], 'b.pdf', { type: 'application/pdf' }));
    box.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(box.textContent).toContain('Suelta para subir');
    expect(box.classList).toContain('bg-primary/10');
    box.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(emitted[0].map((file) => file.name)).toEqual(['a.csv', 'b.pdf']);
    expect(box.textContent).not.toContain('Suelta para subir');
  });

  it('mientras se crea la importación, soltar no emite y el navegador no abre el archivo', () => {
    const { fixture, emitted, el } = setup();
    fixture.componentRef.setInput('disabled', true);
    fixture.detectChanges();
    const button = el.querySelector('button')!;
    // `aria-disabled`, not `disabled`: a disabled button gets no drag events.
    expect(button.disabled).toBeFalse();
    expect(button.getAttribute('aria-disabled')).toBe('true');
    const data = new DataTransfer();
    data.items.add(new File(['a,b'], 'a.csv', { type: 'text/csv' }));
    const over = new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true });
    const drop = new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
    button.dispatchEvent(over);
    button.dispatchEvent(drop);
    expect(over.defaultPrevented).toBeTrue();
    expect(drop.defaultPrevented).toBeTrue();
    expect(emitted.length).toBe(0);
  });
});
