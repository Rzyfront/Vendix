import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import type { ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import {
  importColumnsFixture,
  importRepeatedFixture,
  importRowFixture,
  useImportChoices,
} from '../../pages/run/review/review.testing';
import type { ImportReviewRow } from '../../services/review.api';
import { ImportExistingMatchComponent } from './import-existing-match.component';
import { importMatchLink, importRecordLink } from './import-record-link';

describe('ImportExistingMatch (u5-03a, §18.4.1 · §14.9)', () => {
  let fixture: ComponentFixture<ImportExistingMatchComponent>;

  const show = (row: Partial<ImportReviewRow>, target: ImportTargetKey = 'customers'): HTMLElement => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    fixture = TestBed.createComponent(ImportExistingMatchComponent);
    fixture.componentRef.setInput('row', importRowFixture(2, { action: 'skip', status: 'warning', ...row }));
    fixture.componentRef.setInput('target', target);
    fixture.componentRef.setInput('fields', importColumnsFixture().fields);
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  const reason = (el: HTMLElement): string => el.querySelector('[data-testid="match-reason"]')!.textContent!.trim();

  it('ya existe: por qué, enlace en otra pestaña, antes y después, y «Se deja como está»', () => {
    const el = show(
      {
        match: { by: 'sku', value: 'CA-1', existing_id: 9, label: 'Camisa Azul' },
        changes: [{ field: 'base_price', before: '45000', after: null }],
      },
      'products',
    );
    expect(reason(el)).toBe('Ya existe: mismo SKU CA-1');
    const link = el.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/admin/products/edit/9');
    expect(link.target).toBe('_blank');
    expect(link.textContent).toContain('Ver Camisa Azul');
    const changes = el.querySelector('[data-testid="match-changes"]')!.textContent!.replace(/\s+/g, ' ');
    expect(changes).toContain('Precio:');
    expect(changes).toContain('45000');
    expect(changes).toContain('vacío');
    expect(el.querySelector('[data-testid="match-choice"]')!.textContent).toBe('Se deja como está');
  });

  it('cliente de otra tienda: solo el texto, sin nombre, valores ni enlace', () => {
    const el = show({
      // Aunque llegara algo de más, aquí no se pinta.
      match: { by: 'document', other_store: true, value: '900123', label: 'Ana Ruiz', existing_id: 3 },
      changes: [{ field: 'name', before: 'Ana Ruiz', after: 'Ana' }],
    });
    expect(el.querySelector('[data-testid="match-reason"]')!.textContent!.trim()).toBe('Ya existe en otra tienda de tu organización');
    expect(el.textContent).not.toContain('Ana');
    expect(el.textContent).not.toContain('900123');
    expect(el.querySelector('a')).toBeNull();
  });

  it('posible repetido: dice a quién se parece; qué hacer lo dicen las opciones de al lado', () => {
    const el = show({ match: { by: 'name', existing_id: 3, label: 'Ana Ruiz' }, changes: [] });
    expect(reason(el)).toBe('Posible repetido: se llama igual que Ana Ruiz');
    expect(el.querySelector('a')!.getAttribute('href')).toBe('/admin/customers/3');
    expect(el.textContent).toContain('Tu archivo trae los mismos datos');
  });

  it('posible repetido de otra fila del mismo archivo: dice cuál, sin enlace', () => {
    const message = 'Posible repetido de la fila 14 de «Hoja 2»: tiene el mismo nombre.';
    const el = show({
      match: { by: 'name', same_file_row: 'Hoja 2!14', label: 'Ana Ruiz' },
      issues: [{ code: 'possible_duplicate', message, severity: 'warning' }],
    });
    expect(reason(el)).toBe(message);
    expect(el.querySelector('a')).toBeNull();
  });

  it('existencias de un producto que ya estaba: enlaza al producto', () => {
    const el = show({ match: { by: 'sku', existing_id: 21 } }, 'inventory_adjustments');
    expect(el.querySelector('a')!.getAttribute('href')).toBe('/admin/products/edit/21');
  });

  it('un solo mapa: lo que una fila escribió es el ajuste, y lo que repite es el producto (u6-16)', () => {
    expect(importRecordLink('inventory_adjustments', 21)).toEqual({ route: '/admin/inventory/adjustments', query: { adjustmentId: 21 } });
    expect(importMatchLink('inventory_adjustments', 21)).toEqual({ route: '/admin/products/edit/21' });
    expect(importMatchLink('customers', 3)).toEqual(importRecordLink('customers', 3));
    expect(importRecordLink('employees', 3)).toBeNull();
  });

  it('una fila que no repite nada no pinta nada', () => {
    expect(show({ action: 'create' }).textContent!.trim()).toBe('');
  });

  describe('cuando la persona puede elegir (u6-18, §18.4.3)', () => {
    useImportChoices();
    const changes = (el: HTMLElement): HTMLElement => el.querySelector('[data-testid="match-changes"]')!;
    const words = (el: HTMLElement): string => el.textContent!.replace(/\s+/g, ' ').trim();

    it('«Reemplazar»: dice lo que queda y resalta lo que se borra; «Dejar» lo muestra solo como diferencia', () => {
      const row = importRepeatedFixture(4, {
        action: 'update',
        existing_choice: 'replace',
        issues: [{ code: 'existing_record', message: 'Ya existe: mismo SKU SKU-4. Se reemplaza: las columnas del archivo quedan como en el archivo.', severity: 'warning' }],
        changes: [
          { field: 'base_price', before: '900', after: '1000' },
          { field: 'barcode', before: '770123', after: null },
        ],
      });
      let el = show(row, 'products');
      expect(reason(el)).toContain('Se reemplaza');
      expect(words(changes(el))).toContain('Lo que cambia:');
      const cleared = changes(el).querySelectorAll('[data-cleared]');
      expect(cleared.length).toBe(1);
      expect(words(cleared[0] as HTMLElement)).toContain('Código de barras: Hoy: 770123');
      expect(words(cleared[0] as HTMLElement)).toContain('se borra');

      TestBed.resetTestingModule();
      el = show({ ...row, action: 'skip', existing_choice: 'keep' }, 'products');
      expect(words(changes(el))).toContain('Tu archivo trae distinto:');
      expect(changes(el).querySelector('[data-cleared]')).toBeNull();
      expect(words(changes(el))).toContain('vacío');
    });

    it('la cantidad dice en qué bodega queda y que cambia el inventario', () => {
      const el = show(
        importRepeatedFixture(4, {
          action: 'update',
          existing_choice: 'update',
          changes: [{ field: 'stock_quantity', before: '7', after: '12', high_impact: true, location: 'Bodega Norte' }],
        }),
        'products',
      );
      expect(words(changes(el))).toContain('en Bodega Norte');
      expect(words(changes(el))).toContain('cambia tu inventario');
    });

    it('ya no promete una próxima versión: ni en la de otra tienda, ni en la que solo queda como está', () => {
      let el = show({ match: { by: 'document', other_store: true }, existing_choice: 'keep', existing_choices: ['keep', 'update'] });
      expect(words(el)).toBe('Ya existe en otra tienda de tu organización');
      TestBed.resetTestingModule();
      el = show({ match: { by: 'sku', existing_id: 21 } }, 'inventory_adjustments');
      expect(el.querySelector('[data-testid="match-choice"]')!.textContent).toBe('Se deja como está');
    });
  });
});
