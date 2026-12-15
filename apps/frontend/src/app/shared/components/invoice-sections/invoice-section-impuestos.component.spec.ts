import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';

import { InvoiceSectionImpuestosComponent } from './invoice-section-impuestos.component';

/**
 * H2 — el aviso de catálogo vacío enlaza a «Finanzas → Impuestos de venta»
 * solo en los paneles donde esa ruta existe. Super-admin pasa `null` y ve el
 * nombre del módulo como texto, sin un enlace que abra una ruta inexistente.
 */
describe('InvoiceSectionImpuestosComponent — enlace al catálogo de impuestos', () => {
  let fixture: ComponentFixture<InvoiceSectionImpuestosComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [InvoiceSectionImpuestosComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    }).compileComponents();

    fixture = TestBed.createComponent(InvoiceSectionImpuestosComponent);
    fixture.componentRef.setInput('context', 'invoice');
    fixture.componentRef.setInput('availableTaxesCount', 0);
  });

  function warning(): HTMLElement {
    const el = (fixture.nativeElement as HTMLElement).querySelector('p.text-warning');
    expect(el).withContext('aviso de catálogo vacío').not.toBeNull();
    return el as HTMLElement;
  }

  it('por defecto enlaza a /admin/taxes', async () => {
    fixture.detectChanges();
    await fixture.whenStable();

    const link = warning().querySelector('a');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toMatch(/\/admin\/taxes$/);
    expect(link?.textContent).toContain('Finanzas → Impuestos de venta');
  });

  it('con taxCatalogRoute null no hay enlace y sí el nombre del módulo', async () => {
    fixture.componentRef.setInput('taxCatalogRoute', null);
    fixture.detectChanges();
    await fixture.whenStable();

    const p = warning();
    expect(p.querySelector('a')).toBeNull();
    expect(p.textContent).toContain('Finanzas → Impuestos de venta');
  });
});
