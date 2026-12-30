import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { LearningCommunityAdminService } from '../../../../../shared/learning-routes/community/learning-community-admin.service';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import type {
  LearningRouteDraft,
  LearningRouteListItem,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { LEARNING_ROUTES_URL } from '../state/learning-route-doc';
import { LearningRoutesListPage } from './learning-routes-list.page';

const ROW: LearningRouteListItem = {
  id: 7,
  slug: 'meseros',
  title: 'Meseros',
  summary: 'Tomar pedidos',
  thumbnail_url: null,
  status: 'published',
  has_unpublished_changes: true,
  published_version: 1,
  published_at: '2026-12-29T15:00:00.000Z',
  industries: [],
  roles: [],
  slide_count: 5,
  duration_seconds: 90,
  rating: { average: null, count: 0 },
  updated_at: '2026-12-29T15:00:00.000Z',
};

describe('LearningRoutesListPage (QUI-1503)', () => {
  let fixture: ComponentFixture<LearningRoutesListPage>;
  let api: jasmine.SpyObj<LearningRoutesAdminService>;
  let dialog: jasmine.SpyObj<DialogService>;
  const summary = signal<{ pending: number } | null>(null);

  beforeEach(async () => {
    api = jasmine.createSpyObj<LearningRoutesAdminService>('api', ['list', 'duplicate', 'unpublish']);
    api.list.and.returnValue(of({ data: [ROW], total: 1 }));
    api.unpublish.and.returnValue(of({} as LearningRouteDraft));
    dialog = jasmine.createSpyObj<DialogService>('dialog', ['confirm']);
    TestBed.configureTestingModule({
      imports: [LearningRoutesListPage],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: LearningRoutesAdminService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: LearningCommunityAdminService, useValue: { summary, loadSummary: () => of(summary()) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['success', 'error']) },
      ],
    });
    fixture = TestBed.createComponent(LearningRoutesListPage);
    await settle();
  });

  async function settle(): Promise<void> {
    for (let turn = 0; turn < 3; turn++) await fixture.whenStable();
  }
  const card = () => (fixture.nativeElement as HTMLElement).querySelector('[data-testid="template-card-7"]')!;
  const unpublish = async () => {
    card().querySelector<HTMLElement>('[dropdown-trigger]')!.click();
    await settle();
    // El menú puede dibujarse fuera de la tarjeta.
    document.querySelector<HTMLButtonElement>('[data-testid="template-action-unpublish"]')!.click();
    await settle();
  };

  it('muestra cada ruta con su estado y su tamaño', () => {
    expect(card().textContent).toContain('Meseros');
    expect(card().textContent).toContain('Publicada');
    expect(card().textContent).toContain('Cambios sin publicar');
    expect(card().textContent).toContain('5 diapositivas');
  });

  it('avisa de las preguntas nuevas y lleva a responderlas; sin nuevas no ocupa espacio', async () => {
    const notice = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="new-questions"]');
    expect(notice()).toBeNull();
    summary.set({ pending: 2 });
    await settle();
    expect(notice()!.textContent).toContain('Hay 2 preguntas nuevas por responder');
    expect(notice()!.getAttribute('href')).toBe(`${LEARNING_ROUTES_URL}/questions`);
    summary.set(null);
  });

  it('tocar la tarjeta abre el editor', () => {
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    card().querySelector<HTMLButtonElement>('[data-testid="template-card-open"]')!.click();
    expect(navigate).toHaveBeenCalledOnceWith([LEARNING_ROUTES_URL, 7], {});
  });

  it('despublicar pregunta antes y recarga la lista', async () => {
    api.list.calls.reset();
    dialog.confirm.and.resolveTo(false);
    await unpublish();
    expect(api.unpublish).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await unpublish();
    expect(api.unpublish).toHaveBeenCalledOnceWith(7);
    expect(api.list).toHaveBeenCalledTimes(1);
  });
});
