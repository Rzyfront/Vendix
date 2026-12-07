import { Component, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { PucTreeAccount, PucTreeComponent } from './puc-tree.component';

/**
 * Plan de cuentas (tienda y organización): buscador con resaltado y apertura
 * automática de la jerarquía, filtros combinables que se recuerdan en la
 * sesión, y expandir/colapsar todo.
 */
const ACCOUNTS: PucTreeAccount[] = [
  { id: 1, code: '1', name: 'Activo', parent_id: null, account_type: 'asset', nature: 'debit', is_active: true, accepts_entries: false },
  { id: 2, code: '11', name: 'Disponible', parent_id: 1, account_type: 'asset', nature: 'debit', is_active: true, accepts_entries: false },
  { id: 3, code: '1105', name: 'Caja', parent_id: 2, account_type: 'asset', nature: 'debit', is_active: true, accepts_entries: false },
  { id: 4, code: '110505', name: 'Caja general', parent_id: 3, account_type: 'asset', nature: 'debit', is_active: true, accepts_entries: true, has_movements: true },
  { id: 5, code: '110510', name: 'Cajas menores', parent_id: 3, account_type: 'asset', nature: 'debit', is_active: false, accepts_entries: true },
  { id: 6, code: '4', name: 'Ingresos', parent_id: null, account_type: 'revenue', nature: 'credit', is_active: true, accepts_entries: false },
];

@Component({
  standalone: true,
  imports: [PucTreeComponent],
  template: `<vendix-puc-tree memoryKey="puc:test" [accounts]="accounts" [editable]="true" (edit)="edited = $event" />`,
})
class HostComponent {
  accounts = ACCOUNTS;
  edited: PucTreeAccount | null = null;
}

describe('PucTreeComponent · buscador y filtros del PUC', () => {
  let fixture: ComponentFixture<HostComponent>;
  const KEY = 'vendix:accounting-finder:puc:test';

  async function setup() {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const tree = () =>
    fixture.debugElement.children[0].componentInstance as PucTreeComponent;
  const page = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  /** Only the tree rows (the filter dropdown also lists class names). */
  const text = () =>
    (fixture.nativeElement as HTMLElement).querySelector('div.divide-y')?.textContent ?? '';
  const marks = () =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('mark')).map((m) => m.textContent);

  async function render() {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(() => sessionStorage.removeItem(KEY));
  afterEach(() => sessionStorage.removeItem(KEY));

  it('arranca colapsado: solo se ven las clases', async () => {
    await setup();
    expect(text()).toContain('Activo');
    expect(text()).toContain('Ingresos');
    expect(text()).not.toContain('Caja general');
  });

  it('buscar abre la jerarquía hasta la coincidencia y la resalta', async () => {
    await setup();
    tree().setSearch('caja gen');
    await render();
    expect(text()).toContain('Disponible');
    expect(text()).toContain('Caja general');
    expect(text()).not.toContain('Ingresos');
    expect(marks()).toContain('Caja gen');
    expect(page()).toContain('1 de 6 cuentas coinciden');
  });

  it('los filtros se combinan y «Limpiar» vuelve al árbol completo', async () => {
    await setup();
    tree().onFilterChange({ class_code: '1', status: 'inactive', accepts_entries: 'yes' });
    await render();
    expect(text()).toContain('Cajas menores');
    expect(text()).not.toContain('Caja general');
    tree().clear();
    await render();
    expect(tree().active()).toBeFalse();
    expect(text()).toContain('Ingresos');
  });

  it('filtra por movimientos', async () => {
    await setup();
    tree().onFilterChange({ movements: 'with' });
    await render();
    expect(text()).toContain('Caja general');
    expect(text()).not.toContain('Cajas menores');
  });

  it('el grupo se limpia si no pertenece a la clase elegida', async () => {
    await setup();
    tree().onFilterChange({ class_code: '4', group_code: '11' });
    expect(tree().criteria().group_code).toBe('');
  });

  it('expandir y colapsar todo', async () => {
    await setup();
    tree().expandAll();
    await render();
    expect(text()).toContain('Caja general');
    tree().collapseAll();
    await render();
    expect(text()).not.toContain('Caja general');
  });

  it('sin coincidencias muestra el estado vacío con opción de limpiar', async () => {
    await setup();
    tree().setSearch('zzz');
    await render();
    expect(page()).toContain('Sin resultados');
  });

  it('los filtros se conservan al volver a la pantalla en la sesión', async () => {
    await setup();
    tree().onFilterChange({ nature: 'credit' });
    await render();
    fixture.destroy();
    TestBed.resetTestingModule();
    await setup();
    expect(tree().criteria().nature).toBe('credit');
    expect(text()).toContain('Ingresos');
    expect(text()).not.toContain('Activo');
  });

  it('editar entrega la cuenta al padre', async () => {
    await setup();
    const button = (fixture.nativeElement as HTMLElement).querySelector(
      'button[aria-label="Editar Activo"]',
    ) as HTMLButtonElement;
    button.click();
    expect(fixture.componentInstance.edited?.code).toBe('1');
  });
});
