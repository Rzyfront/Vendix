import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TemplateCardComponent } from './template-card.component';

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
});
