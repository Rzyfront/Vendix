import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import {
  StoreCreateModalComponent,
  StoreCreateModalData,
} from './store-create-modal.component';
import { OrganizationStoresService } from '../../services/organization-stores.service';

/**
 * QUI-1003 · decisión 25A de Rafael (3-dic): «Crear Tienda» no pide el slug.
 * El backend lo deriva del nombre (`slugify`, translitera tildes y ñ) y el
 * dueño lo cambia después en «Editar Tienda», con la verificación de
 * disponibilidad.
 */
describe('StoreCreateModalComponent · slug derivado del nombre (QUI-1003)', () => {
  let checkSlugAvailability: jasmine.Spy;

  function setup(): StoreCreateModalComponent {
    checkSlugAvailability = jasmine.createSpy('checkSlugAvailability');
    TestBed.configureTestingModule({
      imports: [StoreCreateModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: OrganizationStoresService,
          useValue: {
            checkSlugAvailability,
            getStoreTypeOptions: () => [],
            getTimezoneOptions: () => [],
            getCurrencyOptions: () => Promise.resolve([]),
          },
        },
      ],
    });
    // Sólo se prueba la lógica del formulario, no el render del modal.
    TestBed.overrideComponent(StoreCreateModalComponent, {
      set: { imports: [], template: '' },
    });
    const cmp = TestBed.createComponent(StoreCreateModalComponent)
      .componentInstance;
    cmp.ngOnInit();
    return cmp;
  }

  it('el formulario no tiene campo slug', () => {
    const cmp = setup();

    expect(cmp.storeForm.get('slug')).toBeNull();
  });

  it('la vista previa elige letra legible sobre cada color', () => {
    const cmp = setup();

    expect(cmp.labelOn('#29EC71', '#29EC71')).toBe('#0F172A');
    expect(cmp.labelOn('#092D20', '#092D20')).toBe('#FFFFFF');
    // Mientras se escribe un color a medias se usa el de respaldo.
    expect(cmp.labelOn('#29E', '#092D20')).toBe('#FFFFFF');
  });

  it('con sólo el nombre (con tildes) el formulario es válido y no verifica ningún slug', () => {
    const cmp = setup();

    cmp.nameControl.setValue('Droguería San José');

    expect(cmp.storeForm.valid).toBeTrue();
    expect(cmp.storeForm.pending).toBeFalse();
    expect(checkSlugAvailability).not.toHaveBeenCalled();
  });

  it('«Crear Tienda» envía el nombre y no envía slug', () => {
    const cmp = setup();
    let emitted: StoreCreateModalData | undefined;
    cmp.submit.subscribe((data) => (emitted = data));

    cmp.nameControl.setValue('Doña Juana');
    cmp.onSubmit();

    expect(emitted?.name).toBe('Doña Juana');
    expect(Object.keys(emitted ?? {})).not.toContain('slug');
  });
});
