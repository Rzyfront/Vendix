import { DestroyRef, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { UI_SCALE_OPTIONS, UiScaleService } from './ui-scale.service';

/** Layout de mentira: guarda lo que se ejecuta al destruirlo. */
function fakeLayout() {
  const callbacks: (() => void)[] = [];
  const ref = {
    onDestroy: (fn: () => void) => {
      callbacks.push(fn);
      return () => undefined;
    },
  } as unknown as DestroyRef;
  return { ref, destroy: () => callbacks.forEach((fn) => fn()) };
}

describe('UiScaleService', () => {
  const root = document.documentElement;
  const attribute = () => root.getAttribute('data-ui-scale');

  function create(uiScale?: unknown): UiScaleService {
    if (uiScale !== undefined) {
      localStorage.setItem(
        'vendix_auth_state',
        JSON.stringify({
          user_settings: { config: { preferences: { ui_scale: uiScale } } },
        }),
      );
    }
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection()],
    });
    return TestBed.inject(UiScaleService);
  }

  beforeEach(() => localStorage.removeItem('vendix_auth_state'));
  afterEach(() => {
    localStorage.removeItem('vendix_auth_state');
    root.removeAttribute('data-ui-scale');
  });

  it('compacto por defecto, y solo mientras vive un panel interno', () => {
    const service = create();
    const layout = fakeLayout();
    expect(attribute()).toBeNull();
    expect(service.factor()).toBe(1);

    service.applyWhile(layout.ref);
    expect(attribute()).toBe('compact');
    expect(service.factor()).toBe(0.8);

    layout.destroy();
    expect(attribute()).toBeNull();
    expect(service.factor()).toBe(1);
  });

  it('al recargar pinta el nivel guardado desde el primer momento', () => {
    create('large').applyWhile(fakeLayout().ref);
    expect(attribute()).toBe('large');
  });

  it('un valor desconocido cae en compacto', () => {
    expect(create('gigante').level()).toBe('compact');
  });

  it('la vista previa se ve al instante y se puede cancelar', () => {
    const service = create('normal');
    service.applyWhile(fakeLayout().ref);
    service.setPreview('xlarge');
    expect(attribute()).toBe('xlarge');
    service.cancelPreview();
    expect(attribute()).toBe('normal');
  });

  it('la preferencia de la cuenta manda al iniciar sesión', () => {
    const service = create();
    service.applyWhile(fakeLayout().ref);
    service.setSaved('normal');
    expect(attribute()).toBe('normal');
    service.setSaved(undefined);
    expect(attribute()).toBe('compact');
  });

  it('los factores coinciden con la hoja de estilos', () => {
    const service = create();
    service.applyWhile(fakeLayout().ref);
    const rootPx = () => parseFloat(getComputedStyle(root).fontSize);
    service.setPreview('normal');
    const normal = rootPx();
    for (const { level, factor } of UI_SCALE_OPTIONS) {
      service.setPreview(level);
      expect(rootPx() / normal).withContext(level).toBeCloseTo(factor, 2);
    }
  });
});
