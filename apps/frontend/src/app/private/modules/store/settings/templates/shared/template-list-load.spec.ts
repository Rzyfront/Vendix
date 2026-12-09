import { signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import type { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { loadTemplateList } from './template-list-load';

describe('loadTemplateList (r9 H16)', () => {
  function setup(hasData: boolean) {
    const loading = signal(false);
    const error = signal<string | null>(null);
    const toast = jasmine.createSpyObj<ToastService>('ToastService', ['error']);
    const run = (silent: boolean, request: () => Promise<unknown>) =>
      loadTemplateList({ silent, loading, error, toast, hasData: () => hasData, request, apply: () => undefined });
    return { loading, error, toast, run };
  }
  const failing = () => Promise.reject(new HttpErrorResponse({ status: 500, error: { message: 'Sin red' } }));

  it('una carga normal prende el cargando, lo apaga y limpia el error', async () => {
    const { loading, error, run } = setup(false);
    error.set('viejo');
    let during = false;
    await run(false, async () => {
      during = loading();
    });
    expect(during).toBeTrue();
    expect(loading()).toBeFalse();
    expect(error()).toBeNull();
  });

  it('un refresco silencioso que falla con datos cargados los conserva y avisa con un toast', async () => {
    const { error, toast, run } = setup(true);
    await run(true, failing);
    expect(error()).toBeNull();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.calls.mostRecent().args[0]).toContain('No pudimos actualizar la lista');
  });

  it('un refresco silencioso que falla sin nada cargado muestra el estado de error', async () => {
    const { error, toast, run } = setup(false);
    await run(true, failing);
    expect(error()).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('una carga normal que falla muestra el estado de error aunque haya datos', async () => {
    const { error, toast, loading, run } = setup(true);
    await run(false, failing);
    expect(error()).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    expect(loading()).toBeFalse();
  });

  it('un refresco silencioso que funciona limpia un error anterior', async () => {
    const { error, run } = setup(false);
    error.set('Sin red');
    await run(true, async () => undefined);
    expect(error()).toBeNull();
  });
});
