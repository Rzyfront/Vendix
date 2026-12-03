import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';

import { StoreEditModalComponent } from './store-edit-modal.component';
import { StoreListItem, StoreType } from '../../interfaces/store.interface';
import { ToastService } from '../../../../../../shared/components/index';
import { ImageUploadService } from '../../../../../../shared/services/image-upload.service';

describe('StoreEditModalComponent (QUI-1076)', () => {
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
        { provide: ImageUploadService, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined } },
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
  });

  it('envía el slug editado al guardar', () => {
    const cmp = setup(listItem());
    let emitted: { slug?: string } | undefined;
    cmp.submit.subscribe((v: { slug?: string }) => (emitted = v));

    cmp.editForm.get('slug')!.setValue('tienda-nueva');
    cmp.onSubmit();

    expect(emitted?.slug).toBe('tienda-nueva');
  });
});
