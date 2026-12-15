import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { OverlayContainer } from '@angular/cdk/overlay';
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

type Permission = 'canTask' | 'canSegment' | 'canTags' | 'canManage' | 'canAssign';

describe('OpportunityQuickActionsComponent', () => {
  let fixture: ComponentFixture<OpportunityQuickActionsComponent>;
  let anchor: HTMLButtonElement;
  const host = () => fixture.nativeElement as HTMLElement;
  /** The dropdown lives in the CDK overlay container, outside the component host. */
  const menu = () => document.querySelector<HTMLElement>('[data-test="opportunity-menu"]');
  const menuItems = () => Array.from(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  const labels = () => menuItems().map((item) => item.textContent!.trim());
  const item = (text: string) => menuItems().find((button) => button.textContent?.includes(text));
  const hostButton = (text: string) =>
    Array.from(host().querySelectorAll('button')).find((button) => button.textContent?.includes(text));

  async function render(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function setup(permissions: Partial<Record<Permission, boolean>> = {}, withAnchor = true): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [OpportunityQuickActionsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreUserLookupService, useValue: { search: () => of([]), getById: () => of(null) } },
      ],
    }).compileComponents();
    anchor = document.createElement('button');
    anchor.setAttribute('aria-label', 'Más acciones');
    document.body.appendChild(anchor);
    fixture = TestBed.createComponent(OpportunityQuickActionsComponent);
    fixture.componentRef.setInput('opportunity', {
      id: 50,
      title: 'Cotización X',
      stage_id: 10,
      owner: { id: 4, first_name: 'Ana', last_name: 'Gómez' },
    } as CrmOpportunity);
    fixture.componentRef.setInput('stages', [stage(10), stage(11), stage(12, { is_active: false }), stage(13, { kind: 'lost' })]);
    for (const [key, value] of Object.entries(permissions)) fixture.componentRef.setInput(key, value);
    if (withAnchor) fixture.componentRef.setInput('anchor', anchor);
    fixture.componentRef.setInput('isOpen', true);
    await render();
  }

  afterEach(() => {
    fixture?.destroy();
    anchor?.remove();
    TestBed.inject(OverlayContainer).ngOnDestroy();
  });

  it('opens as a dropdown anchored to the «…» button, not as a modal', async () => {
    await setup({ canTask: true, canManage: true });
    expect(menu()).not.toBeNull();
    expect(menu()!.getAttribute('role')).toBe('menu');
    expect(menu()!.getAttribute('aria-label')).toBe('Acciones de Cotización X');
    expect(host().contains(menu())).toBeFalse();
    expect(menu()!.closest('.cdk-overlay-pane')).not.toBeNull();
    expect(host().querySelector('[role="dialog"]')).toBeNull();
  });

  it('shows nothing without the «…» button to anchor to', async () => {
    await setup({ canTask: true }, false);
    expect(menu()).toBeNull();
  });

  it('shows the full menu, grouped, to who can manage and assign', async () => {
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
    expect(menu()!.querySelectorAll('[role="separator"]').length).toBe(2);
    expect(item('Eliminar')!.classList).toContain('text-error');
    expect(item('Cambiar etapa')!.getAttribute('aria-haspopup')).toBe('menu');
  });

  it('hides every option the permissions do not grant', async () => {
    await setup({ canTask: true });
    expect(labels()).toEqual(['Crear tarea']);
    expect(menu()!.querySelectorAll('[role="separator"]').length).toBe(0);
  });

  it('emits the plain actions when their item is clicked', async () => {
    await setup({ canTags: true, canManage: true });
    const emitted: string[] = [];
    fixture.componentInstance.action.subscribe((action) => emitted.push(action));
    item('Etiquetas')!.click();
    item('Eliminar')!.click();
    expect(emitted).toEqual(['tags', 'delete']);
  });

  it('«Cambiar etapa» lists every active stage but the current one inside the same dropdown', async () => {
    await setup({ canManage: true });
    item('Cambiar etapa')!.click();
    await render();
    expect(menu()).not.toBeNull();
    expect(labels()).toEqual(['Cambiar etapa', 'Etapa 11', 'Etapa 13']);
  });

  it('emits the stage chosen from the list, and the back item returns to the actions', async () => {
    await setup({ canManage: true });
    const emitted: number[] = [];
    fixture.componentInstance.stageSelected.subscribe((id) => emitted.push(id));
    item('Cambiar etapa')!.click();
    await render();
    item('Etapa 13')!.click();
    expect(emitted).toEqual([13]);
    menuItems()[0].click();
    await render();
    expect(labels()).toEqual(['Cambiar etapa', 'Editar', 'Eliminar']);
  });

  it('«Asignar responsable» swaps the dropdown for the small modal, starting from the current owner', async () => {
    await setup({ canAssign: true });
    const emitted: (number | null)[] = [];
    fixture.componentInstance.ownerSelected.subscribe((id) => emitted.push(id));
    item('Asignar responsable')!.click();
    await render();
    expect(menu()).toBeNull();
    expect(fixture.componentInstance.isOpen()).toBeTrue();
    const picker = fixture.debugElement.query(By.directive(StoreUserSelectComponent));
    expect(picker.componentInstance.value()).toBe(4);
    picker.triggerEventHandler('valueChange', 9);
    fixture.detectChanges();
    hostButton('Guardar')!.click();
    expect(emitted).toEqual([9]);
  });

  it('«Cancelar» in the owner modal closes without emitting', async () => {
    await setup({ canAssign: true });
    const emitted: (number | null)[] = [];
    fixture.componentInstance.ownerSelected.subscribe((id) => emitted.push(id));
    item('Asignar responsable')!.click();
    await render();
    hostButton('Cancelar')!.click();
    await render();
    expect(fixture.componentInstance.isOpen()).toBeFalse();
    expect(emitted).toEqual([]);
  });

  it('a click outside closes the dropdown and gives the focus back to «…»', async () => {
    await setup({ canTask: true });
    (document.querySelector('.cdk-overlay-backdrop') as HTMLElement).click();
    await render();
    expect(fixture.componentInstance.isOpen()).toBeFalse();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(anchor);
  });

  it('Escape closes the dropdown and gives the focus back to «…»', async () => {
    await setup({ canTask: true, canManage: true });
    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    await render();
    expect(fixture.componentInstance.isOpen()).toBeFalse();
    expect(document.activeElement).toBe(anchor);
  });

  it('focuses the first item on open and walks the items with the arrows', async () => {
    await setup({ canTask: true, canManage: true });
    await render();
    expect(document.activeElement).toBe(menuItems()[0]);
    const key = (name: string) =>
      menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    key('ArrowDown');
    expect(document.activeElement).toBe(menuItems()[1]);
    key('End');
    expect(document.activeElement).toBe(menuItems()[menuItems().length - 1]);
    key('ArrowDown');
    expect(document.activeElement).toBe(menuItems()[0]);
    key('ArrowUp');
    expect(document.activeElement).toBe(menuItems()[menuItems().length - 1]);
  });
});
