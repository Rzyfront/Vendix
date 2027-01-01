import { TestBed } from '@angular/core/testing';

import { IMPORT_VEX_POSES, ImportVexComponent, type ImportVexPose } from './import-vex.component';

describe('ImportVex (u5-53)', () => {
  it('es decorativo: lo salta el lector de pantalla y reserva su espacio en cada pose', () => {
    const fixture = TestBed.createComponent(ImportVexComponent);
    for (const pose of Object.keys(IMPORT_VEX_POSES) as ImportVexPose[]) {
      fixture.componentRef.setInput('pose', pose);
      fixture.detectChanges();
      const host = fixture.nativeElement as HTMLElement;
      const img = host.querySelector('img')!;
      expect(host.getAttribute('aria-hidden')).toBe('true');
      expect(img.alt).toBe('');
      expect(img.getAttribute('src')).toMatch(/^assets\/vex\/.+\.webp$/);
      expect(Number(img.getAttribute('height'))).withContext(pose).toBeGreaterThan(0);
    }
  });

  it('solo se mueve si la persona no pidió menos movimiento, y se puede dejar quieto', () => {
    const fixture = TestBed.createComponent(ImportVexComponent);
    fixture.componentRef.setInput('pose', 'working');
    fixture.detectChanges();
    const img = (fixture.nativeElement as HTMLElement).querySelector('img')!;
    expect(img.classList).toContain('vex-float');
    const moves = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .filter((rule) => rule.cssText.includes('vex-float'));
    expect(moves.length).toBeGreaterThan(0);
    for (const rule of moves) {
      if (rule instanceof CSSKeyframesRule) continue;
      expect((rule as CSSMediaRule).conditionText).toContain('prefers-reduced-motion: no-preference');
    }
    fixture.componentRef.setInput('animated', false);
    fixture.detectChanges();
    expect(img.classList).not.toContain('vex-float');
  });
});
