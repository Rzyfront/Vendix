import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import {
  VIEW_FOCUS_ROOT_MARGIN,
  ViewFocusDirective,
  ViewFocusObserverService,
} from './view-focus.directive';

/** IntersectionObserver simulado: guarda el callback para disparar entra/sale. */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly observed = new Set<Element>();
  disconnected = false;

  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options?: IntersectionObserverInit,
  ) {
    FakeIntersectionObserver.instances.push(this);
  }

  observe(el: Element): void {
    this.observed.add(el);
  }

  unobserve(el: Element): void {
    this.observed.delete(el);
  }

  disconnect(): void {
    this.disconnected = true;
    this.observed.clear();
  }

  fire(target: Element, isIntersecting: boolean): void {
    this.callback(
      [{ target, isIntersecting } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

@Component({
  standalone: true,
  imports: [ViewFocusDirective],
  template: `
    <article class="card a" appViewFocus></article>
    <article class="card b" appViewFocus></article>
  `,
})
class HostComponent {}

function mockMedia(matches: Record<string, boolean>): void {
  spyOn(window, 'matchMedia').and.callFake(
    (query: string) => ({ matches: !!matches[query] }) as MediaQueryList,
  );
}

describe('ViewFocusDirective (QUI-1290, píldora en el foco de pantalla en celular)', () => {
  const originalIO = window.IntersectionObserver;

  beforeEach(() => {
    FakeIntersectionObserver.instances = [];
    (window as unknown as { IntersectionObserver: unknown }).IntersectionObserver =
      FakeIntersectionObserver;
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideZonelessChangeDetection()],
    });
  });

  afterEach(() => {
    (window as unknown as { IntersectionObserver: unknown }).IntersectionObserver = originalIO;
  });

  async function render() {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    return {
      fixture,
      a: el.querySelector('.a') as HTMLElement,
      b: el.querySelector('.b') as HTMLElement,
    };
  }

  it('táctil: un solo observer para todas las tarjetas, con la franja central', async () => {
    mockMedia({ '(hover: none), (pointer: coarse)': true });
    const { a, b } = await render();

    expect(FakeIntersectionObserver.instances.length).toBe(1);
    const io = FakeIntersectionObserver.instances[0];
    expect(io.options?.rootMargin).toBe(VIEW_FOCUS_ROOT_MARGIN);
    expect(io.observed.has(a)).toBeTrue();
    expect(io.observed.has(b)).toBeTrue();
  });

  it('táctil: al entrar a la franja se expande y al salir vuelve a círculo', async () => {
    mockMedia({ '(hover: none), (pointer: coarse)': true });
    const { fixture, a, b } = await render();
    const io = FakeIntersectionObserver.instances[0];

    io.fire(a, true);
    await fixture.whenStable();
    expect(a.classList).toContain('is-view-focus');
    expect(b.classList).not.toContain('is-view-focus');

    io.fire(a, false);
    await fixture.whenStable();
    expect(a.classList).not.toContain('is-view-focus');
  });

  it('al destruir deja de observar y suelta el observer', async () => {
    mockMedia({ '(hover: none), (pointer: coarse)': true });
    const { fixture } = await render();
    const io = FakeIntersectionObserver.instances[0];
    fixture.destroy();
    expect(io.observed.size).toBe(0);
    expect(io.disconnected).toBeTrue();
  });

  it('computador (con hover): no usa el observer', async () => {
    mockMedia({ '(hover: none), (pointer: coarse)': false });
    const { a } = await render();
    expect(FakeIntersectionObserver.instances.length).toBe(0);
    expect(a.classList).not.toContain('is-view-focus');
  });

  it('táctil con movimiento reducido: sin observer (el CSS deja la píldora visible)', async () => {
    mockMedia({
      '(hover: none), (pointer: coarse)': true,
      '(prefers-reduced-motion: reduce)': true,
    });
    await render();
    expect(FakeIntersectionObserver.instances.length).toBe(0);
  });

  it('el servicio es único en la app', () => {
    expect(TestBed.inject(ViewFocusObserverService)).toBe(
      TestBed.inject(ViewFocusObserverService),
    );
  });
});
