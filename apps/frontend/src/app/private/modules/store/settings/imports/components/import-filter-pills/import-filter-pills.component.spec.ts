import { TestBed } from '@angular/core/testing';

import { importRowFilters } from '../../pages/run/review/review-model';
import { importCountsFixture, importTableFixture } from '../../pages/run/review/review.testing';
import { ImportFilterPillsComponent } from './import-filter-pills.component';

describe('ImportFilterPills (u5-03a, §14.4 «Filtros»)', () => {
  const table = importTableFixture({
    counts: importCountsFixture({ total: 1240, create: 1000, skip: 235, error: 5 }),
    existing: { existing: 200, possible: 30, other_store: 5 },
  });

  it('solo salen los filtros con filas, con su conteo, y el activo se anuncia', () => {
    const fixture = TestBed.createComponent(ImportFilterPillsComponent<string>);
    fixture.componentRef.setInput('pills', importRowFilters(table));
    fixture.componentRef.setInput('active', 'existing');
    fixture.detectChanges();
    const group = fixture.nativeElement.querySelector('[role="group"]') as HTMLElement;
    expect(group.getAttribute('aria-label')).toBe('Filtrar filas');
    const pills = Array.from(group.querySelectorAll('button'));
    expect(pills.map((pill) => pill.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Todas 1.240',
      'Por corregir 5',
      'Nuevos 1.000',
      'Ya existen 200',
      'Posibles repetidos 30',
      'En otra tienda 5',
    ]);
    expect(pills.filter((pill) => pill.getAttribute('aria-pressed') === 'true').length).toBe(1);
    const chosen: string[] = [];
    fixture.componentInstance.activeChange.subscribe((id) => chosen.push(id));
    pills[4].click();
    expect(chosen).toEqual(['possible']);
  });

  it('todas las filas del mismo tipo: no hay nada que filtrar', () => {
    expect(importRowFilters(importTableFixture())).toEqual([]);
  });
});
