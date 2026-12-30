import { TestBed } from '@angular/core/testing';
import type { ActivatedRouteSnapshot, RouterStateSnapshot } from '@angular/router';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { LEARNING_AI_PARTS } from '../../../../shared/learning-routes/ai/learning-ai-parts';
import { LEARNING_EDITOR_AI } from '../../../../shared/learning-routes/learning-editor-ai';
import { LEARNING_ROUTES_ADMIN_ROUTES, leaveLearningEditorGuard } from './learning-routes.routes';
import type { LearningRouteEditorPage } from './pages/learning-route-editor.page';

describe('Rutas del editor (QUI-1503)', () => {
  it('el editor recibe el panel de Vex y los botones de voz e imagen', () => {
    const editor = LEARNING_ROUTES_ADMIN_ROUTES.find((route) => route.path === ':id');
    expect(editor?.providers).toContain({ provide: LEARNING_EDITOR_AI, useValue: LEARNING_AI_PARTS });
  });
});

describe('leaveLearningEditorGuard (QUI-1503)', () => {
  let dialog: jasmine.SpyObj<DialogService>;

  const leave = (saved: boolean) =>
    TestBed.runInInjectionContext(() =>
      leaveLearningEditorGuard(
        { saveBeforeLeaving: () => Promise.resolve(saved) } as LearningRouteEditorPage,
        {} as ActivatedRouteSnapshot,
        {} as RouterStateSnapshot,
        {} as RouterStateSnapshot,
      ),
    );

  beforeEach(() => {
    dialog = jasmine.createSpyObj<DialogService>('dialog', ['confirm']);
    TestBed.configureTestingModule({ providers: [{ provide: DialogService, useValue: dialog }] });
  });

  it('con todo guardado sale sin preguntar', async () => {
    expect(await leave(true)).toBeTrue();
    expect(dialog.confirm).not.toHaveBeenCalled();
  });

  it('si no se pudo guardar, la persona decide', async () => {
    dialog.confirm.and.resolveTo(false);
    expect(await leave(false)).toBeFalse();
    dialog.confirm.and.resolveTo(true);
    expect(await leave(false)).toBeTrue();
  });
});
