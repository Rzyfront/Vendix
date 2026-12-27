import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { SameNitGuideComponent } from './same-nit-guide.component';

/** QUI-1451: qué falta, en orden, y qué se conserva. */
describe('SameNitGuideComponent', () => {
  function create(operating: 'STORE' | 'ORGANIZATION', fiscal: 'STORE' | 'ORGANIZATION') {
    TestBed.configureTestingModule({
      imports: [SameNitGuideComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
    const fixture = TestBed.createComponent(SameNitGuideComponent);
    fixture.componentRef.setInput('operatingScope', operating);
    fixture.componentRef.setInput('fiscalScope', fiscal);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    return {
      fixture,
      host,
      states: [1, 2, 3].map((n) =>
        host.querySelector(`[data-testid="same-nit-step-${n}"]`)?.getAttribute('data-state'),
      ),
    };
  }

  it('empieza por el modo operativo y dice que lo habilitado se conserva', () => {
    const { host, states } = create('STORE', 'STORE');
    expect(states).toEqual(['current', 'pending', 'pending']);
    expect(
      host.querySelector('a[href="/admin/settings/operating-scope?guia=mismo-nit"]'),
    ).not.toBeNull();
    expect(host.querySelector('[data-testid="same-nit-guide-warning"]')?.textContent).toContain(
      'se conservan',
    );
    expect(host.textContent).toContain('lo dejas programado para el día 1');
    expect(host.textContent).toContain('documento soporte o nómina');
  });

  it('con el operativo listo pide cambiar el modo fiscal', () => {
    const { fixture, host, states } = create('ORGANIZATION', 'STORE');
    const change = jasmine.createSpy('changeFiscalScope');
    fixture.componentInstance.changeFiscalScope.subscribe(change);
    expect(states).toEqual(['done', 'current', 'pending']);
    host.querySelector<HTMLButtonElement>('app-button button')?.click();
    expect(change).toHaveBeenCalledTimes(1);
  });

  it('después del cambio lleva a revisar lo que falte', () => {
    const { host, states } = create('ORGANIZATION', 'ORGANIZATION');
    expect(states).toEqual(['done', 'done', 'current']);
    const links = Array.from(host.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(links).toEqual([
      '/admin/invoicing/activation',
      '/admin/invoicing/establishments',
    ]);
  });
});
