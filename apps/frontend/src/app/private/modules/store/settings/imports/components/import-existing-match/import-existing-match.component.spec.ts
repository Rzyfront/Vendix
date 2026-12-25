import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import type { ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import { importColumnsFixture, importRowFixture } from '../../pages/run/review/review.testing';
import type { ImportReviewRow } from '../../services/review.api';
import { ImportExistingMatchComponent } from './import-existing-match.component';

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
    expect(el.querySelector('[data-testid="match-choice"]')!.textContent).toBe(
      'Se deja como está. Pronto podrás actualizarlo o reemplazarlo',
    );
  });

  it('cliente de otra tienda: solo el texto, sin nombre, valores ni enlace', () => {
    const el = show({
      // Aunque llegara algo de más, aquí no se pinta.
      match: { by: 'document', other_store: true, value: '900123', label: 'Ana Ruiz', existing_id: 3 },
      changes: [{ field: 'name', before: 'Ana Ruiz', after: 'Ana' }],
    });
    expect(el.textContent!.trim()).toBe(
      'Ya existe en otra tienda de tu organización. Podrás agregarlo a esta tienda en la próxima versión',
    );
    expect(el.querySelector('a')).toBeNull();
  });

  it('posible repetido: dice a quién se parece y cómo distinguirlo', () => {
    const el = show({ match: { by: 'name', existing_id: 3, label: 'Ana Ruiz' }, changes: [] });
    expect(reason(el)).toBe('Posible repetido: se llama igual que Ana Ruiz. Si es otro, escríbele su código o documento');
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

  it('una fila que no repite nada no pinta nada', () => {
    expect(show({ action: 'create' }).textContent!.trim()).toBe('');
  });
});
