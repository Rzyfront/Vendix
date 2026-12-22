import { EnvironmentInjector, createEnvironmentInjector, runInInjectionContext } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { trackKeyboardModality } from './keyboard-modality.util';

describe('trackKeyboardModality (QUI-1340)', () => {
  const marked = () => document.documentElement.hasAttribute('data-ui-keyboard');
  const press = (key: string) => document.dispatchEvent(new KeyboardEvent('keydown', { key }));
  let injector: EnvironmentInjector;

  beforeEach(() => {
    injector = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    runInInjectionContext(injector, () => trackKeyboardModality());
  });

  it('marca al navegar con Tab, no al escribir, y se quita al usar el mouse', () => {
    press('a');
    expect(marked()).toBeFalse();
    press('Tab');
    expect(marked()).toBeTrue();
    document.dispatchEvent(new Event('pointerdown'));
    expect(marked()).toBeFalse();
    injector.destroy();
  });

  it('al destruirse limpia la marca y deja de escuchar', () => {
    press('Tab');
    injector.destroy();
    expect(marked()).toBeFalse();
    press('Tab');
    expect(marked()).toBeFalse();
  });
});
