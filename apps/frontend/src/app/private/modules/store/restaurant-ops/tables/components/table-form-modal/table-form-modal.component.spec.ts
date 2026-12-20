import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Subject, of } from 'rxjs';

import { TableFormModalComponent } from './table-form-modal.component';
import { TablesService } from '../../services/tables.service';
import { Table } from '../../interfaces';
import {
  StoreUserMultiSelectComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import {
  StoreUserLookupService,
  StoreUserOption,
} from '../../../../../../../shared/services/store-user-lookup.service';

/**
 * Regresión: el `effect` que sincroniza el formulario con la mesa leía,
 * a través de `form.reset() → writeValue`, la señal `selected()` del selector
 * de meseros. Con ids guardados, cada resolución de nombres volvía a disparar
 * el effect y el formulario entraba en bucle al abrir «Editar».
 *
 * Se reemplaza la plantilla por la mínima que reproduce la cadena: el mismo
 * `form` y el selector real de meseros.
 */
describe('TableFormModalComponent — editar mesa con meseros asignados', () => {
  const tableWithWaiters = (ids: number[]): Table =>
    ({
      id: 5,
      store_id: 10,
      name: 'Mesa 5',
      zone: 'Salón',
      capacity: 4,
      status: 'available',
      pos_x: null,
      pos_y: null,
      waiter_user_ids: ids,
      created_at: '',
      updated_at: '',
    }) as Table;

  let fixture: ComponentFixture<TableFormModalComponent>;
  let component: TableFormModalComponent;
  let lookupSpy: jasmine.SpyObj<StoreUserLookupService>;
  let pendingNames: Map<number, Subject<StoreUserOption>>;

  beforeEach(async () => {
    lookupSpy = jasmine.createSpyObj<StoreUserLookupService>('StoreUserLookupService', [
      'search',
      'getById',
    ]);
    lookupSpy.search.and.returnValue(of([]));
    pendingNames = new Map();
    lookupSpy.getById.and.callFake((id: number) => {
      const subject = new Subject<StoreUserOption>();
      pendingNames.set(id, subject);
      return subject.asObservable();
    });

    await TestBed.configureTestingModule({
      imports: [TableFormModalComponent],
      providers: [
        {
          provide: TablesService,
          useValue: {
            update: () => of({}),
            create: () => of({}),
            bulkCreate: () => of({}),
          },
        },
        {
          provide: ToastService,
          useValue: { success: () => undefined, error: () => undefined },
        },
        { provide: StoreUserLookupService, useValue: lookupSpy },
      ],
    })
      .overrideComponent(TableFormModalComponent, {
        set: {
          template: `
            <form [formGroup]="form">
              <app-store-user-multi-select formControlName="waiter_user_ids" />
            </form>
          `,
        },
      })
      .compileComponents();

    fixture = TestBed.createComponent(TableFormModalComponent);
    component = fixture.componentInstance;
  });

  it('no repite el effect y conserva los meseros con sus nombres', async () => {
    // Primer render en modo alta: el selector y su CVA ya están enlazados.
    fixture.detectChanges();
    await fixture.whenStable();

    let calls = 0;
    const original = component.syncFromTable.bind(component);
    spyOn(component, 'syncFromTable').and.callFake(() => {
      if (++calls > 20) throw new Error('effect en bucle con meseros asignados');
      original();
    });

    // Abrir «Editar» con dos meseros ya guardados (como al guardar y reabrir).
    fixture.componentRef.setInput('table', tableWithWaiters([21, 34]));
    fixture.detectChanges();
    await fixture.whenStable();

    // Los nombres llegan después (como el HTTP real).
    for (const id of [21, 34]) {
      const subject = pendingNames.get(id)!;
      subject.next({ id, name: `Mesero ${id}` });
      subject.complete();
    }
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(calls).toBe(1);
    expect(component.form.controls.waiter_user_ids.value).toEqual([21, 34]);

    const selector = fixture.debugElement.query(By.directive(StoreUserMultiSelectComponent))
      .componentInstance as StoreUserMultiSelectComponent;
    expect(selector.selected().map((u) => u.id)).toEqual([21, 34]);
    expect(selector.selected().map((u) => u.name)).toEqual([
      'Mesero 21',
      'Mesero 34',
    ]);
  });

  it('resolver los nombres aunque el modal resetee el form dos veces (effect + opened)', async () => {
    fixture.detectChanges();
    await fixture.whenStable();

    fixture.componentRef.setInput('table', tableWithWaiters([21, 34]));
    fixture.detectChanges();
    // El template real llama syncFromTable() en (opened) además del effect.
    component.syncFromTable();
    fixture.detectChanges();

    for (const id of [21, 34]) {
      const subject = pendingNames.get(id)!;
      subject.next({ id, name: `Mesero ${id}` });
      subject.complete();
    }
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();

    const selector = fixture.debugElement.query(By.directive(StoreUserMultiSelectComponent))
      .componentInstance as StoreUserMultiSelectComponent;
    expect(selector.selected().map((u) => u.name)).toEqual([
      'Mesero 21',
      'Mesero 34',
    ]);
  });
});
