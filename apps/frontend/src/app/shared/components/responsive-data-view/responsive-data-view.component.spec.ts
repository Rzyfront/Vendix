import { Component, provideZonelessChangeDetection } from '@angular/core';
import {
  ComponentFixture,
  DeferBlockBehavior,
  DeferBlockFixture,
  DeferBlockState,
  TestBed,
} from '@angular/core/testing';
import {
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  TableAction,
  TableColumn,
} from './responsive-data-view.component';

const COLUMNS: TableColumn[] = [{ key: 'name', label: 'Nombre' }];
const CARD: ItemListCardConfig = { titleKey: 'name' };
const ROWS = [
  { id: 1, name: 'Ana' },
  { id: 2, name: 'Luis', locked: true },
  { id: 3, name: 'Eva', hidden: true },
];

@Component({
  standalone: true,
  imports: [ResponsiveDataViewComponent],
  template: `
    <app-responsive-data-view
      [data]="rows"
      [columns]="columns"
      [cardConfig]="card"
      [actions]="actions"
      [selectable]="true"
    />
  `,
})
class DetailActionHostComponent {
  readonly rows = ROWS;
  readonly columns = COLUMNS;
  readonly card = CARD;
  readonly opened: number[] = [];
  readonly deleted: number[] = [];
  readonly actions: TableAction[] = [
    {
      label: 'Ver',
      opensDetail: true,
      show: (row) => !row.hidden,
      disabled: (row) => !!row.locked,
      action: (row) => this.opened.push(row.id),
    },
    { label: 'Eliminar', variant: 'danger', action: (row) => this.deleted.push(row.id) },
  ];
}

@Component({
  standalone: true,
  imports: [ResponsiveDataViewComponent],
  template: `
    <app-responsive-data-view
      [data]="rows"
      [columns]="columns"
      [cardConfig]="card"
      (rowClick)="opened.push($event.id)"
    />
  `,
})
class RowClickHostComponent {
  readonly rows = ROWS;
  readonly columns = COLUMNS;
  readonly card = CARD;
  readonly opened: number[] = [];
}

@Component({
  standalone: true,
  imports: [ResponsiveDataViewComponent],
  template: `
    <app-responsive-data-view [data]="rows" [columns]="columns" [cardConfig]="card" />
  `,
})
class PlainHostComponent {
  readonly rows = ROWS;
  readonly columns = COLUMNS;
  readonly card = CARD;
}

/** El cuerpo de la tabla espera a entrar en pantalla (`@defer`). */
async function renderDeferred(source: {
  getDeferBlocks(): Promise<DeferBlockFixture[]>;
}): Promise<void> {
  for (const block of await source.getDeferBlocks()) {
    await block.render(DeferBlockState.Complete);
    await renderDeferred(block);
  }
}

describe('ResponsiveDataViewComponent · abrir el detalle desde la fila (QUI-1556)', () => {
  async function setup<T>(host: new () => T): Promise<ComponentFixture<T>> {
    TestBed.configureTestingModule({
      imports: [host],
      providers: [provideZonelessChangeDetection()],
      deferBlockBehavior: DeferBlockBehavior.Manual,
    });
    const fixture = TestBed.createComponent(host);
    fixture.detectChanges();
    await renderDeferred(fixture);
    return fixture;
  }
  const all = (fixture: ComponentFixture<unknown>, selector: string) =>
    Array.from<HTMLElement>(fixture.nativeElement.querySelectorAll(selector));

  for (const [view, selector] of [
    ['tabla', 'tbody tr'],
    ['tarjetas', '.item-card'],
  ]) {
    it(`${view}: la fila hace lo mismo que la acción «opensDetail» y respeta show/disabled`, async () => {
      const fixture = await setup(DetailActionHostComponent);
      const rows = all(fixture, selector);
      expect(rows.length).toBe(3);
      rows.forEach((row) => row.click());

      expect(fixture.componentInstance.opened).toEqual([1]);
      expect(fixture.componentInstance.deleted).toEqual([]);
      expect(rows.map((row) => row.getAttribute('tabindex'))).toEqual(['0', null, null]);
    });

    it(`${view}: la casilla y el menú «⋯» no abren el detalle`, async () => {
      const fixture = await setup(DetailActionHostComponent);
      const [row] = all(fixture, selector);
      row.querySelector<HTMLElement>('input[type="checkbox"]')!.click();
      row.querySelector<HTMLElement>('.row-actions-trigger')!.click();
      expect(fixture.componentInstance.opened).toEqual([]);
    });

    it(`${view}: con (rowClick), cada fila abre una vez y se alcanza con el teclado`, async () => {
      const fixture = await setup(RowClickHostComponent);
      const [row] = all(fixture, selector);
      row.click();
      expect(fixture.componentInstance.opened).toEqual([1]);
      expect(row.getAttribute('tabindex')).toBe('0');
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(fixture.componentInstance.opened).toEqual([1, 1]);
    });

    it(`${view}: sin detalle, la fila no parece un enlace`, async () => {
      const fixture = await setup(PlainHostComponent);
      const [row] = all(fixture, selector);
      expect(row.getAttribute('tabindex')).toBeNull();
      expect(row.classList).not.toContain('cursor-pointer');
    });
  }
});
