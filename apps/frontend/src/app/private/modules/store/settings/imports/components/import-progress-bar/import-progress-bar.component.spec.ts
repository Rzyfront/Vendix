import { TestBed } from '@angular/core/testing';

import { ImportProgressBarComponent } from './import-progress-bar.component';

describe('ImportProgressBar (u5-01, §14.4)', () => {
  const render = (inputs: Record<string, unknown>) => {
    const fixture = TestBed.createComponent(ImportProgressBarComponent);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    return fixture.nativeElement.querySelector('[role="progressbar"]') as HTMLElement;
  };

  it('expone aria-valuenow y aria-valuetext con el tiempo del servidor', () => {
    const bar = render({ percent: 58, valueText: '58 %, faltan 1 a 2 minutos' });
    expect(bar.getAttribute('aria-valuenow')).toBe('58');
    expect(bar.getAttribute('aria-valuetext')).toBe('58 %, faltan 1 a 2 minutos');
    expect(bar.className).toContain('bg-primary/10');
    expect((bar.firstElementChild as HTMLElement).style.transform).toBe('scaleX(0.58)');
  });

  it('acota valores fuera de 0..100 y sin texto dice el porcentaje', () => {
    const bar = render({ percent: 140 });
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    expect(bar.getAttribute('aria-valuetext')).toBe('100 %');
    expect(render({ percent: Number.NaN }).getAttribute('aria-valuenow')).toBe('0');
  });

  it('versión compacta para la lista de archivos', () => {
    expect(render({ percent: 10, compact: true }).className).toContain('h-1');
  });
});
