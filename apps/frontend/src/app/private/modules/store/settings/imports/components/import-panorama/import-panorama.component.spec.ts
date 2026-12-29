import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { ICON_REGISTRY } from '../../../../../../../shared/components/icon/icons.registry';
import type { ImportReviewTable } from '../../services/review.api';
import { importCountsFixture, importTableFixture } from '../../pages/run/review/review.testing';
import { importSourceFixture } from '../../state/import-run.testing';
import { ImportPanoramaComponent } from './import-panorama.component';

/**
 * Como dueño que trae todo su negocio en un archivo, en Revisar, quiero ver de
 * un vistazo qué módulos vienen, cuáles están listos y qué se queda guardado.
 */
describe('ImportPanorama (u5-53)', () => {
  let fixture: ComponentFixture<ImportPanoramaComponent>;
  const el = (): HTMLElement => fixture.nativeElement;
  const flat = (node: Element | null): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const show = (tables: ImportReviewTable[], left: ImportReviewTable[] = [], waiting: string[] = []): void => {
    fixture = TestBed.createComponent(ImportPanoramaComponent);
    fixture.componentRef.setInput('tables', tables);
    fixture.componentRef.setInput('left', left);
    fixture.componentRef.setInput('sources', [importSourceFixture()]);
    fixture.componentRef.setInput('waiting', new Set(waiting));
    fixture.detectChanges();
  };
  const products = importTableFixture({ counts: importCountsFixture({ total: 1248, create: 1248 }) });
  const customers = importTableFixture({
    table_id: '11', target: 'customers', locator: 'Clientes', counts: importCountsFixture({ total: 3420, create: 3408, error: 12 }),
  });
  const suppliers = importTableFixture({
    table_id: '12', target: 'suppliers', locator: 'Proveedores', counts: importCountsFixture({ total: 86, create: 84, error: 2 }),
  });

  it('una tarjeta por módulo con cantidad y estado; con pregunta y errores, dice los dos', () => {
    show([products, customers, suppliers], [], ['12']);
    expect(flat(el().querySelector('[data-module="10"]'))).toMatch(/Productos ?1\.248 registros Listo/);
    expect(flat(el().querySelector('[data-module="11"]'))).toMatch(/Clientes ?3\.420 registros 12 por corregir/);
    expect(flat(el().querySelector('[data-module="12"]'))).toMatch(/Proveedores ?86 registros Por responder ?2 por corregir/);
    expect(el().querySelector('#import-panorama-kept')).toBeNull();
  });

  it('al tocar una tarjeta pide abrir su tabla', () => {
    show([products, customers]);
    const opened: string[] = [];
    fixture.componentInstance.openTable.subscribe((id) => opened.push(id));
    el().querySelector<HTMLButtonElement>('[data-module="11"]')!.click();
    expect(opened).toEqual(['11']);
  });

  it('aparte, lo que queda guardado o aún no se carga, con su motivo y sin botón', () => {
    show(
      [products, customers],
      [importTableFixture({ table_id: '20', target: null, locator: 'Ventas', unsupported_kind: 'historical_sales', received_rows: 24905, counts: importCountsFixture({}) })],
    );
    const kept = el().querySelector('[data-kept="20"]')!;
    expect(flat(kept)).toContain('Ventas');
    expect(flat(kept)).toContain('24.905 registros');
    expect(flat(kept)).toContain('Ventas históricas: Se guarda para consulta');
    expect(kept.querySelector('button')).toBeNull();
    expect(flat(el().querySelector('#import-panorama-kept'))).toBe('Queda guardado o aún no se carga');
  });

  it('la factura electrónica dice el mismo estado que en Archivos', () => {
    const invoice = (id: string, status: 'pending' | 'registering' | 'registered' | 'failed', message?: string): ImportReviewTable =>
      importTableFixture({ table_id: id, target: null, locator: id, received_document: { status, message } as ImportReviewTable['received_document'] });
    show([products, customers], [invoice('30', 'pending'), invoice('31', 'registering'), invoice('32', 'registered'), invoice('33', 'failed', 'Falta el CUFE')]);
    const said = (id: string): string => flat(el().querySelector(`[data-kept="${id}"]`));
    expect(said('30')).toContain('Factura electrónica: se registra en Documentos recibidos');
    expect(said('31')).toContain('Registrando en Documentos recibidos…');
    expect(said('32')).toContain('Registrada en Documentos recibidos');
    expect(said('33')).toContain('No pudimos registrarla en Documentos recibidos: Falta el CUFE');
  });

  it('dos hojas del mismo módulo se distinguen por su nombre; los íconos existen', () => {
    show([products, importTableFixture({ table_id: '13', locator: 'Bodega 2' })]);
    expect(flat(el().querySelector('[data-module="13"]'))).toContain('Bodega 2');
    for (const module of fixture.componentInstance.modules()) {
      for (const name of [module.icon, ...module.states.map((state) => state.icon)]) expect(Object.keys(ICON_REGISTRY)).toContain(name);
    }
  });
});
