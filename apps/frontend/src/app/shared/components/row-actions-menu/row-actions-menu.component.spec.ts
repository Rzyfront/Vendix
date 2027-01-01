import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { TableAction, TableComponent } from '../table/table.component';
import { RowActionsMenuComponent } from './row-actions-menu.component';

interface Row {
  id: number;
  name: string;
  locked?: boolean;
}

@Component({
  imports: [RowActionsMenuComponent],
  template: `
    <div (click)="rowClicks.set(rowClicks() + 1)">
      <app-row-actions-menu [actions]="actions()" [item]="row()" [label]="row().name" [busy]="busy()" />
    </div>
  `,
})
class HostComponent {
  readonly actions = signal<TableAction[]>([]);
  readonly row = signal<Row>({ id: 1, name: 'Camiseta' });
  readonly busy = signal(false);
  readonly rowClicks = signal(0);
}

/**
 * QUI-1552 — como dueño de la tienda en el computador, quiero las acciones de
 * cada fila en un solo «⋯» con menú, para ver la tabla limpia.
 */
describe('RowActionsMenuComponent', () => {
  let fixture: ComponentFixture<HostComponent>;
  let edit: jasmine.Spy;
  let remove: jasmine.Spy;
  let archive: jasmine.Spy;

  const trigger = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('[data-testid="row-actions-trigger"]');
  const menu = () => document.querySelector<HTMLElement>('[data-testid="row-actions-menu"]');
  const items = () => Array.from(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  const label = (el: Element) => el.querySelector('.row-actions-label')?.textContent?.trim();
  const press = (key: string) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  /** El foco entra al menú en la vuelta siguiente. */
  async function settle(): Promise<void> {
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
  }
  async function open(): Promise<void> {
    trigger()!.click();
    await settle();
  }

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    });
    edit = jasmine.createSpy('edit');
    remove = jasmine.createSpy('remove');
    archive = jasmine.createSpy('archive');
    fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.actions.set([
      { label: 'Eliminar', icon: 'trash-2', variant: 'danger', action: remove },
      { label: 'Editar', icon: 'pencil', tooltip: 'Cambia los datos', action: edit },
      {
        label: 'Archivar',
        icon: 'archive',
        action: archive,
        disabled: (row: Row) => !!row.locked,
        disabledReason: 'Tiene ventas de hoy',
      },
      { label: 'Oculta', action: () => undefined, show: () => false },
    ]);
    document.body.appendChild(fixture.nativeElement);
    await settle();
  });

  afterEach(() => fixture.nativeElement.remove());

  it('un solo botón por fila; el menú trae las opciones visibles con las destructivas al final y separadas', async () => {
    expect(fixture.nativeElement.querySelectorAll('button').length).toBe(1);
    expect(trigger()!.getAttribute('aria-label')).toBe('Acciones de Camiseta');
    await open();

    expect(trigger()!.getAttribute('aria-expanded')).toBe('true');
    expect(items().map(label)).toEqual(['Editar', 'Archivar', 'Eliminar']);
    expect(items()[2].classList).toContain('row-actions-item--danger');
    expect(items()[2].previousElementSibling?.getAttribute('role')).toBe('separator');
    expect(menu()!.querySelectorAll('[role="separator"]').length).toBe(1);
    expect(items()[2].getAttribute('aria-label')).toBe('Eliminar: Camiseta');
  });

  it('abrir no abre la fila; elegir cierra, devuelve el foco y ejecuta una vez con su fila', async () => {
    await open();
    expect(fixture.componentInstance.rowClicks()).toBe(0);
    items()[0].click();
    await settle();
    expect(edit).toHaveBeenCalledOnceWith({ id: 1, name: 'Camiseta' });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(fixture.componentInstance.rowClicks()).toBe(0);
  });

  it('muestra la descripción, y el motivo cuando está deshabilitada, que no se ejecuta', async () => {
    fixture.componentInstance.row.set({ id: 1, name: 'Camiseta', locked: true });
    await settle();
    await open();
    expect(items()[0].querySelector('.row-actions-detail')?.textContent).toContain('Cambia los datos');
    const blocked = items()[1];
    expect(blocked.getAttribute('aria-disabled')).toBe('true');
    const reason = blocked.querySelector('[data-testid="row-actions-reason"]')!;
    expect(reason.textContent).toContain('Tiene ventas de hoy');
    expect(blocked.getAttribute('aria-describedby')).toBe(reason.id);
    blocked.click();
    await settle();
    expect(archive).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it('teclado: entra a la primera opción, recorre con flechas, Inicio y Fin, y Escape vuelve a «⋯»', async () => {
    const outside = jasmine.createSpy('escape de la ventana');
    document.addEventListener('keydown', outside);
    await open();
    expect(document.activeElement).toBe(items()[0]);
    press('ArrowUp');
    expect(document.activeElement).toBe(items()[2]);
    press('ArrowDown');
    expect(document.activeElement).toBe(items()[0]);
    press('End');
    expect(document.activeElement).toBe(items()[2]);
    press('Home');
    expect(document.activeElement).toBe(items()[0]);

    outside.calls.reset();
    press('Escape');
    await settle();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    // La ventana que contenga la tabla no se cierra con ese mismo Escape.
    expect(outside).not.toHaveBeenCalled();
    document.removeEventListener('keydown', outside);
  });

  it('queda por encima de las ventanas mientras está abierto y se restaura al cerrar', async () => {
    await open();
    const container = document.querySelector<HTMLElement>('.cdk-overlay-container')!;
    expect(container.style.zIndex).toContain('--z-modal-overlay');
    document.querySelector<HTMLElement>('.cdk-overlay-backdrop')!.click();
    await settle();
    expect(menu()).toBeNull();
    expect(container.style.zIndex).toBe('');
  });

  it('sin acciones visibles no pinta botón', async () => {
    fixture.componentInstance.actions.set([{ label: 'Editar', action: edit, show: () => false }]);
    await settle();
    expect(trigger()).toBeNull();
  });

  it('con una acción en curso el botón espera y no abre', async () => {
    fixture.componentInstance.busy.set(true);
    await settle();
    await open();
    expect(menu()).toBeNull();
  });

  it('si los datos se refrescan: la misma fila conserva el menú; otra fila en su lugar lo cierra', async () => {
    await open();
    fixture.componentInstance.row.set({ id: 1, name: 'Camiseta azul' });
    await settle();
    expect(menu()).not.toBeNull();
    fixture.componentInstance.row.set({ id: 2, name: 'Pantalón' });
    await settle();
    expect(menu()).toBeNull();
  });

  it('la tabla compartida lo usa por defecto: un «⋯» por fila con acciones y nada en las demás', async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [TableComponent],
      providers: [provideZonelessChangeDetection()],
      deferBlockBehavior: DeferBlockBehavior.Manual,
    });
    const table = TestBed.createComponent(TableComponent);
    table.componentRef.setInput('columns', [{ key: 'name', label: 'Nombre' }]);
    table.componentRef.setInput('data', [{ id: 1, name: 'Ana' }, { id: 2, name: 'Luis', locked: true }]);
    table.componentRef.setInput('rowLabelKey', 'name');
    table.componentRef.setInput('actions', [
      { label: 'Ver', icon: 'eye', action: edit, show: (row: Row) => !row.locked },
      { label: 'Editar', icon: 'pencil', action: edit, show: (row: Row) => !row.locked },
    ]);
    table.detectChanges();
    const [body] = await table.getDeferBlocks();
    await body.render(DeferBlockState.Complete);
    const cells = Array.from((table.nativeElement as HTMLElement).querySelectorAll('.actions-cell'));
    expect(cells.map((cell) => cell.querySelectorAll('button').length)).toEqual([1, 0]);
    expect(cells[0].querySelector('button')!.getAttribute('aria-label')).toBe('Acciones de Ana');
  });
});
