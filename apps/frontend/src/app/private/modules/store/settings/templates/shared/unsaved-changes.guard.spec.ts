import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ActivatedRouteSnapshot, RouterStateSnapshot } from '@angular/router';
import { DialogService, UNSAVED_CHANGES_DIALOG } from '../../../../../../shared/components/dialog/dialog.service';
import { type UnsavedChangesAware, unsavedChangesGuard, warnOnUnload } from './unsaved-changes.guard';

@Component({ standalone: true, template: '' })
class EditorComponent {
  readonly dirty = signal(false);
  constructor() {
    warnOnUnload(this.dirty);
  }
}

describe('unsavedChangesGuard / warnOnUnload (QUI-1199 P8)', () => {
  let dialog: jasmine.SpyObj<DialogService>;

  beforeEach(() => {
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      imports: [EditorComponent],
      providers: [{ provide: DialogService, useValue: dialog }],
    });
  });

  function run(editor: UnsavedChangesAware): ReturnType<typeof unsavedChangesGuard> {
    return TestBed.runInInjectionContext(() =>
      unsavedChangesGuard(editor, {} as ActivatedRouteSnapshot, {} as RouterStateSnapshot, {} as RouterStateSnapshot),
    );
  }

  it('lets the person leave a clean editor without asking', () => {
    expect(run({ hasUnsavedChanges: () => false })).toBeTrue();
    expect(dialog.confirm).not.toHaveBeenCalled();
  });

  it('r9 H19 · does not ask while the editor moves itself to its saved address', () => {
    expect(run({ hasUnsavedChanges: () => true, isNavigatingInternally: () => true })).toBeTrue();
    expect(dialog.confirm).not.toHaveBeenCalled();
  });

  it('asks before leaving with unsaved changes and stays when the person keeps editing', async () => {
    dialog.confirm.and.resolveTo(false);
    expect(await run({ hasUnsavedChanges: () => true })).toBeFalse();
    expect(dialog.confirm).toHaveBeenCalledWith(
      jasmine.objectContaining({
        title: 'Salir sin guardar',
        confirmText: 'Salir sin guardar',
        cancelText: 'Seguir editando',
        confirmVariant: 'danger',
      }),
      UNSAVED_CHANGES_DIALOG,
    );
  });

  it('leaves when the person confirms', async () => {
    dialog.confirm.and.resolveTo(true);
    expect(await run({ hasUnsavedChanges: () => true })).toBeTrue();
  });

  it('warns on closing the tab only while dirty, and stops with the editor', () => {
    // A real `beforeunload` would also reach the test runner, so the
    // listener the editor registers is called directly.
    const add = spyOn(window, 'addEventListener').and.callThrough();
    const remove = spyOn(window, 'removeEventListener').and.callThrough();
    const fixture = TestBed.createComponent(EditorComponent);
    const call = add.calls.all().find((c) => c.args[0] === 'beforeunload');
    expect(call).withContext('beforeunload listener').toBeDefined();
    const listener = call!.args[1] as (event: BeforeUnloadEvent) => void;
    const fire = () => {
      const event = { preventDefault: jasmine.createSpy('preventDefault'), returnValue: undefined as unknown };
      listener(event as unknown as BeforeUnloadEvent);
      return event.preventDefault.calls.count() > 0;
    };

    expect(fire()).toBeFalse();
    fixture.componentInstance.dirty.set(true);
    expect(fire()).toBeTrue();

    fixture.destroy();
    expect(remove).toHaveBeenCalledWith('beforeunload', listener);
  });
});
