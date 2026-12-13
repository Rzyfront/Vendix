import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TemplateVexProposalBarComponent } from './template-vex-proposal-bar.component';

describe('TemplateVexProposalBarComponent (r9 H25)', () => {
  let fixture: ComponentFixture<TemplateVexProposalBarComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TemplateVexProposalBarComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(TemplateVexProposalBarComponent);
    fixture.componentRef.setInput('summary', 'Logo centrado');
    fixture.detectChanges();
  });

  it('anuncia solo el resumen: los botones Descartar y Aplicar quedan fuera de la región viva', () => {
    const root = fixture.nativeElement as HTMLElement;
    const live = root.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(live).toBeTruthy();
    expect(live.textContent).toContain('Logo centrado');
    expect(live.querySelector('button')).toBeNull();
    expect(root.querySelector('[data-testid="template-vex-proposal-bar"]')!.getAttribute('aria-live')).toBeNull();
  });
});
