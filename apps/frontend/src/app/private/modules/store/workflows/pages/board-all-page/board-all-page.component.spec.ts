import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { NEVER, Subject, of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/index';
import {
  BoardAllCard,
  BoardAllData,
  WorkflowLiveEvent,
} from '../../interfaces/workflow-board.interfaces';
import { WorkflowBoardApiService } from '../../services/workflow-board-api.service';
import { WorkflowLiveService } from '../../services/workflow-live.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { HOME_PANEL_ID } from '../../../dashboard/home-panels/home-panel-memory.service';
import { BoardAllPageComponent } from './board-all-page.component';

const card = (over: Partial<BoardAllCard> = {}): BoardAllCard => ({
  id: 11,
  reference: 'FLU-000011',
  title: 'Compra de laptops',
  status: 'active',
  definition: { id: 1, name: 'Compras' },
  stage_key: 'manager',
  stage_name: 'Gerencia',
  assignee: { type: 'role', id: 2, name: 'manager' },
  stage_due_at: null,
  overdue: false,
  location: { id: 1, name: 'Bodega principal' },
  ...over,
});

const data = (cards: BoardAllCard[] = [card()]): BoardAllData => ({
  columns: [
    { key: 'pending', name: 'Por atender', count: cards.length, cards, next_cursor: null },
    { key: 'in_progress', name: 'En curso', count: 0, cards: [], next_cursor: null },
    { key: 'system', name: 'En espera (sistema)', count: 0, cards: [], next_cursor: null },
    { key: 'closed', name: 'Cerradas (30 días)', count: 0, cards: [], next_cursor: null },
  ],
});

describe('BoardAllPageComponent', () => {
  let fixture: ComponentFixture<BoardAllPageComponent>;
  let api: jasmine.SpyObj<WorkflowBoardApiService>;
  let live: Subject<WorkflowLiveEvent>;
  let navigate: jasmine.Spy;

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const render = async () => {
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  };

  beforeEach(() => {
    api = jasmine.createSpyObj('WorkflowBoardApiService', ['getBoard', 'getFilters']);
    api.getBoard.and.returnValue(of(data()));
    api.getFilters.and.returnValue(
      of({
        definitions: [{ id: 1, name: 'Compras' }],
        roles: [{ id: 2, name: 'manager' }],
        locations: [{ id: 1, name: 'Bodega principal' }],
      }),
    );
    live = new Subject<WorkflowLiveEvent>();
    TestBed.configureTestingModule({
      imports: [BoardAllPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: WorkflowBoardApiService, useValue: api },
        { provide: HOME_PANEL_ID, useValue: 'workflows_board' },
        { provide: AuthFacade, useValue: { userStore: signal({ id: 5 }), userId: signal(1) } },
        { provide: WorkflowLiveService, useValue: { changes: () => live.asObservable() } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    navigate = spyOn(TestBed.inject(Router), 'navigate');
    fixture = TestBed.createComponent(BoardAllPageComponent);
  });

  it('muestra las cuatro columnas y la tarjeta con flujo, referencia, etapa, responsable y sede', async () => {
    await render();
    for (const name of ['Por atender', 'En curso', 'En espera (sistema)', 'Cerradas (30 días)']) {
      expect(text()).toContain(name);
    }
    const t = text();
    expect(t).toContain('FLU-000011');
    expect(t).toContain('Compras');
    expect(t).toContain('Gerencia');
    expect(t).toContain('Rol: Gerente');
    expect(t).toContain('Bodega principal');
  });

  it('al elegir rol y sede pide el tablero con esos ids', async () => {
    await render();
    const c = fixture.componentInstance;
    c.onRole('2');
    c.onLocation('1');
    expect(api.getBoard.calls.mostRecent().args[0]).toEqual({ role_id: 2, location_id: 1 });
    c.onOverdue(true);
    expect(api.getBoard.calls.mostRecent().args[0]).toEqual({ role_id: 2, location_id: 1, overdue: true });
  });

  it('abrir una tarjeta lleva al detalle', async () => {
    await render();
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('[data-testid="card-11"]')!.click();
    expect(navigate).toHaveBeenCalledWith(['/admin/workflows/instances', 11]);
  });

  it('un evento en vivo vuelve a leer el tablero sin mostrar el aviso de carga', async () => {
    await render();
    const before = api.getBoard.calls.count();
    api.getBoard.and.returnValue(of(data([card(), card({ id: 12, reference: 'FLU-000012' })])));
    live.next({ kind: 'task', instance_id: 12, task_id: 3 });
    fixture.detectChanges();
    expect(api.getBoard.calls.count()).toBe(before + 1);
    expect(fixture.componentInstance.loading()).toBeFalse();
    expect(text()).toContain('FLU-000012');
  });

  it('sin tarjetas muestra el estado vacío', async () => {
    api.getBoard.and.returnValue(of({ columns: data([]).columns }));
    await render();
    expect(text()).toContain('No hay solicitudes con estos filtros');
  });

  it('mientras carga muestra el aviso', async () => {
    api.getBoard.and.returnValue(NEVER);
    await render();
    expect(text()).toContain('Cargando...');
  });

  it('keeps its filters when the Panel Principal is left and reopened', async () => {
    await render();
    fixture.componentInstance.onDefinition('1');
    fixture.componentInstance.onOverdue(true);
    await render();
    fixture.destroy();
    api.getBoard.calls.reset();
    fixture = TestBed.createComponent(BoardAllPageComponent);
    await render();
    expect(api.getBoard.calls.allArgs()).toEqual([[{ definition_id: 1, overdue: true }]]);
    expect(fixture.componentInstance.definition()).toBe('1');
  });

  it('vuelve a «Todos» si el flujo o la sede recordados ya no están entre las opciones', async () => {
    await render();
    fixture.componentInstance.onDefinition('1');
    fixture.componentInstance.onLocation('1');
    await render();
    fixture.destroy();
    api.getBoard.calls.reset();
    api.getFilters.and.returnValue(of({ definitions: [], roles: [{ id: 2, name: 'manager' }], locations: [] }));
    fixture = TestBed.createComponent(BoardAllPageComponent);
    await render();
    expect(fixture.componentInstance.definition()).toBe('all');
    expect(fixture.componentInstance.location()).toBe('all');
    expect(api.getBoard.calls.mostRecent().args).toEqual([{}]);
  });
});
