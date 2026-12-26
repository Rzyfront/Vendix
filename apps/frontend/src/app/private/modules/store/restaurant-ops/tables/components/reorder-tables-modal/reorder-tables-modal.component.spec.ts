import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';

import { ReorderTablesModalComponent } from './reorder-tables-modal.component';
import { TablesService } from '../../services/tables.service';
import { TableZoneOrder } from '../../interfaces';
import { ToastService } from '../../../../../../../shared/components/index';

/**
 * QUI-1386 — como administrador de un restaurante, quiero poner las mesas en
 * mi orden, por zona, y guardarlo para todo el equipo.
 */
describe('ReorderTablesModalComponent (QUI-1386)', () => {
  const zones = (): TableZoneOrder[] => [
    {
      zone: 'Salón',
      tables: [{ id: 3, name: 'Mesa 3' }, { id: 1, name: 'Mesa 1' }, { id: 2, name: 'Mesa 2' }],
      by_number: [1, 2, 3],
    },
    {
      zone: null,
      tables: [{ id: 8, name: 'Barra 1' }, { id: 9, name: 'Barra 2' }],
      by_number: [8, 9],
    },
  ];

  let fixture: ComponentFixture<ReorderTablesModalComponent>;
  let component: ReorderTablesModalComponent;
  let service: jasmine.SpyObj<TablesService>;
  let toast: jasmine.SpyObj<ToastService>;
  let openChanges: boolean[];
  let savedCount: number;

  beforeEach(async () => {
    service = jasmine.createSpyObj<TablesService>('TablesService', ['getOrder', 'saveOrder']);
    service.getOrder.and.callFake(() => of(zones()));
    service.saveOrder.and.returnValue(of([]));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    await TestBed.configureTestingModule({
      imports: [ReorderTablesModalComponent],
      providers: [
        { provide: TablesService, useValue: service },
        { provide: ToastService, useValue: toast },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(ReorderTablesModalComponent);
    component = fixture.componentInstance;
    openChanges = [];
    savedCount = 0;
    component.isOpenChange.subscribe((open) => openChanges.push(open));
    component.saved.subscribe(() => savedCount++);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  const shown = (): string[] =>
    Array.from(
      fixture.nativeElement.querySelectorAll('[data-testid="reorder-row"]') as NodeListOf<HTMLElement>,
    ).map((row) => row.textContent!.trim());
  const press = (label: string): void => {
    (fixture.nativeElement.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement).click();
    fixture.detectChanges();
  };

  it('muestra el orden guardado y no deja guardar sin cambios', () => {
    expect(shown()).toEqual(['Mesa 3', 'Mesa 1', 'Mesa 2', 'Barra 1', 'Barra 2']);
    expect(component.hasChanges()).toBeFalse();
    component.save();
    expect(service.saveOrder).not.toHaveBeenCalled();
  });

  it('arrastrar o usar las flechas cambia el lugar y guarda la zona', () => {
    component.selectZone(0);
    component.drop('Salón', { previousIndex: 0, currentIndex: 2 } as never);
    fixture.detectChanges();
    expect(shown()).toEqual(['Mesa 1', 'Mesa 2', 'Mesa 3']);
    press('Subir Mesa 2');
    expect(shown()).toEqual(['Mesa 2', 'Mesa 1', 'Mesa 3']);

    component.save();
    expect(service.saveOrder.calls.allArgs()).toEqual([['Salón', [2, 1, 3]]]);
    expect(savedCount).toBe(1);
    expect(openChanges).toEqual([false]);
  });

  it('«Ordenar por número» usa el orden del servidor', () => {
    component.selectZone(0);
    expect(component.isByNumber()).toBeFalse();
    component.sortByNumber();
    fixture.detectChanges();
    expect(shown()).toEqual(['Mesa 1', 'Mesa 2', 'Mesa 3']);
    expect(component.isByNumber()).toBeTrue();
  });

  it('conserva los cambios al pasar de zona y guarda solo las que cambiaron', () => {
    component.selectZone(1);
    fixture.detectChanges();
    press('Bajar Barra 1');
    component.selectZone(0);
    component.save();
    expect(service.saveOrder.calls.allArgs()).toEqual([[null, [9, 8]]]);
  });

  it('un doble clic en «Guardar» envía una sola vez', () => {
    const pending = new Subject<TableZoneOrder[]>();
    service.saveOrder.and.returnValue(pending);
    component.sortByNumber();
    component.save();
    component.save();
    expect(service.saveOrder).toHaveBeenCalledTimes(1);
  });

  it('si se sale de la página mientras guarda, no dice que quedó guardado', () => {
    service.saveOrder.and.returnValue(new Subject<TableZoneOrder[]>());
    component.sortByNumber();
    component.save();
    fixture.destroy();
    expect(toast.success).not.toHaveBeenCalled();
    expect(savedCount).toBe(0);
  });

  it('si falla, avisa y conserva lo que la persona ordenó', () => {
    service.saveOrder.and.returnValue(throwError(() => 'Sin conexión'));
    component.selectZone(0);
    component.sortByNumber();
    component.save();
    fixture.detectChanges();
    expect(toast.error).toHaveBeenCalledWith('Sin conexión');
    expect(shown()).toEqual(['Mesa 1', 'Mesa 2', 'Mesa 3']);
    expect(openChanges).toEqual([]);
    expect(savedCount).toBe(0);
  });

  it('si una zona se guarda y otra falla, lo dice, avisa a la página y reintenta solo la que falta', () => {
    service.saveOrder.and.callFake((zone) =>
      zone === null ? throwError(() => 'Sin conexión') : of([]),
    );
    component.sortByNumber();
    component.selectZone(1);
    component.move(null, 0, 1);
    component.save();
    expect(toast.error).toHaveBeenCalledOnceWith('Sin conexión. Sí se guardó: Salón.');
    expect(savedCount).toBe(1);
    expect(openChanges).toEqual([]);
    expect(component.hasChanges()).toBeTrue();

    service.saveOrder.calls.reset();
    service.saveOrder.and.returnValue(of([]));
    component.save();
    expect(service.saveOrder.calls.allArgs()).toEqual([[null, [9, 8]]]);
    expect(savedCount).toBe(2);
    expect(openChanges).toEqual([false]);
  });

  /** T102 — abre con «Todas las zonas»; una mesa nunca cambia de zona. */
  describe('«Todas las zonas»', () => {
    const el = (): HTMLElement => fixture.nativeElement;
    const groups = (): Array<[string | undefined, string[]]> =>
      Array.from(el().querySelectorAll('[data-testid="reorder-zone"]')).map((group) => [
        group.querySelector('[data-testid="zone-title"]')?.textContent?.trim(),
        Array.from(group.querySelectorAll('[data-testid="reorder-row"]')).map((row) =>
          row.textContent!.trim(),
        ),
      ]);
    const reopen = async (data: TableZoneOrder[]): Promise<void> => {
      service.getOrder.and.returnValue(of(data));
      fixture.componentRef.setInput('isOpen', false);
      fixture.detectChanges();
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const sortButton = (): HTMLButtonElement =>
      el().querySelector('[data-testid="sort-by-number"] button')!;
    const zoneOf = (name: string | null, first: number, count: number): TableZoneOrder => {
      const tables = Array.from({ length: count }, (_, i) => ({
        id: first + i,
        name: `Mesa ${i + 1}`,
      }));
      return { zone: name, tables, by_number: tables.map((table) => table.id) };
    };
    const mouse = (target: EventTarget, type: string, x: number, y: number): void => {
      target.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          screenX: x,
          screenY: y,
          buttons: 1,
          detail: 1,
        }),
      );
    };
    const pickUp = (row: Element): { x: number; y: number } => {
      const handle = row.querySelector('.cdk-drag-handle')!;
      const box = handle.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      mouse(handle, 'mousedown', x, y);
      mouse(document, 'mousemove', x, y + 8);
      return { x, y };
    };

    it('es la primera opción, abre elegida y agrupa en el orden del servidor', () => {
      const select = el().querySelector('select')!;
      expect(
        Array.from(select.options)
          .filter((option) => !option.disabled)
          .map((option) => option.text.trim()),
      ).toEqual(['Todas las zonas', 'Salón', 'Sin zona']);
      expect(select.selectedOptions[0].text.trim()).toBe('Todas las zonas');
      expect(groups()).toEqual([
        ['Salón', ['Mesa 3', 'Mesa 1', 'Mesa 2']],
        ['Sin zona', ['Barra 1', 'Barra 2']],
      ]);
    });

    it('vuelve a abrir en «Todas las zonas» aunque antes se eligiera una', async () => {
      component.selectZone(1);
      await reopen(zones());
      expect(groups().length).toBe(2);
    });

    it('las flechas paran en el borde de la zona', () => {
      const button = (label: string) =>
        el().querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
      expect(button('Bajar Mesa 2, Salón').disabled).toBeTrue();
      expect(button('Subir Barra 1, Sin zona').disabled).toBeTrue();
      press('Bajar Barra 1, Sin zona');
      expect(groups()).toEqual([
        ['Salón', ['Mesa 3', 'Mesa 1', 'Mesa 2']],
        ['Sin zona', ['Barra 2', 'Barra 1']],
      ]);
    });

    it('arrastrar hasta otra zona deja la mesa al final de la suya', async () => {
      const rows = el().querySelectorAll('[data-testid="reorder-row"]');
      const last = rows[4].getBoundingClientRect();
      const { x } = pickUp(rows[0]);
      mouse(document, 'mousemove', x, last.bottom - 4);
      mouse(document, 'mousemove', x, last.bottom - 2);
      mouse(document, 'mouseup', x, last.bottom - 2);
      await new Promise((resolve) => setTimeout(resolve, 400));
      fixture.detectChanges();
      expect(groups()).toEqual([
        ['Salón', ['Mesa 1', 'Mesa 2', 'Mesa 3']],
        ['Sin zona', ['Barra 1', 'Barra 2']],
      ]);
    });

    it('con 168 mesas la lista avanza sola al arrastrar cerca del borde', async () => {
      await reopen([zoneOf('Salón', 1, 84), zoneOf('Terraza', 101, 84)]);
      const scroll = el().querySelector<HTMLElement>('[data-testid="reorder-scroll"]')!;
      // Alto fijo: la prueba no depende de los estilos de la app.
      scroll.style.cssText = 'height: 300px; overflow-y: auto';
      const { x } = pickUp(el().querySelector('[data-testid="reorder-row"]')!);
      const edge = scroll.getBoundingClientRect().bottom - 3;
      mouse(document, 'mousemove', x, edge - 1);
      mouse(document, 'mousemove', x, edge);
      // Espera el avance en vez de un tiempo fijo: con el hilo ocupado llega tarde.
      for (let i = 0; i < 100 && scroll.scrollTop === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(scroll.scrollTop).toBeGreaterThan(0);
      mouse(document, 'mouseup', x, edge);
      await new Promise((resolve) => setTimeout(resolve, 400));
      fixture.detectChanges();
      expect(groups().map(([zone, tables]) => [zone, tables.length])).toEqual([
        ['Salón', 84],
        ['Terraza', 84],
      ]);
      expect(component.drafts()[1].tables.every((table) => table.id > 100)).toBeTrue();
      // Pinta 168 filas y arrastra de verdad: con la suite completa en CI tarda
      // 5 a 7 s y pasaba el plazo de 5 s de Jasmine sin que nada estuviera mal.
    }, 30_000);

    it('«Ordenar por número» ordena cada zona y se desactiva', () => {
      component.move(null, 0, 1);
      fixture.detectChanges();
      sortButton().click();
      fixture.detectChanges();
      expect(groups()).toEqual([
        ['Salón', ['Mesa 1', 'Mesa 2', 'Mesa 3']],
        ['Sin zona', ['Barra 1', 'Barra 2']],
      ]);
      expect(sortButton().disabled).toBeTrue();
    });

    it('con una zona elegida, «Ordenar por número» solo toca esa', () => {
      component.move(null, 0, 1);
      component.selectZone(1);
      fixture.detectChanges();
      sortButton().click();
      component.selectZone(-1);
      fixture.detectChanges();
      expect(groups()).toEqual([
        ['Salón', ['Mesa 3', 'Mesa 1', 'Mesa 2']],
        ['Sin zona', ['Barra 1', 'Barra 2']],
      ]);
      expect(sortButton().disabled).toBeFalse();
    });

    it('cambiar entre «Todas» y una zona conserva lo movido y guarda solo lo que cambió', () => {
      press('Subir Barra 2, Sin zona');
      component.selectZone(0);
      fixture.detectChanges();
      expect(groups()).toEqual([[undefined, ['Mesa 3', 'Mesa 1', 'Mesa 2']]]);
      component.selectZone(-1);
      fixture.detectChanges();
      expect(groups()[1]).toEqual(['Sin zona', ['Barra 2', 'Barra 1']]);
      component.save();
      expect(service.saveOrder.calls.allArgs()).toEqual([[null, [9, 8]]]);
    });

    it('distingue mesas del mismo nombre, también para lectores de pantalla', async () => {
      await reopen([zoneOf('Salón', 1, 2), zoneOf('Terraza', 11, 2)]);
      expect(
        Array.from(el().querySelectorAll('ul')).map((list) => list.getAttribute('aria-label')),
      ).toEqual(['Salón', 'Terraza']);
      const labels = Array.from(
        el().querySelectorAll('[data-testid="reorder-row"] button'),
      ).map((button) => button.getAttribute('aria-label'));
      expect(new Set(labels).size).toBe(8);
      press('Bajar Mesa 1, Terraza');
      component.save();
      expect(service.saveOrder.calls.allArgs()).toEqual([['Terraza', [12, 11]]]);
    });

    it('con una sola zona no hay selector ni títulos', async () => {
      await reopen([zoneOf('Salón', 1, 3)]);
      expect(el().querySelector('app-selector')).toBeNull();
      expect(groups()).toEqual([[undefined, ['Mesa 1', 'Mesa 2', 'Mesa 3']]]);
      press('Bajar Mesa 1');
      expect(groups()[0][1]).toEqual(['Mesa 2', 'Mesa 1', 'Mesa 3']);
    });
  });
});
