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
    expect(shown()).toEqual(['Mesa 3', 'Mesa 1', 'Mesa 2']);
    expect(component.hasChanges()).toBeFalse();
    component.save();
    expect(service.saveOrder).not.toHaveBeenCalled();
  });

  it('arrastrar o usar las flechas cambia el lugar y guarda la zona', () => {
    component.drop({ previousIndex: 0, currentIndex: 2 } as never);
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
    component.move(0, 1);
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
});
