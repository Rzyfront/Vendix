import { Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormControl } from '@angular/forms';
import { Observable, of, throwError } from 'rxjs';

import {
  STORE_SLUG_INVALID_MESSAGE,
  STORE_SLUG_TAKEN_MESSAGE,
  STORE_SLUG_UNVERIFIED_MESSAGE,
  StoreSlugAvailability,
  createStoreSlugFieldState,
  storeSlugAvailabilityValidator,
  storeSlugStatusOf,
} from './store-slug-availability.validator';
import { generateStoreSlug, storeSlugFormatValidator } from './store-slug.util';

/**
 * QUI-1003 r2 — el slug de la tienda se verifica antes de guardarlo (decisión
 * de Rafael, 3-dic): disponible o no, con formato válido, y sin bloquear por un
 * slug viejo que el usuario no tocó.
 */
describe('store slug validators (QUI-1003 r2)', () => {
  // The app is zoneless (no zone-testing), so fakeAsync is unavailable: drive
  // rxjs' timer() with the jasmine mock clock instead.
  const tick = (ms: number) => jasmine.clock().tick(ms);

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 3));
  });

  afterEach(() => jasmine.clock().uninstall());

  function setup(
    response: Observable<StoreSlugAvailability> = of({ available: true }),
    original: string | null = null,
  ) {
    const check = jasmine.createSpy('check').and.returnValue(response);
    const control = new FormControl('', {
      nonNullable: true,
      validators: storeSlugFormatValidator(() => original),
      asyncValidators: storeSlugAvailabilityValidator(check, {
        originalValue: () => original,
      }),
    });
    return { check, control };
  }

  it('checks after the 400 ms debounce, once, and accepts a free slug', () => {
    const { check, control } = setup();

    control.setValue('tienda-norte');
    tick(399);
    expect(check).not.toHaveBeenCalled();
    expect(control.pending).toBeTrue();
    expect(storeSlugStatusOf(control)).toBe('pending');

    tick(1);
    expect(check).toHaveBeenCalledOnceWith('tienda-norte');
    expect(control.valid).toBeTrue();
    expect(storeSlugStatusOf(control)).toBe('valid');
  });

  it('a taken slug is invalid with slugTaken', () => {
    const { control } = setup(of({ available: false, reason: 'taken' }));

    control.setValue('tienda-sur');
    tick(400);

    expect(control.errors).toEqual({ slugTaken: true });
    expect(storeSlugStatusOf(control)).toBe('invalid');
  });

  it('a slug the backend rejects as invalid is invalid with slugInvalid', () => {
    const { control } = setup(of({ available: false, reason: 'invalid' }));

    control.setValue('tienda-sur');
    tick(400);

    expect(control.errors).toEqual({ slugInvalid: true });
  });

  it('a failed check blocks the save: a slug that was not verified is invalid', () => {
    const { control } = setup(throwError(() => new Error('network')));

    control.setValue('tienda-sur');
    tick(400);

    expect(control.errors).toEqual({ slugUnverified: true });
    expect(storeSlugStatusOf(control)).toBe('invalid');
  });

  it('a bad format fails right away, without calling the API', () => {
    const { check, control } = setup();

    for (const bad of ['Tienda Sur', 'tienda_sur', '-sur', 'sur-', 'a']) {
      control.setValue(bad);
      tick(1000);
      expect(control.errors).withContext(bad).toEqual({ slugFormat: true });
    }
    control.setValue('');
    expect(control.errors).toEqual({ required: true });
    expect(check).not.toHaveBeenCalled();
  });

  it('the unchanged slug is valid without a request, even an old one out of format', () => {
    for (const original of ['tienda-vieja', 'Tienda_Vieja']) {
      const { check, control } = setup(of({ available: true }), original);

      control.setValue(original);
      tick(1000);

      expect(control.valid).withContext(original).toBeTrue();
      expect(check).not.toHaveBeenCalled();
    }
  });

  it('changing the old out-of-format slug validates the new value', () => {
    const { control } = setup(of({ available: true }), 'Tienda_Vieja');

    control.setValue('tienda_vieja');
    expect(control.errors).toEqual({ slugFormat: true });
  });

  it('field state: «Verificando…» while pending, «Disponible» when free, message when taken', () => {
    const taken = { value: false };
    const check = jasmine
      .createSpy('check')
      .and.callFake(() =>
        of<StoreSlugAvailability>(
          taken.value ? { available: false, reason: 'taken' } : { available: true },
        ),
      );
    const control = new FormControl('tienda-vieja', {
      nonNullable: true,
      validators: storeSlugFormatValidator(() => 'tienda-vieja'),
      asyncValidators: storeSlugAvailabilityValidator(check, {
        originalValue: () => 'tienda-vieja',
      }),
    });
    const state = createStoreSlugFieldState(
      control,
      () => 'tienda-vieja',
      TestBed.inject(Injector),
    );

    expect(state.available()).toBeFalse(); // unchanged slug: nothing to announce
    expect(state.error()).toBeNull();

    control.setValue('tienda-nueva');
    expect(state.pending()).toBeTrue();
    tick(400);
    expect(state.pending()).toBeFalse();
    expect(state.available()).toBeTrue();

    taken.value = true;
    control.setValue('tienda-sur');
    tick(400);
    expect(state.available()).toBeFalse();
    expect(state.error()).toBe(STORE_SLUG_TAKEN_MESSAGE);

    control.setValue('Tienda Sur');
    expect(state.error()).toBe(STORE_SLUG_INVALID_MESSAGE);
  });

  it('field state: an unverified slug says it could not be verified', () => {
    const control = new FormControl('', {
      nonNullable: true,
      asyncValidators: storeSlugAvailabilityValidator(() =>
        throwError(() => new Error('down')),
      ),
    });
    const state = createStoreSlugFieldState(
      control,
      () => null,
      TestBed.inject(Injector),
    );

    control.setValue('tienda-nueva');
    tick(400);

    expect(state.error()).toBe(STORE_SLUG_UNVERIFIED_MESSAGE);
  });

  it('generateStoreSlug transliterates accents like the backend slugify', () => {
    expect(generateStoreSlug('Café Ñandú  Centro')).toBe('cafe-nandu-centro');
  });
});
