import { provideZonelessChangeDetection } from '@angular/core';
import { DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { TableColumn, TableComponent } from './table.component';

describe('TableComponent · color de una etiqueta según su fila', () => {
  it('entrega la fila a colorFn y pinta todas las filas de una vez', async () => {
    const columns: TableColumn[] = [
      { key: 'name', label: 'Nombre' },
      {
        key: 'state',
        label: 'Estado',
        badge: true,
        // Como Pagos: sin la fila lanza un error y la tabla queda a medias.
        badgeConfig: { type: 'custom', colorFn: (_value, row) => row.color },
      },
    ];
    TestBed.configureTestingModule({
      imports: [TableComponent],
      providers: [provideZonelessChangeDetection()],
      deferBlockBehavior: DeferBlockBehavior.Manual,
    });
    const fixture = TestBed.createComponent(TableComponent);
    fixture.componentRef.setInput('columns', columns);
    fixture.componentRef.setInput('data', [
      { id: 1, name: 'Ana', state: 'ok', color: 'rgb(1, 2, 3)' },
      { id: 2, name: 'Luis', state: 'ok', color: 'rgb(4, 5, 6)' },
      { id: 3, name: 'Eva', state: 'ok', color: 'rgb(7, 8, 9)' },
    ]);

    fixture.detectChanges();
    // El cuerpo espera a entrar en pantalla (`@defer (on viewport)`).
    const [body] = await fixture.getDeferBlocks();
    await body.render(DeferBlockState.Complete);

    const host: HTMLElement = fixture.nativeElement;
    const badges = Array.from(host.querySelectorAll<HTMLElement>('tbody .status-badge'));
    expect(badges.map((badge) => badge.style.color)).toEqual(['rgb(1, 2, 3)', 'rgb(4, 5, 6)', 'rgb(7, 8, 9)']);
    expect(host.textContent).toContain('Eva');
  });
});
