import { TestBed } from '@angular/core/testing';

import { ImportDropzoneComponent, importFormatsLine } from './import-dropzone.component';
import { IMPORT_ENABLED_SCOPE, IMPORT_LIMITS } from '../../../../../../../shared/constants/import-decisions';
import { onImportScreen } from '../../pages/run/review/review.testing';

describe('ImportDropzone (u5-01, §14.4)', () => {
  const setup = () => {
    const fixture = TestBed.createComponent(ImportDropzoneComponent);
    const emitted: File[][] = [];
    fixture.componentInstance.filesSelected.subscribe((files) => emitted.push(files));
    fixture.detectChanges();
    return { fixture, emitted, el: fixture.nativeElement as HTMLElement };
  };

  const capture = () => new File([new Uint8Array([137, 80, 78, 71])], 'captura.png', { type: 'image/png' });

  it('«Elegir archivo» es un botón de verdad, con aria-describedby a la línea de formatos', () => {
    const { el } = setup();
    const button = el.querySelector('button')!;
    expect(button.getAttribute('type')).toBe('button');
    const described = el.querySelector(`#${button.getAttribute('aria-describedby')}`)!;
    expect(described.textContent).toContain(importFormatsLine(false));
    const input = el.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.multiple).toBeTrue();
    expect(button.contains(input)).toBeFalse();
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

  it('toda el área abre el selector una sola vez, y sus formatos y el límite están a la vista', () => {
    const { el } = setup();
    const picker = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    const opened = spyOn(picker, 'click');
    el.querySelector<HTMLElement>('[data-testid="zone"]')!.click();
    expect(opened).toHaveBeenCalledTimes(1);
    el.querySelector('button')!.click();
    expect(opened).toHaveBeenCalledTimes(2);
    const chips = Array.from(el.querySelectorAll('ul li')).map((chip) => chip.textContent!.trim());
    expect(chips.slice(0, 2)).toEqual(['Excel', 'CSV']);
    expect(chips.at(-1)).toMatch(/^Hasta [\d.]+ registros$/);
  });

  it('con archivos ya puestos queda en una sola línea, sin Vex', () => {
    const { fixture, el } = setup();
    expect(el.querySelector('app-import-vex')).not.toBeNull();
    fixture.componentRef.setInput('compact', true);
    fixture.detectChanges();
    expect(el.querySelector('app-import-vex')).toBeNull();
    expect(el.querySelectorAll('button').length).toBe(1);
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
    const button = el.querySelector('button')!;
    const zone = el.querySelector<HTMLElement>('[data-testid="zone"]')!;
    const data = new DataTransfer();
    data.items.add(new File(['a,b'], 'a.csv', { type: 'text/csv' }));
    data.items.add(new File(['x'], 'b.pdf', { type: 'application/pdf' }));
    button.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(zone.textContent).toContain('Suelta para subir');
    expect(zone.classList).toContain('border-primary');
    button.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(emitted[0].map((file) => file.name)).toEqual(['a.csv', 'b.pdf']);
    expect(zone.textContent).not.toContain('Suelta para subir');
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

  it('con archivos ya elegidos: en el celular el texto va a todo el ancho y los botones bajan; en computador, una línea', async () => {
    const { fixture, el } = setup();
    fixture.componentRef.setInput('compact', true);
    document.body.appendChild(el);
    fixture.detectChanges();
    const measure = () => {
      const zone = el.querySelector<HTMLElement>('[data-testid="zone"]')!;
      const [words, buttons] = Array.from(zone.children).map((node) => node.getBoundingClientRect());
      const style = getComputedStyle(zone);
      return { words, buttons, inner: zone.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
    };
    await onImportScreen(390, 844, () => {
      const { words, buttons, inner } = measure();
      expect(inner).toBeGreaterThan(280);
      expect(words.width).toBeGreaterThan(inner - 2);
      expect(buttons.top).toBeGreaterThanOrEqual(words.bottom);
    });
    await onImportScreen(1440, 900, () => {
      const { words, buttons } = measure();
      expect(buttons.left).toBeGreaterThanOrEqual(words.right);
      expect(buttons.top).toBeLessThan(words.bottom);
    });
    el.remove();
  });
});
