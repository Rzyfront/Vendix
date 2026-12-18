import { DestroyRef, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { UiScaleService } from '../../../core/services/ui-scale.service';
import { SelectorComponent } from './selector.component';

/**
 * QUI-1229: el menú del selector mide 260 px a tamaño normal y crece con el
 * tamaño de la interfaz. La decisión de abrir hacia arriba usa ese alto real,
 * así abre hacia abajo solo cuando el menú cabe de verdad.
 */
describe('SelectorComponent · dirección del menú según el tamaño de la interfaz', () => {
  const destroyers: (() => void)[] = [];
  const layout = {
    onDestroy: (fn: () => void) => {
      destroyers.push(fn);
      return () => undefined;
    },
  } as unknown as DestroyRef;

  beforeEach(() =>
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] }),
  );

  afterEach(() => destroyers.splice(0).forEach((fn) => fn()));

  /** `below` px libres debajo del selector y 660 arriba. */
  function opensUpward(below = 300): boolean {
    const fixture = TestBed.createComponent(SelectorComponent);
    spyOnProperty(window, 'innerHeight').and.returnValue(1000);
    spyOn(fixture.nativeElement as HTMLElement, 'getBoundingClientRect').and.returnValue({
      top: 660,
      bottom: 1000 - below,
    } as DOMRect);
    const component = fixture.componentInstance as unknown as { shouldOpenUpward(): boolean };
    const result = component.shouldOpenUpward();
    fixture.destroy();
    return result;
  }

  it('tamaño normal: 300 px alcanzan, abre hacia abajo', () => {
    expect(opensUpward()).toBeFalse();
  });

  it('«Normal» en el panel con 230 px libres: el menú mide 260 px, abre hacia arriba', () => {
    const scale = TestBed.inject(UiScaleService);
    scale.setSaved('normal');
    scale.applyWhile(layout);
    expect(opensUpward(230)).toBeTrue();
  });

  it('«Más pequeño» en el panel con 230 px libres: el menú mide 195 px, abre hacia abajo', () => {
    const scale = TestBed.inject(UiScaleService);
    scale.setSaved('small');
    scale.applyWhile(layout);
    expect(opensUpward(230)).toBeFalse();
  });
});
