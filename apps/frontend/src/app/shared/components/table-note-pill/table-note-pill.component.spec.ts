import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TableNotePillComponent } from './table-note-pill.component';

/** QUI-898 — la nota informal de la mesa en cocina: píldora corta + tooltip. */
describe('TableNotePillComponent', () => {
  function render(note: string | null): HTMLElement {
    TestBed.configureTestingModule({
      imports: [TableNotePillComponent],
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(TableNotePillComponent);
    fixture.componentRef.setInput('note', note);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('muestra una píldora corta y el texto completo en el tooltip', () => {
    const full = 'Cumpleaños de la abuela: sacar el postre con una vela al final';
    const el = render(`  ${full}  `);
    const pill = el.querySelector('[data-testid="table-note-pill"]') as HTMLElement;
    expect(pill).toBeTruthy();
    expect(pill.textContent).toContain('Mesa: Cumpleaños de la abuela…');
    expect(pill.textContent).not.toContain('sacar el postre');
    expect(pill.getAttribute('aria-label')).toBe(`Nota de la mesa: ${full}`);
    // El tooltip se monta en <body> para no quedar recortado por la tarjeta.
    const tooltips = Array.from(document.querySelectorAll('[role="tooltip"]'));
    expect(tooltips.some((t) => t.textContent?.includes(`Nota de la mesa: ${full}`))).toBeTrue();
  });

  it('una nota corta se ve completa, sin puntos suspensivos', () => {
    const pill = render('Ventana').querySelector('[data-testid="table-note-pill"]');
    expect(pill?.textContent).toContain('Mesa: Ventana');
    expect(pill?.textContent).not.toContain('…');
  });

  it('nota vacía o solo espacios: no pinta nada', () => {
    expect(render('   ').querySelector('[data-testid="table-note-pill"]')).toBeNull();
    TestBed.resetTestingModule();
    expect(render(null).querySelector('[data-testid="table-note-pill"]')).toBeNull();
  });

  it('el toque en la píldora no se propaga a la tarjeta que la contiene', () => {
    const el = render('Ventana');
    const host = document.createElement('div');
    const onHostClick = jasmine.createSpy('hostClick');
    host.addEventListener('click', onHostClick);
    host.appendChild(el);
    (el.querySelector('[data-testid="table-note-pill"]') as HTMLElement).click();
    expect(onHostClick).not.toHaveBeenCalled();
  });
});
