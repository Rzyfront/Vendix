import { TestBed } from '@angular/core/testing';
import { BadgeComponent, BadgeVariant } from './badge.component';

function render(variant: BadgeVariant): HTMLElement {
  const fixture = TestBed.createComponent(BadgeComponent);
  fixture.componentRef.setInput('variant', variant);
  fixture.detectChanges();
  return fixture.nativeElement.querySelector('span') as HTMLElement;
}

describe('BadgeComponent (QUI-1014)', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [BadgeComponent] });
  });

  it('neutral: en oscuro sube a gray-300 para no fundirse con la superficie de la tarjeta', () => {
    const span = render('neutral');
    expect(span.classList).toContain('bg-gray-100');
    expect(span.classList).toContain('text-gray-800');
    expect(span.classList).toContain('dark:bg-gray-300');
  });

  it('warning: sigue en la paleta amber del tema (no yellow, sin token oscuro)', () => {
    const span = render('warning');
    expect(span.classList).toContain('bg-amber-100');
    expect(span.classList).toContain('text-amber-800');
    expect(span.className).not.toContain('yellow');
  });

  it('las demás variantes no cambian en oscuro (solo neutral lleva override)', () => {
    for (const variant of ['success', 'error', 'info', 'primary'] as BadgeVariant[]) {
      expect(render(variant).className).not.toContain('dark:');
    }
  });
});
