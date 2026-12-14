import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { WorkflowActionOutputKind, WorkflowFieldDef } from '../../../../../../../shared/workflows/contract/workflow-contract';
import { ActionOutputMapComponent } from './action-output-map.component';

describe('ActionOutputMapComponent (QUI-1225)', () => {
  let fixture: ComponentFixture<ActionOutputMapComponent>;
  let emitted: Array<Record<string, string> | undefined>;
  const fields: WorkflowFieldDef[] = [
    { key: 'correo', label: 'Correo', type: 'text' },
    { key: 'cantidad', label: 'Cantidad', type: 'number' },
  ];

  const render = (kind: WorkflowActionOutputKind, outputMap?: Record<string, string>) => {
    fixture = TestBed.createComponent(ActionOutputMapComponent);
    fixture.componentRef.setInput('kind', kind);
    fixture.componentRef.setInput('fields', fields);
    fixture.componentRef.setInput('outputMap', outputMap);
    emitted = [];
    fixture.componentInstance.outputMapChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [ActionOutputMapComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  it('a search saves a column of the first result only once the column is valid', () => {
    const c = render('records');
    c.addRow();
    c.setRowField(0, 'correo');
    c.setRowChoice(0, 'first');
    expect(c.choiceOf(c.rows()[0].path)).toBe('first');
    expect(emitted.at(-1)).toBeUndefined();
    c.setRowColumn(0, 'email');
    expect(emitted.at(-1)).toEqual({ correo: 'first.email' });
    c.setRowColumn(0, 'Email');
    expect(c.columnError(c.rows()[0].path)).toBeTruthy();
    expect(emitted.at(-1)).toBeUndefined();
  });

  it('stock offers only its own data and loads a saved map', () => {
    const c = render('stock', { cantidad: 'available' });
    expect(c.rows()).toEqual([{ field: 'cantidad', path: 'available' }]);
    expect(c.pathOptions()?.map((o) => o.value)).toEqual(['available', 'on_hand', 'reserved']);
    expect(c.validPath('body')).toBeFalse();
    c.removeRow(0);
    expect(emitted.at(-1)).toBeUndefined();
  });

  it('a mapping row stacks its controls on mobile and lines them up from sm', () => {
    render('stock', { cantidad: 'available' });
    const row: HTMLElement = fixture.nativeElement.querySelector('[data-testid="action-output-row"]');
    expect(row.classList).toContain('flex-col');
    expect(row.classList).toContain('sm:flex-row');
    expect(row.classList).not.toContain('items-end');
  });
});
