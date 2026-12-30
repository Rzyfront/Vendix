import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import type { LearningRouteVersion } from '../../../../../shared/learning-routes/learning-routes.contract';
import { LearningRouteHistoryComponent } from './learning-route-history.component';

const VERSION: LearningRouteVersion = {
  version: 2,
  title: 'Meseros',
  slide_count: 5,
  duration_seconds: 90,
  note: 'Se agregó el repaso',
  created_by: 'Ana',
  created_at: '2026-12-29T15:00:00.000Z',
  is_current: true,
};

describe('LearningRouteHistoryComponent (QUI-1503)', () => {
  let fixture: ComponentFixture<LearningRouteHistoryComponent>;
  let api: jasmine.SpyObj<LearningRoutesAdminService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let restored: number[];

  beforeEach(() => {
    api = jasmine.createSpyObj<LearningRoutesAdminService>('api', ['versions']);
    api.versions.and.returnValue(of([VERSION]));
    dialog = jasmine.createSpyObj<DialogService>('dialog', ['confirm']);
    TestBed.configureTestingModule({
      imports: [LearningRouteHistoryComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LearningRoutesAdminService, useValue: api },
        { provide: DialogService, useValue: dialog },
      ],
    });
    fixture = TestBed.createComponent(LearningRouteHistoryComponent);
    restored = [];
    fixture.componentInstance.restore.subscribe((version) => restored.push(version));
    fixture.componentRef.setInput('routeId', 7);
  });

  const text = () => (fixture.nativeElement as HTMLElement).textContent;
  async function open(): Promise<void> {
    fixture.componentRef.setInput('isOpen', true);
    for (let turn = 0; turn < 3; turn++) await fixture.whenStable();
  }
  async function askRestore(): Promise<void> {
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('[data-testid="restore-2"] button')!
      .click();
    await fixture.whenStable();
  }

  it('carga las versiones al abrir, no antes', async () => {
    await fixture.whenStable();
    expect(api.versions).not.toHaveBeenCalled();
    await open();
    expect(api.versions).toHaveBeenCalledOnceWith(7);
    expect(text()).toContain('Se agregó el repaso');
  });

  it('antes de restaurar avisa que Deshacer no devuelve las voces', async () => {
    dialog.confirm.and.resolveTo(true);
    await open();
    await askRestore();
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('las voces quedan las de esa versión');
    expect(restored).toEqual([2]);
  });

  it('sin confirmar no restaura', async () => {
    dialog.confirm.and.resolveTo(false);
    await open();
    await askRestore();
    expect(restored).toEqual([]);
  });

  it('si falla la carga, lo dice', async () => {
    api.versions.and.returnValue(throwError(() => ({ status: 500 })));
    await open();
    expect(text()).not.toContain('Versión 2');
    expect((fixture.nativeElement as HTMLElement).querySelector('app-empty-state')).not.toBeNull();
  });
});
