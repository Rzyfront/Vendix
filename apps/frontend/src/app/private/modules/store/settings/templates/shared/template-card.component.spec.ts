import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TemplateCardComponent } from './template-card.component';

/** Every class attribute under the root, joined (SVG-safe). */
function allClasses(root: HTMLElement): string {
  return Array.from(root.querySelectorAll('[class]'))
    .map((el) => el.getAttribute('class'))
    .join(' ');
}

describe('TemplateCardComponent (QUI-1199 r1 H26)', () => {
  let fixture: ComponentFixture<TemplateCardComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [TemplateCardComponent] }).compileComponents();
    fixture = TestBed.createComponent(TemplateCardComponent);
    fixture.componentRef.setInput('cardId', 'email-5');
    fixture.componentRef.setInput('title', 'Navidad');
    fixture.componentRef.setInput('menuActions', [{ id: 'duplicate', label: 'Duplicar', icon: 'copy' }]);
    fixture.detectChanges();
  });

  it('the actions trigger is a real button named after the template (no aria-label on a span)', () => {
    const root = fixture.nativeElement as HTMLElement;
    const trigger = root.querySelector('app-dropdown button') as HTMLButtonElement;
    expect(trigger.type).toBe('button');
    expect(trigger.textContent).toContain('Más acciones de Navidad');
    expect(root.querySelector('[aria-label="Más acciones de Navidad"]')).toBeNull();
  });

  it('H27 · stays flat at rest and uses only Soft UI scale classes', () => {
    const card = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="template-card-email-5"]') as HTMLElement;
    const classes = card.className.split(/\s+/);
    expect(classes).not.toContain('shadow-sm');
    expect(classes).toContain('hover:shadow-sm');
    expect(allClasses(fixture.nativeElement as HTMLElement)).not.toMatch(/text-\[11px\]|\/40/);
  });

  it('choosing a menu option closes the menu and leaves the focus on its trigger, so a modal it opens gives it back', async () => {
    const root = fixture.nativeElement as HTMLElement;
    document.body.appendChild(root);
    const emitted: string[] = [];
    fixture.componentInstance.actionClicked.subscribe((id) => emitted.push(id));
    const trigger = root.querySelector('app-dropdown button') as HTMLButtonElement;
    trigger.click();
    fixture.detectChanges();
    await fixture.whenStable();
    (root.querySelector('[data-testid="template-action-duplicate"]') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(emitted).toEqual(['duplicate']);
    expect(root.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    root.remove();
  });
});
