import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';

import { StoreEditModalComponent } from './store-edit-modal.component';
import { StoreListItem, StoreType } from '../../interfaces/store.interface';
import {
  DialogService,
  ToastService,
} from '../../../../../../shared/components/index';
import { ImageUploadService } from '../../../../../../shared/services/image-upload.service';
import { OrganizationStoresService } from '../../services/organization-stores.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { of } from 'rxjs';

describe('StoreEditModalComponent (QUI-1076)', () => {
  let checkSlugAvailability: jasmine.Spy;
  let confirm: jasmine.Spy;

  beforeEach(() => {
    checkSlugAvailability = jasmine
      .createSpy('checkSlugAvailability')
      .and.returnValue(of({ available: true }));
    // QUI-1149 — la confirmación del cambio de slug: por defecto se acepta.
    confirm = jasmine.createSpy('confirm').and.returnValue(Promise.resolve(true));
  });

  function listItem(overrides: Partial<StoreListItem> = {}): StoreListItem {
    return {
      id: 7,
      name: 'Tienda Híbrida',
      slug: 'tienda-hibrida',
      store_code: null,
      created_at: '',
      updated_at: '',
      is_active: true,
      manager_user_id: null,
      organization_id: 1,
      store_type: StoreType.HYBRID,
      timezone: 'America/Bogota',
      onboarding: false,
      organizations: { id: 1, name: 'Org', slug: 'org' },
      addresses: [
        {
          id: 3,
          store_id: 7,
          address_line1: 'Calle 1 #2-3',
          address_line2: 'Apto 101',
          city: 'Bogotá',
          state_province: 'Cundinamarca',
          country_code: 'CO',
          postal_code: '110111',
          phone_number: '3001234567',
          type: 'store_physical',
          is_primary: true,
          latitude: null,
          longitude: null,
          organization_id: null,
          user_id: null,
        },
      ],
      _count: { products: 0, orders: 0, store_users: 0 },
      logo_url: 'stores/7/logo.jpg',
      ...overrides,
    };
  }

  function setup(store: StoreListItem): StoreEditModalComponent {
    TestBed.configureTestingModule({
      imports: [StoreEditModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        // El reloj simulado deja correr el render diferido del modal; sus
        // `app-input` inyectan el formato de moneda.
        {
          provide: CurrencyFormatService,
          useValue: { currencyCode: () => 'COP', currencyFormatStyle: () => 'default' },
        },
        { provide: ImageUploadService, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined } },
        {
          provide: OrganizationStoresService,
          useValue: { checkSlugAvailability },
        },
        { provide: DialogService, useValue: { confirm } },
      ],
    });
    const fixture = TestBed.createComponent(StoreEditModalComponent);
    fixture.componentRef.setInput('store', store);
    fixture.componentInstance.ngOnChanges();
    return fixture.componentInstance;
  }

  it('preloads Estado from is_active (active store)', () => {
    const cmp = setup(listItem({ is_active: true }));
    expect(cmp.editForm.get('status')?.value).toBe('active');
  });

  it('preloads Estado from is_active (inactive store)', () => {
    const cmp = setup(listItem({ is_active: false }));
    expect(cmp.editForm.get('status')?.value).toBe('inactive');
  });

  it('opens valid with the real data, without Dominio/Correo blocking save', () => {
    const cmp = setup(listItem());
    expect(cmp.editForm.get('domain')).toBeNull();
    expect(cmp.editForm.get('email')).toBeNull();
    expect(cmp.editForm.valid).toBeTrue();
    expect(cmp.editForm.get('phone')?.value).toBe('3001234567');
  });

  it('saving untouched keeps status, address and phone of the store', () => {
    const cmp = setup(listItem());
    let emitted: any;
    cmp.submit.subscribe((v: unknown) => (emitted = v));

    cmp.onSubmit();

    expect(emitted.status).toBe('active');
    expect(emitted.logoUrl).toBe('stores/7/logo.jpg');
    expect(emitted.address).toEqual({
      address_line1: 'Calle 1 #2-3',
      address_line2: 'Apto 101',
      city: 'Bogotá',
      state_province: 'Cundinamarca',
      postal_code: '110111',
      country_code: 'CO',
      phone_number: '3001234567',
    });
    expect('store_type' in emitted).toBeFalse();
    expect('settings' in emitted).toBeFalse();
    // QUI-1149 — sin cambio de slug no hay nada que confirmar.
    expect(confirm).not.toHaveBeenCalled();
  });

  it('does not let a phone be saved silently when the store has no street/city', () => {
    const cmp = setup(listItem({ addresses: [] }));
    let emitted: unknown;
    cmp.submit.subscribe((v: unknown) => (emitted = v));

    expect(cmp.editForm.valid).toBeTrue();
    cmp.editForm.get('phone')?.setValue('3009998877');

    expect(cmp.phoneNeedsAddress()).toBeTrue();
    expect(cmp.editForm.valid).toBeFalse();
    cmp.onSubmit();
    expect(emitted).toBeUndefined();

    cmp.editForm.get('address.street')?.setValue('Calle 9 #8-7');
    cmp.editForm.get('address.city')?.setValue('Cali');
    expect(cmp.phoneNeedsAddress()).toBeFalse();
    expect(cmp.editForm.valid).toBeTrue();
  });

  // QUI-1003 — editar el slug desde Organización → Tiendas → Editar.
  it('muestra el slug actual de la tienda', () => {
    const cmp = setup(listItem());
    expect(cmp.editForm.get('slug')?.value).toBe('tienda-hibrida');
  });

  it('valida el formato del slug: uno inválido no se envía', () => {
    const cmp = setup(listItem());
    const submitted: unknown[] = [];
    cmp.submit.subscribe((v: unknown) => submitted.push(v));

    for (const bad of ['Tienda Nueva', 'tienda_nueva', '-tienda', 'tienda-', '']) {
      cmp.editForm.get('slug')!.setValue(bad);
      expect(cmp.editForm.get('slug')!.invalid).withContext(bad).toBeTrue();
      cmp.onSubmit();
    }

    expect(submitted.length).toBe(0);
    expect(checkSlugAvailability).not.toHaveBeenCalled();
  });

  // QUI-1003 r2 — el slug cambiado se verifica antes de poder guardarlo.
  describe('verificación del slug (QUI-1003 r2)', () => {
    const tick = (ms: number) => jasmine.clock().tick(ms);

    beforeEach(() => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date(2026, 11, 3));
    });

    afterEach(() => jasmine.clock().uninstall());

    /** Abre el modal y deja correr su primer render, como en la app. */
    function open(store: StoreListItem): StoreEditModalComponent {
      const cmp = setup(store);
      tick(1);
      return cmp;
    }

    it('verifica el slug nuevo (excluyendo la tienda) y sólo entonces lo envía', async () => {
      const cmp = open(listItem());
      let emitted: { slug?: string } | undefined;
      cmp.submit.subscribe((v: { slug?: string }) => (emitted = v));

      cmp.editForm.get('slug')!.setValue('tienda-nueva');
      expect(cmp.slugState.pending()).toBeTrue();
      cmp.onSubmit();
      expect(emitted).toBeUndefined(); // sin verificar no se guarda

      tick(400);
      expect(checkSlugAvailability).toHaveBeenCalledOnceWith('tienda-nueva', 7);
      expect(cmp.slugState.available()).toBeTrue();

      await cmp.onSubmit();
      expect(emitted?.slug).toBe('tienda-nueva');
    });

    // QUI-1149 — cambiar el slug pide confirmación con el impacto.
    it('cambiar el slug pide confirmación con el impacto antes de enviarlo', async () => {
      const cmp = open(listItem());
      let emitted: { slug?: string; name?: string } | undefined;
      cmp.submit.subscribe((v: { slug?: string }) => (emitted = v));

      cmp.editForm.get('slug')!.setValue('tienda-nueva');
      tick(400);
      await cmp.onSubmit();

      expect(confirm).toHaveBeenCalledTimes(1);
      const [data, config] = confirm.calls.mostRecent().args;
      expect(data.message).toContain('<strong>tienda-hibrida</strong>');
      expect(data.message).toContain('<strong>tienda-nueva</strong>');
      expect(data.message).toContain('Enlaces viejos:');
      expect(data.message).toContain('App instalada:');
      expect(data.message).toContain('QR impresos:');
      expect(data.message).toContain('No hay redirección desde el slug anterior');
      expect(config).toEqual({ size: 'md' });
      expect(emitted?.slug).toBe('tienda-nueva');
    });

    it('Cancelar deja el slug igual: no envía nada y el campo vuelve al slug de la tienda', async () => {
      confirm.and.returnValue(Promise.resolve(false));
      const cmp = open(listItem());
      let emitted: unknown;
      cmp.submit.subscribe((v: unknown) => (emitted = v));

      cmp.editForm.get('name')!.setValue('Tienda Renombrada');
      cmp.editForm.get('slug')!.setValue('tienda-nueva');
      tick(400);
      await cmp.onSubmit();

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(emitted).toBeUndefined();
      expect(cmp.editForm.get('slug')!.value).toBe('tienda-hibrida');
      // El resto de lo editado se conserva en el modal, que sigue abierto.
      expect(cmp.editForm.get('name')!.value).toBe('Tienda Renombrada');
      expect(cmp.editForm.valid).toBeTrue();

      // Guardar otra vez envía lo demás, sin slug nuevo ni otra pregunta.
      await cmp.onSubmit();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect((emitted as { slug?: string; name?: string }).slug).toBe(
        'tienda-hibrida',
      );
      expect((emitted as { name?: string }).name).toBe('Tienda Renombrada');
    });

    it('slug ocupado: «No disponible» y no se envía', () => {
      checkSlugAvailability.and.returnValue(
        of({ available: false, reason: 'taken' }),
      );
      const cmp = open(listItem());
      let emitted: unknown;
      cmp.submit.subscribe((v: unknown) => (emitted = v));

      cmp.editForm.get('slug')!.setValue('tienda-sur');
      tick(400);

      expect(cmp.editForm.valid).toBeFalse();
      expect(cmp.slugState.error()).toContain('No disponible');
      cmp.onSubmit();
      expect(emitted).toBeUndefined();
    });

    it('slug viejo fuera de formato y sin cambios: no se verifica ni bloquea el guardado', () => {
      const cmp = open(listItem({ slug: 'Tienda_Hibrida' }));
      let emitted: unknown;
      cmp.submit.subscribe((v: unknown) => (emitted = v));

      cmp.editForm.get('name')!.setValue('Tienda Renombrada');
      tick(1000);

      expect(cmp.editForm.valid).toBeTrue();
      expect(checkSlugAvailability).not.toHaveBeenCalled();
      cmp.onSubmit();
      expect(emitted).toBeDefined();
    });
  });
});
