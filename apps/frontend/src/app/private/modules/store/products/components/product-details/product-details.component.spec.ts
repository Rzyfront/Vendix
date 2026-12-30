import { CUSTOM_ELEMENTS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { UomService } from '../../../inventory/services/uom.service';
import { ProductDetailsComponent } from './product-details.component';

/**
 * Como encargado del catálogo, en la ficha de un producto, quiero ver qué
 * importación lo creó (e2-11, ODD §16.5): la insignia pregunta por ESE producto.
 */
describe('ProductDetailsComponent · insignia de importación (e2-11)', () => {
  function badge(routeId: string | null, product?: { id: number }) {
    TestBed.configureTestingModule({
      imports: [ProductDetailsComponent],
      providers: [
        { provide: UomService, useValue: { getCatalog: () => of({ success: true, data: [] }) } },
        { provide: CurrencyFormatService, useValue: { format: String } },
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap(routeId ? { id: routeId } : {})) } },
      ],
    }).overrideComponent(ProductDetailsComponent, { set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] } });
    const fixture = TestBed.createComponent(ProductDetailsComponent);
    if (product) fixture.componentRef.setInput('product', product);
    fixture.detectChanges();
    const el = (fixture.nativeElement as HTMLElement).querySelector('app-import-created-badge') as HTMLElement & { entityId: unknown };
    return [el.getAttribute('entity'), el.entityId];
  }

  it('abierta por su ruta, usa el id de la URL', () => {
    expect(badge('501')).toEqual(['products', 501]);
  });

  it('con el producto recibido, usa el suyo', () => {
    expect(badge('9', { id: 501 })).toEqual(['products', 501]);
  });
});
