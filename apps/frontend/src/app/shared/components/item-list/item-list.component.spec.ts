import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { By } from '@angular/platform-browser';
import { ItemListComponent } from './item-list.component';
import { TableAction } from './item-list.interfaces';

describe('ItemListComponent mobile action partition', () => {
  let fixture: ComponentFixture<ItemListComponent>;
  let component: ItemListComponent;
  const row = { id: 12, order_number: 'ORD-12', total: '$ 123.456' };
  let actions: TableAction[];

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ItemListComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(ItemListComponent);
    component = fixture.componentInstance;
    actions = Array.from({ length: 6 }, (_, i) => ({
      label: `Acción ${i + 1}`, icon: 'eye', action: jasmine.createSpy(`action${i}`),
    }));
    fixture.componentRef.setInput('data', [row]);
    fixture.componentRef.setInput('cardConfig', { titleKey: 'order_number', footerKey: 'total' });
    fixture.componentRef.setInput('actions', actions);
    fixture.componentRef.setInput('rowLabelKey', 'order_number');
    fixture.componentRef.setInput('actionsDisplay', 'buttons');
  });
  afterEach(() => TestBed.resetTestingModule());

  async function render(): Promise<void> { await fixture.whenStable(); }
  function directButtons() {
    return fixture.debugElement.queryAll(By.css('.footer-action-btn'));
  }
  function click(selector: string, index = 0): void {
    fixture.debugElement.queryAll(By.css(selector))[index]
      .triggerEventHandler('click', new MouseEvent('click'));
  }

  for (const count of [2, 3, 4]) {
    it(`renders ${count} configured direct actions and the same overflow boundary`, async () => {
      if (count !== 2) fixture.componentRef.setInput('directActionsCount', count);
      await render();
      expect(component.directActionsCount()).toBe(count);
      expect(component.getDirectActions(row)).toEqual(actions.slice(0, count));
      expect(component.getMenuActions(row)).toEqual(actions.slice(count));
      expect(directButtons().length).toBe(count);
      click('.row-actions-trigger'); await render();
      expect(fixture.debugElement.queryAll(By.css('.row-actions-item')).length).toBe(6 - count);
    });
    it(`filters hidden actions before the ${count} direct/overflow split`, async () => {
      fixture.componentRef.setInput('directActionsCount', count);
      actions[0].show = () => false;
      await render();
      const visible = actions.slice(1);
      expect(component.getVisibleActions(row)).toEqual(visible);
      expect(component.getDirectActions(row)).toEqual(visible.slice(0, count));
      expect(component.getMenuActions(row)).toEqual(visible.slice(count));
      expect(directButtons().length).toBe(count);
    });
  }

  it('renders all actions in dropdown mode regardless of direct count', async () => {
    fixture.componentRef.setInput('actionsDisplay', 'dropdown');
    fixture.componentRef.setInput('directActionsCount', 4);
    await render();
    expect(component.getDirectActions(row)).toEqual([]);
    expect(component.getMenuActions(row)).toEqual(actions);
    expect(directButtons().length).toBe(0);
    click('.row-actions-trigger'); await render();
    expect(fixture.debugElement.queryAll(By.css('.row-actions-item')).length).toBe(6);
  });
  it('by default several actions share one «⋯» and nothing else', async () => {
    fixture.componentRef.setInput('actionsDisplay', 'dropdown');
    await render();
    expect(directButtons().length).toBe(0);
    expect(fixture.debugElement.queryAll(By.css('.row-actions-trigger')).length).toBe(1);
  });
  it('a single visible action stays as a direct button, without menu', async () => {
    fixture.componentRef.setInput('actionsDisplay', 'dropdown');
    actions.slice(1).forEach((action) => action.show = () => false);
    await render();
    expect(directButtons().length).toBe(1);
    expect(fixture.debugElement.query(By.css('.row-actions-trigger'))).toBeNull();
  });
  it('does not render an overflow trigger when every action fits', async () => {
    fixture.componentRef.setInput('actions', actions.slice(0, 3));
    fixture.componentRef.setInput('directActionsCount', 3);
    await render();
    expect(fixture.debugElement.query(By.css('.row-actions-trigger'))).toBeNull();
  });
  it('handles missing actions without buttons or menus', async () => {
    fixture.componentRef.setInput('actions', undefined); await render();
    expect(component.getDirectActions(row)).toEqual([]);
    expect(component.getMenuActions(row)).toEqual([]);
    expect(directButtons().length).toBe(0);
  });
  it('hides every action denied by show', async () => {
    actions.forEach((action) => action.show = () => false); await render();
    expect(directButtons().length).toBe(0);
    expect(component.getMenuActions(row)).toEqual([]);
    expect(fixture.debugElement.query(By.css('.row-actions-trigger'))).toBeNull();
  });
  it('reacts to public direct-count input changes without manual detection', async () => {
    await render(); expect(directButtons().length).toBe(2);
    fixture.componentRef.setInput('directActionsCount', 4); await render();
    expect(directButtons().length).toBe(4);
    expect(component.getMenuActions(row)).toEqual(actions.slice(4));
  });
  it('reacts to new action input and updated show policy', async () => {
    await render();
    fixture.componentRef.setInput('actions', [{ ...actions[0], show: () => false }, actions[5]]);
    await render();
    expect(directButtons().length).toBe(1);
    expect(component.getDirectActions(row)[0]).toBe(actions[5]);
  });
  it('executes a direct action exactly once with its original object and row', async () => {
    const emitted = jasmine.createSpy('actionClick'); component.actionClick.subscribe(emitted);
    const selected = jasmine.createSpy('itemClick'); component.itemClick.subscribe(selected);
    await render(); click('.footer-action-btn'); await render();
    expect(actions[0].action).toHaveBeenCalledOnceWith(row);
    expect(emitted).toHaveBeenCalledOnceWith({ action: actions[0], item: row });
    expect(selected).not.toHaveBeenCalled();
  });
  it('executes overflow once and closes the menu', async () => {
    await render(); click('.row-actions-trigger'); await render();
    click('.row-actions-item'); await render();
    expect(actions[2].action).toHaveBeenCalledOnceWith(row);
    expect(fixture.debugElement.queryAll(By.css('.row-actions-item')).length).toBe(0);
  });
  it('disabled direct action stays disabled and cannot emit or execute', async () => {
    actions[0].disabled = () => true;
    const emitted = jasmine.createSpy('emitted'); component.actionClick.subscribe(emitted);
    await render();
    expect(directButtons()[0].nativeElement.disabled).toBeTrue();
    click('.footer-action-btn');
    expect(actions[0].action).not.toHaveBeenCalled(); expect(emitted).not.toHaveBeenCalled();
  });
  it('disabled overflow action cannot execute and tells why', async () => {
    actions[2].disabled = () => true;
    await render(); click('.row-actions-trigger'); await render();
    expect(fixture.debugElement.query(By.css('.row-actions-item')).nativeElement.getAttribute('aria-disabled')).toBe('true');
    click('.row-actions-item'); await render();
    expect(actions[2].action).not.toHaveBeenCalled();
    expect(fixture.debugElement.query(By.css('[data-testid=row-actions-reason]')).nativeElement.textContent.trim())
      .toBe('No disponible en este momento');
  });
  it('direct buttons expose dynamic label, tooltip, icon and variant without identity changes', async () => {
    actions[0].label = (item) => `Ver ${item.id}`;
    actions[0].tooltip = (item) => `Detalle ${item.order_number}`;
    actions[0].icon = () => 'printer'; actions[0].variant = () => 'danger';
    await render(); const button = directButtons()[0].nativeElement;
    expect(button.getAttribute('aria-label')).toBe('Ver 12: ORD-12');
    expect(button.title).toBe('Detalle ORD-12');
    expect(button.classList.contains('action-danger')).toBeTrue();
    expect(component.getDirectActions(row)[0]).toBe(actions[0]);
  });
  it('names the menu trigger with the row identifier', async () => {
    await render();
    expect(fixture.debugElement.query(By.css('.row-actions-trigger')).nativeElement.getAttribute('aria-label'))
      .toBe('Acciones de ORD-12');
  });
  it('menu actions retain accessible row names and tooltip fallback', async () => {
    await render(); click('.row-actions-trigger'); await render();
    const button = fixture.debugElement.query(By.css('.row-actions-item')).nativeElement;
    expect(button.getAttribute('aria-label')).toBe('Acción 3: ORD-12');
    expect(component.getActionTooltip(actions[2], row)).toBe('Acción 3');
  });
  it('keeps direct and overflow disjoint under reordered translated labels', async () => {
    actions.reverse(); actions.forEach((action) => action.label = () => 'Mismo texto');
    fixture.componentRef.setInput('directActionsCount', 4); await render();
    const direct = component.getDirectActions(row), menu = component.getMenuActions(row);
    expect([...direct, ...menu]).toEqual(actions);
    expect(menu.some((action) => direct.includes(action))).toBeFalse();
  });

  it('uses opt-in defaults for null, undefined, and empty values without changing legacy fallbacks', async () => {
    fixture.componentRef.setInput('data', [{ id: 1, order_number: 'ORD-1', missing: undefined, nullable: null, empty: '', zero: 0, total: null }]);
    fixture.componentRef.setInput('cardConfig', {
      titleKey: 'order_number',
      detailKeys: [
        { key: 'missing', label: 'Missing', defaultValue: 'No configurado' },
        { key: 'nullable', label: 'Nullable', defaultValue: 'No configurado' },
        { key: 'empty', label: 'Empty', defaultValue: 'No configurado' },
        { key: 'zero', label: 'Zero', defaultValue: 'No configurado', transform: (value: number) => `#${value}` },
        { key: 'missing', label: 'Legacy missing' },
        { key: 'empty', label: 'Legacy empty' },
      ],
      footerKey: 'total', footerDefaultValue: 'No configurado',
    });
    await render();
    const item = component.data()[0];
    const fields = component.cardConfig().detailKeys!;
    expect(fields.slice(0, 3).map((field) => component.getDetailValue(item, field))).toEqual([
      'No configurado', 'No configurado', 'No configurado',
    ]);
    expect(component.getDetailValue(item, fields[3])).toBe('#0');
    expect(component.getDetailValue(item, fields[4])).toBe('-');
    expect(component.getDetailValue(item, fields[5])).toBe('');
    expect(component.getFooterValue(item)).toBe('No configurado');
    expect(item).toEqual({ id: 1, order_number: 'ORD-1', missing: undefined, nullable: null, empty: '', zero: 0, total: null });
  });

  it('preserves legacy footer behavior and explicit zero through its transform', () => {
    const item = { total: null, zero: 0, empty: '' };
    fixture.componentRef.setInput('cardConfig', { titleKey: 'order_number', footerKey: 'total' });
    expect(component.getFooterValue(item)).toBe('-');
    fixture.componentRef.setInput('cardConfig', {
      titleKey: 'order_number', footerKey: 'zero', footerTransform: (value: number) => `$${value}`,
    });
    expect(component.getFooterValue(item)).toBe('$0');
    fixture.componentRef.setInput('cardConfig', { titleKey: 'order_number', footerKey: 'empty' });
    expect(component.getFooterValue(item)).toBe('');
  });

  it('retains a card node across immutable row refreshes and uses the new row for rendering and callbacks', async () => {
    const warn = spyOn(console, 'warn').and.callThrough();
    const first = { id: 12, order_number: 'ORD-12', total: '$ 123.456' };
    fixture.componentRef.setInput('data', [first]);
    await render();
    const card = fixture.debugElement.query(By.css('.item-card')).nativeElement;
    const refreshed = { ...first, order_number: 'ORD-12 updated' };
    fixture.componentRef.setInput('data', [refreshed]);
    await render();

    expect(fixture.debugElement.query(By.css('.item-card')).nativeElement).toBe(card);
    expect(card.querySelector('.card-title').textContent.trim()).toBe('ORD-12 updated');
    expect(warn.calls.allArgs().flat().join(' ')).not.toContain('NG0956');

    const clicked = jasmine.createSpy('clicked');
    component.itemClick.subscribe(clicked);
    card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(clicked).toHaveBeenCalledOnceWith(refreshed);
  });

  it('creates namespaced stable track keys for nested/custom, numeric/string, and missing ids', () => {
    fixture.componentRef.setInput('rowIdKey', 'meta.record.id');
    expect(component.getRowTrackKey({ meta: { record: { id: 0 } } }, 0)).toBe('id:number:0');
    expect(component.getRowTrackKey({ meta: { record: { id: '0' } } }, 0)).toBe('id:string:0');
    expect(component.getRowTrackKey({ meta: { record: { id: '' } } }, 0)).toBe('index:0');
    expect(component.getRowTrackKey({ meta: { record: {} } }, 1)).toBe('index:1');
    expect(new Set([
      component.getRowTrackKey({ meta: { record: { id: 0 } } }, 0),
      component.getRowTrackKey({ meta: { record: { id: '0' } } }, 0),
      component.getRowTrackKey({ meta: { record: { id: '' } } }, 0),
    ]).size).toBe(3);
  });

  it('oculta el dato cuyo `show` rechaza el elemento; sin `show` siempre sale', async () => {
    fixture.componentRef.setInput('data', [{ ...row, mesa: 'Mesa 5' }, { ...row, id: 13, mesa: null }]);
    fixture.componentRef.setInput('cardConfig', {
      titleKey: 'order_number',
      detailKeys: [
        { key: 'total', label: 'Total' },
        { key: 'mesa', label: 'Mesa', show: (item: any) => !!item.mesa },
      ],
    });
    await render();
    const labels = fixture.debugElement
      .queryAll(By.css('.card-details-grid'))
      .map((grid) => grid.queryAll(By.css('.detail-item')).map((d) => d.nativeElement.textContent.replace(/\s+/g, ' ').trim()));
    expect(labels.map((card) => card.length)).toEqual([2, 1]);
    expect(labels[0][1]).toContain('Mesa 5');
  });
});
