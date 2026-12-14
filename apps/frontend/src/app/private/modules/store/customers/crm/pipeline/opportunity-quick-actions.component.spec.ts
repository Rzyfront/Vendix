import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of } from 'rxjs';
import { StoreUserSelectComponent } from '../../../../../../shared/components';
import { StoreUserLookupService } from '../../../../../../shared/services/store-user-lookup.service';
import { CrmBoardStage, CrmOpportunity } from '../shared/crm.interface';
import { OpportunityQuickActionsComponent } from './opportunity-quick-actions.component';

const stage = (id: number, overrides: Partial<CrmBoardStage> = {}): CrmBoardStage => ({
  id,
  pipeline_id: 1,
  name: `Etapa ${id}`,
  kind: 'open',
  probability: null,
  color: null,
  count: 0,
  total_amount: '0',
  opportunities: [],
  ...overrides,
});

describe('OpportunityQuickActionsComponent', () => {
  let fixture: ComponentFixture<OpportunityQuickActionsComponent>;
  const host = () => fixture.nativeElement as HTMLElement;
  const buttons = () => Array.from(host().querySelectorAll('button')) as HTMLButtonElement[];
  const byText = (text: string) => buttons().find((button) => button.textContent?.includes(text));
  const labels = () =>
    Array.from(host().querySelectorAll('[role="menuitem"]')).map((item) => item.textContent!.trim());

  async function setup(inputs: Partial<Record<'canTask' | 'canSegment' | 'canTags' | 'canManage' | 'canAssign', boolean>> = {}) {
    await TestBed.configureTestingModule({
      imports: [OpportunityQuickActionsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreUserLookupService, useValue: { search: () => of([]), getById: () => of(null) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(OpportunityQuickActionsComponent);
    fixture.componentRef.setInput('opportunity', {
      id: 50,
      title: 'Cotización X',
      stage_id: 10,
      owner: { id: 4, first_name: 'Ana', last_name: 'Gómez' },
    } as CrmOpportunity);
    fixture.componentRef.setInput('stages', [stage(10), stage(11), stage(12, { is_active: false }), stage(13, { kind: 'lost' })]);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('offers every active stage but the current one', async () => {
    await setup({ canManage: true });
    byText('Cambiar etapa')!.click();
    fixture.detectChanges();
    const names = buttons()
      .map((button) => button.textContent!.trim())
      .filter((text) => text.startsWith('Etapa'));
    expect(names).toEqual(['Etapa 11', 'Etapa 13']);
  });

  it('emits the stage chosen from the list', async () => {
    await setup({ canManage: true });
    const emitted: number[] = [];
    fixture.componentInstance.stageSelected.subscribe((id) => emitted.push(id));
    byText('Cambiar etapa')!.click();
    fixture.detectChanges();
    byText('Etapa 13')!.click();
    expect(emitted).toEqual([13]);
  });

  it('starts from the current owner and emits the chosen one when saving', async () => {
    await setup({ canAssign: true });
    const emitted: (number | null)[] = [];
    fixture.componentInstance.ownerSelected.subscribe((id) => emitted.push(id));
    byText('Asignar responsable')!.click();
    fixture.detectChanges();
    const picker = fixture.debugElement.query(By.directive(StoreUserSelectComponent));
    expect(picker.componentInstance.value()).toBe(4);
    picker.triggerEventHandler('valueChange', 9);
    fixture.detectChanges();
    byText('Guardar')!.click();
    expect(emitted).toEqual([9]);
  });

  it('emits the plain actions when their button is clicked', async () => {
    await setup({ canTags: true, canManage: true });
    const emitted: string[] = [];
    fixture.componentInstance.action.subscribe((action) => emitted.push(action));
    byText('Etiquetas')!.click();
    byText('Eliminar')!.click();
    expect(emitted).toEqual(['tags', 'delete']);
  });

  it('hides every option the permissions do not grant', async () => {
    await setup({ canTask: true });
    expect(labels()).toEqual(['Crear tarea']);
  });

  it('shows the full menu to who can manage and assign', async () => {
    await setup({ canTask: true, canSegment: true, canTags: true, canManage: true, canAssign: true });
    expect(labels()).toEqual([
      'Crear tarea',
      'Agregar a segmento',
      'Etiquetas',
      'Cambiar etapa',
      'Asignar responsable',
      'Editar',
      'Eliminar',
    ]);
  });
});
