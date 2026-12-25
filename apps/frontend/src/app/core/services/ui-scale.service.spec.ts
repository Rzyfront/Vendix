import { DestroyRef, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  UI_SCALE_OPTIONS,
  UiScaleService,
  normalizeUiScale,
  stepUiScale,
} from './ui-scale.service';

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
    create('medium').applyWhile(fakeLayout().ref);
    expect(attribute()).toBe('medium');
  });

  it('un valor desconocido cae en compacto', () => {
    expect(create('gigante').level()).toBe('compact');
  });

  it('cinco niveles suaves, de menor a mayor: 75, 80, 90, 100 y 110 %', () => {
    expect(UI_SCALE_OPTIONS.map(({ level, label, factor }) => [level, label, factor])).toEqual([
      ['small', 'Más pequeño', 0.75],
      ['compact', 'Compacto', 0.8],
      ['medium', 'Mediano', 0.9],
      ['normal', 'Normal', 1],
      ['large', 'Grande', 1.1],
    ]);
  });

  it('«Muy grande» guardado antes pasa a «Grande»; «Grande» se conserva', () => {
    expect(normalizeUiScale('xlarge')).toBe('large');
    expect(normalizeUiScale('large')).toBe('large');
    for (const { level } of UI_SCALE_OPTIONS) expect(normalizeUiScale(level)).toBe(level);
    expect(normalizeUiScale(undefined)).toBe('compact');
    expect(normalizeUiScale(1.15)).toBe('compact');
    // Al recargar con la sesión guardada también se convierte.
    const service = create('xlarge');
    service.applyWhile(fakeLayout().ref);
    expect(attribute()).toBe('large');
    expect(service.factor()).toBe(1.1);
  });

  it('− / + recorren los niveles y se detienen en «Más pequeño» y en «Grande»', () => {
    expect(stepUiScale('compact', -1)).toBe('small');
    expect(stepUiScale('small', -1)).toBeNull();
    expect(stepUiScale('small', 1)).toBe('compact');
    expect(stepUiScale('compact', 1)).toBe('medium');
    expect(stepUiScale('medium', 1)).toBe('normal');
    expect(stepUiScale('normal', 1)).toBe('large');
    expect(stepUiScale('large', 1)).toBeNull();
    expect(stepUiScale('large', -1)).toBe('normal');
  });

  it('la vista previa se ve al instante y se puede cancelar', () => {
    const service = create('normal');
    service.applyWhile(fakeLayout().ref);
    service.setPreview('small');
    expect(attribute()).toBe('small');
    service.cancelPreview();
    expect(attribute()).toBe('normal');
  });

  it('un nivel pendiente sigue en pantalla hasta que la cuenta lo confirma', () => {
    const service = create('compact');
    service.applyWhile(fakeLayout().ref);
    service.setPending('normal');
    // Llega tarde un guardado anterior: no borra lo elegido.
    service.setSaved('medium');
    expect(attribute()).toBe('normal');
    service.setSaved('normal');
    expect(attribute()).toBe('normal');
    // Confirmado: el siguiente guardado ya manda.
    service.setSaved('large');
    expect(attribute()).toBe('large');
    // Un fallo descarta lo pendiente y vuelve a lo guardado.
    service.setPending('small');
    service.cancelPreview();
    expect(attribute()).toBe('large');
    service.setSaved('medium');
    expect(attribute()).toBe('medium');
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
