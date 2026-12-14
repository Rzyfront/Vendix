import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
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
  const component = () => fixture.componentInstance as any;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OpportunityQuickActionsComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(OpportunityQuickActionsComponent);
    fixture.componentRef.setInput('opportunity', {
      id: 50,
      title: 'Cotización X',
      stage_id: 10,
      owner: { id: 4, first_name: 'Ana', last_name: 'Gómez' },
    } as CrmOpportunity);
    fixture.componentRef.setInput('stages', [stage(10), stage(11), stage(12, { is_active: false }), stage(13, { kind: 'lost' })]);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
  });

  it('offers every active stage but the current one', () => {
    expect(component().targetStages().map((row: CrmBoardStage) => row.id)).toEqual([11, 13]);
  });

  it('starts from the current owner and emits the chosen one', () => {
    expect(component().ownerId()).toBe(4);
    const emitted: (number | null)[] = [];
    fixture.componentInstance.ownerSelected.subscribe((id) => emitted.push(id));
    component().ownerId.set(9);
    fixture.componentInstance.ownerSelected.emit(component().ownerId());
    expect(emitted).toEqual([9]);
  });

  it('emits the plain actions', () => {
    const emitted: string[] = [];
    fixture.componentInstance.action.subscribe((action) => emitted.push(action));
    component().pick('tags');
    component().pick('delete');
    expect(emitted).toEqual(['tags', 'delete']);
  });
});
