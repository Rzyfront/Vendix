import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import type { LineServicePhase } from '../../../kds/utils/order-item-service-state.util';
import { TableItemLineComponent, TableItemLineView } from '../table-item-line/table-item-line.component';
import { GroupedTableItem, REGROUP_DELAY_MS, TableItemGroupsComponent } from './table-item-groups.component';

@Component({
  standalone: true,
  imports: [TableItemGroupsComponent],
  template: `
    <div class="scroller" style="height: 200px; overflow-y: auto">
      <app-table-item-groups [items]="items()" [showActions]="showActions()">
        <ng-template #line let-name><div style="height: 80px"><button>{{ name }}</button></div></ng-template>
      </app-table-item-groups>
    </div>`,
})
class HostComponent {
  readonly items = signal<GroupedTableItem<string>[]>([]);
  readonly showActions = signal(true);
}

@Component({
  standalone: true,
  imports: [TableItemGroupsComponent, TableItemLineComponent],
  template: `
    <app-table-item-groups [items]="items">
      <ng-template #line let-view>
        <app-table-item-line [line]="view" [noteEditable]="true" [action]="{ label: 'Entregar', icon: 'check', tone: 'strong' }" [remove]="{ ariaLabel: 'Eliminar' }" />
      </ng-template>
    </app-table-item-groups>`,
})
class ColumnsHostComponent {
  readonly items: GroupedTableItem<TableItemLineView>[] = [{
    id: 1, phase: 'to_deliver',
    item: { lead: '2×', name: 'Sopa', image: null, total: 24000, status: { label: 'Listo', variant: 'success', icon: 'check' } },
  }];
}

it('TableItemGroupsComponent (QUI-1356): el encabezado sigue las columnas de las líneas en cada corte', () => {
  TestBed.configureTestingModule({
    imports: [ColumnsHostComponent],
    providers: [
      provideZonelessChangeDetection(),
      { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` } },
    ],
  });
  const fixture = TestBed.createComponent(ColumnsHostComponent);
  fixture.detectChanges();
  const host = fixture.nativeElement as HTMLElement;
  const box = (selector: string) => host.querySelector(selector)!.getBoundingClientRect();
  host.style.display = 'block';
  host.style.maxWidth = 'none';
  for (const rem of [40, 49.9, 50, 59.9, 60, 70]) {
    host.style.width = `${rem}rem`;
    const at = `${rem}rem`;
    expect(box('.head span:nth-child(3)').right).withContext(at).toBeCloseTo(box('.line__money').right, 0);
    expect(box('.head span:nth-child(4)').right).withContext(at).toBeCloseTo(box('.line__actions').right, 0);
    const [head, status, name] = [box('.head__center'), box('.line__status'), box('.line__main')];
    if (rem < 50) {
      expect(head.width).withContext(at).toBe(0);
      expect(status.top).withContext(at).toBeGreaterThanOrEqual(name.bottom);
    } else {
      expect(head.left).withContext(at).toBeCloseTo(status.left, 0);
      expect(head.right).withContext(at).toBeCloseTo(status.right, 0);
    }
  }
});

describe('TableItemGroupsComponent (QUI-1346)', () => {
  let fixture: ComponentFixture<HostComponent>;
  const host = () => fixture.nativeElement as HTMLElement;
  const of = (...phases: LineServicePhase[]) => phases.map((phase, i) => ({ id: i + 1, phase, item: `Plato ${i + 1}` }));
  const groupOf = (id: number) => host().querySelector(`[data-line-id="${id}"]`)?.closest('[data-group]')?.getAttribute('data-group');
  const show = (items: GroupedTableItem<string>[]) => {
    fixture.componentInstance.items.set(items);
    fixture.detectChanges();
  };

  beforeEach(() => {
    jasmine.clock().install();
    TestBed.configureTestingModule({ imports: [HostComponent], providers: [provideZonelessChangeDetection()] });
    fixture = TestBed.createComponent(HostComponent);
    document.body.appendChild(fixture.nativeElement);
  });
  afterEach(() => {
    jasmine.clock().uninstall();
    fixture.nativeElement.remove();
  });

  it('ordena los grupos por lo que falta hacer, con cantidad, sin vacíos y los dos últimos plegados', () => {
    show(of('cancelled', 'delivered', 'in_kitchen', 'to_deliver', 'to_deliver'));
    const headers = Array.from(host().querySelectorAll('.group__toggle'));
    expect(headers.map((h) => ['.group__title', '.group__count'].map((part) => h.querySelector(part)?.textContent).join(' '))).toEqual([
      'Listos para entregar 2', 'En cocina 1', 'Entregados 1', 'Cancelados 1',
    ]);
    expect(headers.map((h) => h.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'false', 'false']);

    (headers[2] as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(groupOf(2)).toBe('delivered');
  });

  it('en una cuenta cerrada los entregados se ven de una vez, y se pueden plegar', () => {
    fixture.componentInstance.showActions.set(false);
    show(of('delivered', 'cancelled'));
    expect(groupOf(1)).toBe('delivered');
    expect(groupOf(2)).toBeUndefined();

    host().querySelector<HTMLButtonElement>('[data-group="delivered"] .group__toggle')!.click();
    fixture.detectChanges();
    expect(groupOf(1)).toBeUndefined();
  });

  it('un plato listo cambia de grupo solo; con el dedo en la lista espera a que se suelte', () => {
    show(of('in_kitchen', 'in_kitchen'));
    show(of('to_deliver', 'in_kitchen'));
    expect(groupOf(1)).toBe('to_deliver');

    const groups = host().querySelector('app-table-item-groups')!;
    groups.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    show(of('to_deliver', 'to_deliver'));
    expect(groupOf(2)).toBe('in_kitchen');

    document.dispatchEvent(new PointerEvent('pointerup'));
    jasmine.clock().tick(REGROUP_DELAY_MS - 1);
    fixture.detectChanges();
    expect(groupOf(2)).toBe('in_kitchen');
    jasmine.clock().tick(1);
    fixture.detectChanges();
    expect(groupOf(2)).toBe('to_deliver');
  });

  it('con la lista bajada, la fila a la vista conserva su lugar cuando entra un plato arriba', () => {
    const phases = Array<LineServicePhase>(8).fill('in_kitchen');
    show(of(...phases));
    host().querySelector('.scroller')!.scrollTop = 250;
    const top = () => host().querySelector('[data-line-id="5"]')!.getBoundingClientRect().top;
    const before = top();
    show(of(...phases.map((phase, i) => (i === 7 ? 'to_deliver' : phase))));
    expect(groupOf(8)).toBe('to_deliver');
    expect(Math.abs(top() - before)).toBeLessThan(1.5);
  });

  it('si la línea con el foco cambia de grupo, el foco va al encabezado de su grupo nuevo', () => {
    show(of('to_deliver', 'in_kitchen'));
    host().querySelector<HTMLElement>('[data-line-id="1"] button')!.focus();
    show(of('delivered', 'in_kitchen'));
    expect(document.activeElement).toBe(host().querySelector('[data-group="delivered"] .group__toggle'));
  });
});
