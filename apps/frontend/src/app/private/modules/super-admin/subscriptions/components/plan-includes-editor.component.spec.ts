import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';

import { PlanIncludesEditorComponent } from './plan-includes-editor.component';
import { AI_WORKFLOWS_FEATURE_KEY } from '../../../../../shared/constants/plan-modules';
import type { PlanIncludedItem } from '../../../../../shared/utils/plan-features.util';

describe('PlanIncludesEditorComponent — QUI-1092 fixed AI-workflows key', () => {
  let fixture: ComponentFixture<PlanIncludesEditorComponent>;
  let emitted: PlanIncludedItem[][];

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PlanIncludesEditorComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: { domainConfig: null } } }),
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(PlanIncludesEditorComponent);
    emitted = [];
    fixture.componentInstance.valueChange.subscribe((items) => emitted.push(items));
    fixture.componentRef.setInput('initialValue', [
      { key: AI_WORKFLOWS_FEATURE_KEY, label: 'Flujos automatizados impulsados con IA', enabled: true, is_limited: false },
      { key: 'soporte-prioritario', label: 'Soporte prioritario', enabled: true, is_limited: false },
    ]);
    fixture.detectChanges();
  });

  it('renombrar la etiqueta de flujos con IA no cambia su clave', () => {
    fixture.componentInstance.onLabelChange(0, 'Automatizaciones con inteligencia artificial');
    expect(fixture.componentInstance.rows()[0].key).toBe(AI_WORKFLOWS_FEATURE_KEY);
    const last = emitted[emitted.length - 1];
    expect(last[0].key).toBe(AI_WORKFLOWS_FEATURE_KEY);
    expect(last[0].label).toBe('Automatizaciones con inteligencia artificial');
  });

  it('las demás claves derivadas siguen la etiqueta como antes', () => {
    fixture.componentInstance.onLabelChange(1, 'Soporte 24/7');
    expect(fixture.componentInstance.rows()[1].key).not.toBe('soporte-prioritario');
    expect(fixture.componentInstance.rows()[1].key).toContain('soporte');
  });
});
