import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { Subject, of } from 'rxjs';

import { StoreUserMultiSelectComponent } from './store-user-multi-select.component';
import {
  StoreUserLookupService,
  StoreUserOption,
} from '../../services/store-user-lookup.service';

/**
 * Regresión: al asignar meseros, el selector debía mostrar la selección
 * guardada sin perderla si el usuario agregaba a otro antes de que llegaran
 * los nombres. `writeValue` pintaba `selected` solo al terminar los lookups y
 * `add()` cancelaba la carga pendiente, emitiendo únicamente el mesero nuevo
 * (el backend borraba a los demás).
 */
@Component({
  standalone: true,
  imports: [StoreUserMultiSelectComponent, ReactiveFormsModule],
  template: `<app-store-user-multi-select
    [formControl]="control"
    lookupMode="staff"
  />`,
})
class HostComponent {
  readonly control = new FormControl<number[]>([]);
}

const user = (id: number): StoreUserOption => ({ id, name: `Mesero ${id}` });

describe('StoreUserMultiSelectComponent — selección al llegar los nombres', () => {
  let lookupSpy: jasmine.SpyObj<StoreUserLookupService>;
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;
  let component: StoreUserMultiSelectComponent;

  beforeEach(async () => {
    lookupSpy = jasmine.createSpyObj<StoreUserLookupService>('StoreUserLookupService', [
      'search',
      'getById',
    ]);
    lookupSpy.search.and.returnValue(of([]));
    lookupSpy.getById.and.callFake((id: number) => of(user(id)));

    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [{ provide: StoreUserLookupService, useValue: lookupSpy }],
    }).compileComponents();

    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    component = fixture.debugElement.children[0].componentInstance;
  });

  it('writeValue pinta los ids al instante y luego completa los nombres', async () => {
    const pending = new Subject<StoreUserOption>();
    lookupSpy.getById.and.callFake((id: number) =>
      id === 21 ? pending.asObservable() : of(user(id)),
    );

    host.control.setValue([21, 34]);
    fixture.detectChanges();

    expect(component.selected().map((u) => u.id)).toEqual([21, 34]);

    pending.next(user(21));
    pending.complete();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.selected().map((u) => u.name)).toEqual([
      'Mesero 21',
      'Mesero 34',
    ]);
  });


  it('dos writeValue seguidos mientras cargan los nombres igual los resuelven', async () => {
    const pending = new Map<number, Subject<StoreUserOption>>([
      [21, new Subject<StoreUserOption>()],
      [34, new Subject<StoreUserOption>()],
    ]);
    lookupSpy.getById.and.callFake((id: number) => {
      const subject = pending.get(id) ?? new Subject<StoreUserOption>();
      pending.set(id, subject);
      return subject.asObservable();
    });

    // El modal al abrir «Editar» resetea el form dos veces en el mismo tick
    // (effect por `table()` + `(opened)`); los ids aún no tienen nombres.
    host.control.setValue([21, 34]);
    host.control.setValue([21, 34]);
    fixture.detectChanges();
    expect(component.selected().map((u) => u.name)).toEqual([
      'Usuario #21',
      'Usuario #34',
    ]);

    for (const [id, subject] of pending) {
      subject.next(user(id));
      subject.complete();
    }
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.selected().map((u) => u.name)).toEqual([
      'Mesero 21',
      'Mesero 34',
    ]);
  });

  it('agregar un mesero antes de que resuelvan los nombres conserva a los demás', async () => {
    const pending = new Map<number, Subject<StoreUserOption>>([
      [21, new Subject<StoreUserOption>()],
      [34, new Subject<StoreUserOption>()],
    ]);
    lookupSpy.getById.and.callFake((id: number) =>
      (pending.get(id) ?? new Subject<StoreUserOption>()).asObservable(),
    );

    host.control.setValue([21, 34]);
    fixture.detectChanges();
    expect(host.control.value).toEqual([21, 34]);

    // El usuario agrega a otro mesero mientras los nombres siguen cargando.
    component.add(user(50));
    expect(host.control.value).toEqual([21, 34, 50]);
    expect(component.selected().map((u) => u.id)).toEqual([21, 34, 50]);

    for (const [id, subject] of pending) {
      subject.next(user(id));
      subject.complete();
    }
    fixture.detectChanges();
    await fixture.whenStable();

    // No se pierde ninguno y los nombres pendientes terminan de llegar.
    expect(host.control.value).toEqual([21, 34, 50]);
    expect(component.selected().map((u) => u.name)).toEqual([
      'Mesero 21',
      'Mesero 34',
      'Mesero 50',
    ]);
  });
});
