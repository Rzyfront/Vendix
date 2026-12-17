import { DestroyRef, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { UiScaleService } from '../../../core/services/ui-scale.service';
import { SelectorComponent } from './selector.component';

/**
 * QUI-1229: el menú del selector mide 260 px a tamaño normal y crece con el
 * tamaño de la interfaz. La decisión de abrir hacia arriba usa ese alto real,
 * así en «Muy grande» no abre hacia abajo para quedar cortado.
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

  function opensUpward(): boolean {
    const fixture = TestBed.createComponent(SelectorComponent);
    spyOnProperty(window, 'innerHeight').and.returnValue(1000);
    // 300 px libres debajo y 660 arriba.
    spyOn(fixture.nativeElement as HTMLElement, 'getBoundingClientRect').and.returnValue({
      top: 660,
      bottom: 700,
    } as DOMRect);
    const component = fixture.componentInstance as unknown as { shouldOpenUpward(): boolean };
    const result = component.shouldOpenUpward();
    fixture.destroy();
    return result;
  }

  it('tamaño normal: 300 px alcanzan, abre hacia abajo', () => {
    expect(opensUpward()).toBeFalse();
  });

  it('«Muy grande» en el panel: el menú mide 338 px, abre hacia arriba', () => {
    const scale = TestBed.inject(UiScaleService);
    scale.setSaved('xlarge');
    scale.applyWhile(layout);
    expect(opensUpward()).toBeTrue();
  });
});
