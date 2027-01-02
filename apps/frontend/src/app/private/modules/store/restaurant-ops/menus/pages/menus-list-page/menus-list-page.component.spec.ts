import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';

import {
  DialogService,
  ItemListComponent,
  TableComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { ListUrlStateService } from '../../../../../../../shared/services/list-url-state.service';
import type { Menu } from '../../interfaces';
import { MenusService } from '../../services';
import { MenusListPageComponent } from './menus-list-page.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';

describe('MenusListPageComponent · secciones y horarios de cada carta', () => {
  const menu = (id: number, _count?: Menu['_count']): Menu => ({
    id,
    store_id: 1,
    name: `Carta ${id}`,
    is_active: true,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...(_count ? { _count } : {}),
  });
  const MENUS = [
    menu(1, { sections: 1, availability_windows: 2 }),
    menu(2, { sections: 0, availability_windows: 0 }),
    menu(3),
  ];

  let page: MenusListPageComponent;
  const text = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

  beforeEach(() => {
    TestBed.configureTestingModule({
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { userPermissions: () => [] } },
        { provide: MenusService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: ListUrlStateService, useValue: {} },
      ],
    });
    // Solo interesan sus columnas y su tarjeta: se pintan con la tabla y la lista reales.
    page = TestBed.runInInjectionContext(() => new MenusListPageComponent());
  });

  it('en computador la tabla dice las cantidades, y 0 cuando no tiene', async () => {
    const fixture: ComponentFixture<TableComponent> = TestBed.createComponent(TableComponent);
    fixture.componentRef.setInput('columns', page.tableColumns);
    fixture.componentRef.setInput('data', MENUS);
    fixture.detectChanges();
    // La tabla pinta sus filas en un `@defer`.
    const [rowsBlock] = await fixture.getDeferBlocks();
    await rowsBlock.render(DeferBlockState.Complete);
    const rows = Array.from(fixture.nativeElement.querySelectorAll('tbody tr') as NodeListOf<HTMLElement>);
    expect(rows.map((row) => Array.from(row.querySelectorAll('td')).slice(1, 3).map(text))).toEqual([
      ['1', '2'],
      ['0', '0'],
      ['0', '0'],
    ]);
    fixture.destroy();
  });

  it('en celular la tarjeta dice los horarios, y 0 cuando no tiene', () => {
    const fixture: ComponentFixture<ItemListComponent> = TestBed.createComponent(ItemListComponent);
    fixture.componentRef.setInput('cardConfig', page.cardConfig);
    fixture.componentRef.setInput('data', MENUS);
    fixture.detectChanges();
    const field = page.cardConfig.detailKeys![0];
    expect(MENUS.map((row) => fixture.componentInstance.getDetailValue(row, field))).toEqual(['2', '0', '0']);
    expect(text(fixture.nativeElement)).toContain('1 secciones');
    fixture.destroy();
  });
});
