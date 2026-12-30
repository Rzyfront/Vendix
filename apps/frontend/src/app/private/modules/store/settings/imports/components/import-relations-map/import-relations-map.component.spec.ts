import { signal } from '@angular/core';
import { of } from 'rxjs';
import { type ComponentFixture, TestBed } from '@angular/core/testing';

import {
  importColumnsFixture,
  importCountsFixture,
  importReviewProviders,
  importTableFixture,
} from '../../pages/run/review/review.testing';
import { IMPORT_WIDE_SCREEN } from '../import-table-editor/table-editor-model';
import { type ImportRelationChange, ImportRelationModalComponent } from './import-relation-modal.component';
import { type ImportRelationEdge, ImportRelationsMapComponent } from './import-relations-map.component';

const products = importTableFixture({ counts: importCountsFixture({ total: 412, create: 409, error: 3 }) });
const orders = importTableFixture({ table_id: '11', target: 'purchase_orders', locator: 'Compras', counts: importCountsFixture({ total: 24 }) });
const uses: ImportRelationEdge = {
  from_table_id: '11',
  to_target: 'products',
  from_column: '1',
  to_field: 'sku',
  new_count: 6,
  matched_count: 18,
  derived_preview: [],
};
const categories: ImportRelationEdge = {
  from_table_id: '10',
  to_target: 'categories',
  new_count: 5,
  matched_count: 0,
  derived_preview: ['Camisas', 'Gorras', 'Faldas'],
};

/**
 * Como dueño de una tienda, en Revisar, quiero ver qué trae mi archivo y cómo
 * se relaciona, para entender qué se va a crear.
 */
describe('Mapa de relaciones (u5-03, §14.4 «Lo que encontramos»)', () => {
  const wide = signal(true);
  let fixture: ComponentFixture<ImportRelationsMapComponent>;
  const show = (tables = [products, orders], relations = [uses, categories]): HTMLElement => {
    fixture = TestBed.createComponent(ImportRelationsMapComponent);
    fixture.componentRef.setInput('tables', tables);
    fixture.componentRef.setInput('relations', relations);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  beforeEach(() => {
    wide.set(true);
    TestBed.configureTestingModule({ providers: [...importReviewProviders(), { provide: IMPORT_WIDE_SCREEN, useValue: wide }] });
  });

  it('cada módulo con cuántos trae y sus errores; lo que se creará solo, con sus nombres', () => {
    const el = show();
    expect(el.querySelector('[data-node="table:10"]')!.textContent).toMatch(/Productos\s*412 registros/);
    expect(el.querySelector('[data-node="table:10"]')!.textContent).toContain('3 con error');
    expect(el.querySelector('[data-node="target:categories"]')!.textContent).toContain('Se crearán: Camisas, Gorras, Faldas y 2 más');
    expect(el.querySelector('[data-node="target:categories"] button')).toBeNull();
    expect(el.querySelector('[data-edge]')!.textContent).toContain('18 coinciden · 6 nuevas');
  });

  it('pulsar un módulo abre su tabla y «Relacionar con…» abre las relaciones', () => {
    const el = show();
    const opened: string[] = [];
    const relate = jasmine.createSpy('relate');
    fixture.componentInstance.openTable.subscribe((id) => opened.push(id));
    fixture.componentInstance.relate.subscribe(relate);
    el.querySelector<HTMLButtonElement>('[data-node="table:11"] button')!.click();
    expect(opened).toEqual(['11']);
    Array.from(el.querySelectorAll('button')).find((button) => button.textContent!.includes('Relacionar con…'))!.click();
    expect(relate).toHaveBeenCalledTimes(1);
  });

  it('junto al panorama, sin relaciones no hay sección; con una, sí (u5-55)', () => {
    const el = show([products, orders], []);
    fixture.componentRef.setInput('linksOnly', true);
    fixture.detectChanges();
    expect(el.textContent!.trim()).toBe('');
    fixture.componentRef.setInput('relations', [uses]);
    fixture.detectChanges();
    expect(el.textContent).toContain('Cómo se relaciona');
    expect(el.textContent).toContain('1 relación');
  });

  it('con un solo módulo no se pinta; en el teléfono llega plegado', () => {
    expect(show([products], []).textContent!.trim()).toBe('');
    wide.set(false);
    expect(show().querySelector('[data-node]')).toBeNull();
  });

  describe('la tarjeta de una relación', () => {
    let modal: ComponentFixture<ImportRelationModalComponent>;
    let changes: ImportRelationChange[];
    const open = async (): Promise<HTMLElement> => {
      modal = TestBed.createComponent(ImportRelationModalComponent);
      modal.componentRef.setInput('table', orders);
      modal.componentRef.setInput('tables', [products, orders]);
      modal.componentRef.setInput('columns', {
        '10': importColumnsFixture(),
        '11': importColumnsFixture({
          table_id: '11',
          columns: [
            { column: '0', header: 'Cantidad', samples: ['2'], field: 'quantity', decided_by: 'rule' },
            { column: '1', header: 'Ref', samples: ['CA-1'], field: 'sku', decided_by: 'rule', relation: { to_target: 'products', to_field: 'sku' } },
          ],
        }),
      });
      modal.componentRef.setInput('relations', [uses]);
      modal.componentRef.setInput('isOpen', true);
      changes = [];
      modal.componentInstance.saved.subscribe((change) => changes.push(change));
      document.body.appendChild(modal.nativeElement);
      modal.detectChanges();
      await modal.whenStable();
      modal.detectChanges();
      return modal.nativeElement;
    };
    const press = (el: HTMLElement, label: string): void => {
      Array.from(el.querySelectorAll('button')).find((button) => button.textContent!.trim() === label)!.click();
      modal.detectChanges();
    };

    it('dice «18 coinciden · 6 nuevas», pide lo que falta y guarda la columna y el dato', async () => {
      const el = await open();
      expect(el.querySelector('[data-testid="relation-counts"]')!.textContent).toBe('18 coinciden · 6 nuevas');
      press(el, 'Guardar relación');
      expect(changes).toEqual([]);
      expect(el.textContent).toContain('Elige la columna y con qué se relaciona');
      press(el, 'Cambiar');
      expect(el.querySelector('h2, h3')!.textContent).toContain('¿Cómo se relacionan Compras y Productos?');
      press(el, 'Guardar relación');
      expect(changes).toEqual([{ table_id: '11', column: '1', to_target: 'products', to_field: 'sku' }]);
    });

    it('una relación declarada también se cambia, y dice cuántas coinciden antes de guardar (u5-31)', async () => {
      const el = await open();
      const asked: unknown[] = [];
      modal.componentRef.setInput('counter', (table: string, relation: object) => {
        asked.push({ table, ...relation });
        return of({ matched_count: 4, new_count: 2 });
      });
      press(el, 'Cambiar');
      await modal.whenStable();
      modal.detectChanges();
      expect(asked).toEqual([{ table: '11', column: '1', to_target: 'products', to_field: 'sku' }]);
      expect(el.querySelector('[data-testid="relation-preview"]')!.textContent).toBe('4 coinciden · 2 nuevas');
      expect(changes).toEqual([]);
    });

    it('«No relacionar» quita la relación de esa columna', async () => {
      const el = await open();
      press(el, 'Cambiar');
      press(el, 'No relacionar');
      expect(changes).toEqual([{ table_id: '11', column: '1', to_target: null }]);
    });
  });
});
