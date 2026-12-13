import { pageSaveBlocker } from './page-save-blocker';

describe('pageSaveBlocker (Guardar Cambios while flows save)', () => {
  it('waits for stale lists and for saves in flight', () => {
    expect(pageSaveBlocker(false, 0)).toBeNull();
    expect(pageSaveBlocker(true, 0)).toContain('Vuelve a cargar los avisos');
    expect(pageSaveBlocker(false, 2)).toBe(
      'Espera a que termine de guardarse el aviso que acabas de cambiar y vuelve a pulsar «Guardar Cambios».',
    );
  });
});
