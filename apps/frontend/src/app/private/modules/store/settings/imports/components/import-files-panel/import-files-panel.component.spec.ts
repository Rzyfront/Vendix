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

  it('lo que aún no se importa aquí ofrece «Carga con plantilla»; lo no soportado dice cuándo', () => {
    show([
      out({ table_id: '11', locator: 'Empleados', deferred_kind: 'employees' }),
      out({ table_id: '12', locator: 'Ventas', unsupported_kind: 'historical_sales' }),
    ]);
    expect(line('11').textContent).toContain('Empleados: aún no se importa aquí');
    expect(line('11').querySelector('a')!.getAttribute('href')).toBe('/admin/payroll/employees');
    expect(line('12').textContent).toContain('Se podrá cargar en la próxima versión. Tu archivo queda guardado.');
    expect(line('12').querySelector('a, button')).toBeNull();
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
});
