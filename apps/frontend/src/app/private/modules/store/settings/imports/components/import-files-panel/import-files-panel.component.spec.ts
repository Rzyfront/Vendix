import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { importCountsFixture, importReviewProviders, importTableFixture } from '../../pages/run/review/review.testing';
import type { ImportReviewTable } from '../../services/review.api';
import { importSourceFixture } from '../../state/import-run.testing';
import { ImportFilesPanelComponent } from './import-files-panel.component';

describe('ImportFilesPanel (u5-03a, §14.4 «Archivos», D21)', () => {
  let fixture: ComponentFixture<ImportFilesPanelComponent>;

  const show = (tables: ImportReviewTable[], sources = [importSourceFixture()]): HTMLElement => {
    TestBed.configureTestingModule({ providers: [provideRouter([]), ...importReviewProviders()] });
    fixture = TestBed.createComponent(ImportFilesPanelComponent);
    fixture.componentRef.setInput('sources', sources);
    fixture.componentRef.setInput('tables', tables);
    fixture.componentRef.setInput('modules', [
      { value: 'customers', label: 'Clientes' },
      { value: 'suppliers', label: 'Proveedores' },
    ]);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    TestBed.tick();
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  const line = (id: string): HTMLElement => fixture.nativeElement.querySelector(`[data-table="${id}"]`);
  const button = (label: string, scope: ParentNode = fixture.nativeElement): HTMLButtonElement | undefined =>
    Array.from(scope.querySelectorAll('button')).find((entry) => entry.textContent?.includes(label));
  const out = (patch: Partial<ImportReviewTable>): ImportReviewTable =>
    importTableFixture({ target: null, counts: importCountsFixture({}), received_rows: 8, ...patch });

  it('todo se importa: plegado, con cuántos archivos y tablas', () => {
    const el = show([importTableFixture()]);
    expect(el.textContent).toContain('1 archivo · 1 tabla');
    expect(line('10')).toBeNull();
  });

  it('hoja oculta y tabla de totales: nombre, motivo y filas, sin «Importar esta hoja»', () => {
    show([
      out({ table_id: '11', locator: 'Nómina', unsupported_kind: 'hidden_sheet' }),
      out({ table_id: '12', locator: 'Resumen', ignored_reason: 'totals', received_rows: 1 }),
    ]);
    expect(fixture.nativeElement.textContent).toContain('2 hojas no se importan');
    expect(line('11').textContent).toContain('Nómina');
    expect(line('11').textContent).toContain('8 filas');
    expect(line('11').textContent).toContain(
      'Hoja oculta: no se carga. Si la necesitas, muéstrala en Excel y vuelve a subir el archivo',
    );
    expect(line('12').textContent).toContain('No se importa: totales');
    expect(line('12').textContent).toContain('1 fila');
    expect(button('Importar esta hoja')).toBeUndefined();
  });

  it('columnas recortadas en una hoja que no se carga: lo dice aquí; la que se carga lo dice en su tabla', () => {
    const notices = [{ key: 'imports.notice.columns_truncated', params: { max: '200' } }];
    show([out({ table_id: '11', unsupported_kind: 'historical_sales', notices }), importTableFixture({ notices })]);
    expect(line('11').textContent).toContain('Se leyeron las primeras 200 columnas. Las demás quedan en tu archivo guardado');
    expect(line('10').textContent).not.toContain('Se leyeron las primeras');
  });

  it('una hoja dejada por fuera vuelve: se elige el módulo y se envía', () => {
    show([importTableFixture({ left_out: true })]);
    expect(line('10').textContent).toContain('No se importa: la dejaste por fuera');
    const sent: unknown[] = [];
    fixture.componentInstance.importSheet.subscribe((change) => sent.push(change));
    button('Importar esta hoja', line('10'))!.click();
    fixture.detectChanges();
    const select = line('10').querySelector('select')!;
    select.selectedIndex = Array.from(select.options).findIndex((option) => option.text.trim() === 'Proveedores');
    select.dispatchEvent(new Event('change'));
    expect(sent).toEqual([{ table_id: '10', target: 'suppliers' }]);
  });

  it('lo que aún no se importa aquí ofrece «Carga con plantilla»; lo del archivo dice que se guarda', () => {
    show([
      out({ table_id: '11', locator: 'Segmentos', deferred_kind: 'crm_segment_members' }),
      out({ table_id: '12', locator: 'Ventas', unsupported_kind: 'historical_sales' }),
      out({ table_id: '13', locator: 'Gastos', deferred_kind: 'expenses' }),
    ]);
    // Gastos no tiene esa carga.
    expect(line('13').querySelector('a')).toBeNull();
    expect(line('11').textContent).toContain('Segmentos: aún no se importa aquí');
    expect(line('11').querySelector('a')!.getAttribute('href')).toBe('/admin/customers/segments');
    expect(line('12').textContent).toContain('Ventas históricas: Se guarda para consulta');
    expect(line('12').querySelector('a, button')).toBeNull();
  });

  /** Como dueño, en Revisar, quiero saber qué hojas solo se guardan y mandarlas a un módulo si me equivoqué de nombre. */
  describe('hojas que van al archivo (u6-03)', () => {
    const options = (id: string) =>
      Array.from(line(id).querySelector('select')!.options, (option) => option.text.trim()).filter((text) => text !== 'Elige un módulo');
    const quotes = () => out({ table_id: '12', locator: 'Cotizaciones', unsupported_kind: 'quotes', destination: 'archive', move_to: ['suppliers'] });

    it('«Cambiar destino» ofrece solo los módulos que dice el servidor y envía el elegido', () => {
      show([quotes()]);
      expect(line('12').textContent).toContain('Cotizaciones: Se guarda para consulta');
      const sent: unknown[] = [];
      fixture.componentInstance.importSheet.subscribe((change) => sent.push(change));
      button('Cambiar destino', line('12'))!.click();
      fixture.detectChanges();
      expect(options('12')).toEqual(['Proveedores']);
      const select = line('12').querySelector('select')!;
      select.selectedIndex = Array.from(select.options).findIndex((option) => option.text.trim() === 'Proveedores');
      select.dispatchEvent(new Event('change'));
      expect(sent).toEqual([{ table_id: '12', target: 'suppliers' }]);
    });

    it('el encabezado las nombra aparte de las que no se importan, y la tarjeta se abre igual (u5-55)', () => {
      const header = () => fixture.nativeElement.querySelector('[slot="header"]')!.textContent!.replace(/\s+/g, ' ').trim();
      show([importTableFixture(), quotes(), out({ table_id: '14', unsupported_kind: 'other', destination: 'archive' })]);
      expect(header()).toContain('2 hojas se guardan para consulta');
      expect(header()).not.toContain('no se importa');
      expect(line('12')).not.toBeNull();
      const hidden = out({ table_id: '13', unsupported_kind: 'hidden_sheet', destination: 'archive', move_to: [] });
      fixture.componentRef.setInput('tables', [importTableFixture(), quotes(), hidden]);
      fixture.detectChanges();
      expect(header()).toContain('1 hoja se guarda para consulta · 1 hoja no se importa');
    });

    it('una hoja que nadie reconoce se nombra «Este tipo de dato»', () => {
      show([out({ table_id: '12', unsupported_kind: 'other', destination: 'archive', move_to: [] })]);
      expect(line('12').textContent).toContain('Este tipo de dato: Se guarda para consulta');
      expect(button('Cambiar destino', line('12'))).toBeUndefined();
    });

    it('en solo lectura no se cambia el destino; una hoja oculta tampoco lo ofrece', () => {
      show([quotes(), out({ table_id: '13', unsupported_kind: 'hidden_sheet', destination: 'archive', move_to: [] })]);
      expect(button('Cambiar destino', line('13'))).toBeUndefined();
      fixture.componentRef.setInput('readOnly', true);
      fixture.detectChanges();
      expect(button('Cambiar destino')).toBeUndefined();
    });
  });

  it('archivo pasado del máximo: el aviso del servidor y «Quitar archivo»', () => {
    const el = show(
      [],
      [
        importSourceFixture({
          source_id: 4,
          file_name: 'grande.xlsx',
          row_limit: { rows: 73_000, max: 50_000, split_max: 100_000, can_split: false, reason: 'Divide el archivo' },
        }),
        importSourceFixture({ source_id: 5, file_name: 'b.csv', status: 'pending_analysis' }),
      ],
    );
    const removed: number[] = [];
    fixture.componentInstance.removeSource.subscribe((id) => removed.push(id));
    const notice = el.querySelector<HTMLElement>('[data-pending="row_limit:4"]')!;
    expect(notice.textContent).toContain('grande.xlsx');
    expect(notice.textContent).toContain('Divide el archivo');
    button('Quitar archivo', notice)!.click();
    expect(removed).toEqual([4]);
    expect(el.querySelector('[data-pending="analysis"]')!.textContent).toContain('Falta analizar 1 archivo');
  });

  it('solo lectura: ni agregar, ni quitar, ni importar', () => {
    show([importTableFixture({ left_out: true })]);
    fixture.componentRef.setInput('readOnly', true);
    fixture.detectChanges();
    expect(button('Agregar archivo')).toBeUndefined();
    expect(button('Quitar archivo')).toBeUndefined();
    expect(button('Importar esta hoja')).toBeUndefined();
  });

  /** Como dueño de una tienda, en Revisar, quiero resolver desde «Archivos» lo que no entró solo. */
  describe('salidas de cada archivo (u5-03)', () => {
    const limited = (rows: number, can_split: boolean | null) =>
      importSourceFixture({
        status: 'pending_analysis',
        row_limit: { rows, max: 50_000, split_max: 100_000, can_split, reason: `Tu archivo tiene ${rows} filas` },
      });
    const received = (document: ImportReviewTable['received_document']): ImportReviewTable =>
      importTableFixture({ target: null, received_document: document });

    it('73.412 filas: «Dividir en 2 importaciones»; 120.000: solo «Quitar archivo»; ya dividida: ni aviso ni botón', () => {
      show([], [limited(73_412, null)]);
      const split = jasmine.createSpy('split');
      fixture.componentInstance.split.subscribe(split);
      button('Dividir en 2 importaciones')!.click();
      expect(split).toHaveBeenCalledTimes(1);

      fixture.componentRef.setInput('sources', [limited(120_000, false)]);
      fixture.detectChanges();
      expect(button('Dividir en 2 importaciones')).toBeUndefined();
      const notice = fixture.nativeElement.querySelector('[data-pending="row_limit:1"]') as HTMLElement;
      expect(Array.from(notice.querySelectorAll('button')).map((entry) => entry.textContent!.trim())).toEqual(['Quitar archivo']);

      // `true`: el servidor ya separó las partes.
      fixture.componentRef.setInput('sources', [limited(73_412, true)]);
      fixture.detectChanges();
      expect(button('Dividir en 2 importaciones')).toBeUndefined();

      fixture.componentRef.setInput('sources', [limited(73_412, null)]);
      fixture.componentRef.setInput('divided', true);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-pending^="row_limit"]')).toBeNull();
      expect(button('Dividir en 2 importaciones')).toBeUndefined();
    });

    it('factura electrónica: pendiente se registra, si falló dice por qué y se reintenta, registrada no tiene botón', () => {
      const el = show([received({ status: 'pending', action: 'register' })]);
      const sent: string[] = [];
      fixture.componentInstance.registerDocument.subscribe((id) => sent.push(id));
      const zone = (): HTMLElement => el.querySelector('[data-testid="received"]')!;
      expect(zone().textContent).toContain('Factura electrónica: se registra en Documentos recibidos');
      button('Registrar en Documentos recibidos', zone())!.click();
      expect(sent).toEqual(['10']);

      const put = (document: ImportReviewTable['received_document']): void => {
        fixture.componentRef.setInput('tables', [received(document)]);
        fixture.detectChanges();
      };
      put({ status: 'failed', action: 'retry', message: 'El NIT del comprador no es el de tu tienda' });
      expect(zone().textContent).toContain('El NIT del comprador no es el de tu tienda');
      button('Reintentar', zone())!.click();
      expect(sent).toEqual(['10', '10']);

      put({ status: 'registered', action: null, document_id: 5 });
      expect(zone().textContent).toContain('Registrada en Documentos recibidos');
      expect(zone().querySelector('button')).toBeNull();
    });

    it('páginas sin leer: se ven sin abrir nada y «Escribir a mano» las lleva', () => {
      const el = show([], [importSourceFixture({ format: 'pdf', pages_total: 9, pages_unread: [3, 4, 5, 8] })]);
      expect(el.querySelector('[data-testid="unread"]')!.textContent).toContain('págs. 3–5 y 8 sin leer');
      const asked: object[] = [];
      fixture.componentInstance.writeByHand.subscribe((pages) => asked.push(pages));
      button('Escribir a mano')!.click();
      expect(asked).toEqual([{ source_id: 1, pages: [3, 4, 5, 8] }]);
    });

    it('un archivo rechazado se anuncia una vez, con su motivo', () => {
      const el = show([]);
      const file = { id: 1, name: 'foto.gif', size: 1, format: null, status: 'rejected' as const, percent: 0, error: 'Ese formato no se puede leer' };
      const said = (): string => el.querySelector('[role="status"][data-testid="rejected"]')!.textContent!.trim();
      expect(said()).toBe('');
      fixture.componentRef.setInput('localFiles', [file]);
      fixture.detectChanges();
      TestBed.tick();
      fixture.detectChanges();
      expect(said()).toBe('foto.gif: Ese formato no se puede leer');
    });

    it('«Agregar archivo» no está dentro de la cabecera de la tarjeta plegable', () => {
      show([importTableFixture()]);
      expect(button('Agregar archivo')!.closest('app-expandable-card')).toBeNull();
    });

    it('«Subir versión corregida» dice de qué archivo es', () => {
      const el = show([importTableFixture({ left_out: true })]);
      const sent: { source_id: number; file: File }[] = [];
      fixture.componentInstance.fileCorrected.subscribe((change) => sent.push(change));
      const picker = el.querySelector<HTMLInputElement>('input[data-corrected]')!;
      spyOn(picker, 'click');
      el.querySelector<HTMLButtonElement>('button[aria-label="Subir versión corregida de productos_siigo.xlsx"]')!.click();
      expect(picker.click).toHaveBeenCalledTimes(1);
      const data = new DataTransfer();
      data.items.add(new File(['a'], 'corregido.xlsx'));
      picker.files = data.files;
      picker.dispatchEvent(new Event('change'));
      expect(sent.map(({ source_id, file }) => [source_id, file.name])).toEqual([[1, 'corregido.xlsx']]);
    });
  });
});
