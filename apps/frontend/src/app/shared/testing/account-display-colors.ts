import { DebugElement, Predicate } from '@angular/core';
import { ComponentFixture, DeferBlockState } from '@angular/core/testing';

/** `--color-error` del tema claro, como lo devuelve `getComputedStyle`. */
export const RED = 'rgb(239, 68, 68)';

/**
 * Texto → color calculado de cada valor de una tabla o de una lista de
 * tarjetas. Mira el color real y no la clase: los estilos propios de esos
 * componentes le ganan a una clase de utilidad simple.
 */
export async function accountDisplayColors(
  fixture: ComponentFixture<unknown>,
  view: Predicate<DebugElement>,
): Promise<Record<string, string>> {
  await fixture.whenStable();
  // El cuerpo de la tabla va en un `@defer (on viewport)`.
  for (const block of await fixture.getDeferBlocks()) {
    await block.render(DeferBlockState.Complete);
  }
  await fixture.whenStable();
  const host = fixture.debugElement.query(view).nativeElement as HTMLElement;
  return Object.fromEntries(
    Array.from(host.querySelectorAll('.cell-content, .detail-value')).map((el) => [
      el.textContent!.trim(),
      getComputedStyle(el).color,
    ]),
  );
}
