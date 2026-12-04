import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA } from '@angular/core';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { NoveltiesListComponent } from './novelties-list.component';

/**
 * R4 (Q43 / DT-80): a novelty of the organization (`store_id` null) is shown
 * in the store labelled «De la organización» and without edit/delete actions;
 * the store's own pending novelties keep them.
 */
describe('NoveltiesListComponent · organization novelties are read-only (R4)', () => {
  let component: NoveltiesListComponent;
  const employee = { first_name: 'Ana', last_name: 'Pérez' };
  const own = { id: 1, status: 'pending', employee } as any;
  const org = {
    id: 2,
    status: 'pending',
    employee,
    owner_scope: 'organization',
    owner_label: 'De la organización',
  } as any;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [{ provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } }],
    });
    TestBed.overrideComponent(NoveltiesListComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    component = TestBed.createComponent(NoveltiesListComponent).componentInstance;
  });

  it('hides Editar and Eliminar for the organization’s novelty, keeps them for the store’s', () => {
    for (const action of component.actions.filter((a) => ['Editar', 'Eliminar'].includes(String(a.label)))) {
      expect(action.show!(org)).toBe(false);
      expect(action.show!(own)).toBe(true);
    }
  });

  it('labels the organization’s novelty «De la organización» in the table and the card', () => {
    const employeeColumn = component.columns.find((c) => c.key === 'employee')!;
    expect(employeeColumn.transform!(employee, org)).toBe('Ana Pérez · De la organización');
    expect(employeeColumn.transform!(employee, own)).toBe('Ana Pérez');
    expect(component.cardConfig.noteTransform!(org)).toBe('De la organización');
    expect(component.cardConfig.noteTransform!(own)).toBeNull();
  });
});
