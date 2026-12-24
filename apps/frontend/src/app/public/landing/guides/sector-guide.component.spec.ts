import { DOCUMENT } from '@angular/common';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { SectorGuideComponent } from './sector-guide.component';
import { SECTOR_GUIDES } from './sector-guides.content';

describe('SectorGuideComponent — datos estructurados de la guía', () => {
  let doc: Document;
  let data: BehaviorSubject<Record<string, unknown>>;

  function open(url: string, guideKey: string): ComponentFixture<SectorGuideComponent> {
    doc = document.implementation.createHTMLDocument('');
    Object.defineProperty(doc, 'URL', { value: url });
    data = new BehaviorSubject<Record<string, unknown>>({ guideKey });
    TestBed.configureTestingModule({
      imports: [SectorGuideComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { data, fragment: of(null), snapshot: { data: { guideKey }, fragment: null } },
        },
      ],
    });
    // Solo el componente ve el documento de prueba: así el host es el que se pide.
    TestBed.overrideComponent(SectorGuideComponent, {
      add: { providers: [{ provide: DOCUMENT, useFactory: () => doc }] },
    });
    const fixture = TestBed.createComponent(SectorGuideComponent);
    fixture.detectChanges();
    return fixture;
  }

  const blocks = () =>
    Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).map((s) =>
      JSON.parse(s.textContent ?? ''),
    );

  it('en vendix.online publica un solo Article, sin declarar el video que abre YouTube', () => {
    open('https://vendix.online/guias/cierre-de-caja', 'cierre-de-caja');
    expect(SECTOR_GUIDES['cierre-de-caja'].video).toBeDefined();
    expect(blocks().length).toBe(1);
    expect(blocks()[0]['@type']).toBe('Article');
    expect(blocks()[0].headline).toBe(SECTOR_GUIDES['cierre-de-caja'].title);
    expect(JSON.stringify(blocks()[0])).not.toContain('VideoObject');
  });

  it('al cambiar de guía reemplaza el bloque, no lo duplica', () => {
    const fixture = open('https://vendix.online/guias/cierre-de-caja', 'cierre-de-caja');
    data.next({ guideKey: 'control-de-inventario' });
    fixture.detectChanges();
    expect(blocks().map((b) => b.url)).toEqual(['https://vendix.online/guias/control-de-inventario']);
  });

  it('con el bloque del HTML prerenderizado ya puesto, queda uno', () => {
    const fixture = open('https://vendix.online/guias/cierre-de-caja', 'cierre-de-caja');
    const served = doc.getElementById('vendix-guide-jsonld')!.cloneNode(true);
    data.next({ guideKey: 'no-existe' });
    fixture.detectChanges();
    expect(blocks().length).toBe(0);
    doc.head.appendChild(served);
    data.next({ guideKey: 'cierre-de-caja' });
    fixture.detectChanges();
    expect(blocks().length).toBe(1);
  });

  it('al salir de la guía retira el bloque', () => {
    open('https://vendix.online/guias/cierre-de-caja', 'cierre-de-caja').destroy();
    expect(blocks().length).toBe(0);
  });

  it('en el dominio de una tienda no publica nada', () => {
    open('https://tienda-demo.vendix.online/guias/cierre-de-caja', 'cierre-de-caja');
    expect(blocks().length).toBe(0);
  });
});
