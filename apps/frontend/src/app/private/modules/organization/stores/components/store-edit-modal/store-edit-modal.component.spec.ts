import { TestBed } from '@angular/core/testing';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ImageUploadService } from '../../../../../../shared/services/image-upload.service';
import { StoreListItem } from '../../interfaces/store.interface';
import { StoreEditModalComponent } from './store-edit-modal.component';

/**
 * QUI-1003 — editar el slug desde Organización → Tiendas → Editar. El modal
 * muestra el slug actual, valida el mismo formato que al crear la tienda y lo
 * envía al guardar.
 */
describe('StoreEditModalComponent · slug (QUI-1003)', () => {
  const store = {
    id: 7,
    name: 'Tienda Vieja',
    slug: 'tienda-vieja',
    domain: 'tienda-vieja',
    email: 'tienda@example.com',
    phone: '',
    description: '',
    addresses: [],
    is_active: true,
    status: 'active',
  } as unknown as StoreListItem;

  function build() {
    TestBed.configureTestingModule({
      imports: [StoreEditModalComponent],
      providers: [
        { provide: CurrencyFormatService, useValue: { currencyCode: () => 'COP' } },
        { provide: ImageUploadService, useValue: {} },
        { provide: ToastService, useValue: { error: () => {}, success: () => {} } },
      ],
    });
    const fixture = TestBed.createComponent(StoreEditModalComponent);
    fixture.componentRef.setInput('store', store);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    const submitted: any[] = [];
    fixture.componentInstance.submit.subscribe((v) => submitted.push(v));
    return { fixture, component: fixture.componentInstance, submitted };
  }

  afterEach(() => {
    document
      .querySelectorAll('app-modal, .modal-backdrop')
      .forEach((node) => node.remove());
  });

  it('muestra el campo slug con el slug actual de la tienda', async () => {
    const { fixture, component } = build();
    await fixture.whenStable();

    expect(component.editForm.get('slug')?.value).toBe('tienda-vieja');
    const input =
      (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
        'input[placeholder="tienda-central"]',
      ) ??
      document.querySelector<HTMLInputElement>(
        'input[placeholder="tienda-central"]',
      );
    expect(input).not.toBeNull();
    expect(input!.value).toBe('tienda-vieja');
  });

  it('valida el formato del slug: uno inválido no se envía', () => {
    const { component, submitted } = build();

    for (const bad of ['Tienda Nueva', 'tienda_nueva', '-tienda', 'tienda-', '']) {
      component.editForm.get('slug')!.setValue(bad);
      expect(component.editForm.get('slug')!.invalid)
        .withContext(bad)
        .toBeTrue();
      component.onSubmit();
    }

    expect(submitted.length).toBe(0);
  });

  it('envía el slug editado al guardar', () => {
    const { component, submitted } = build();

    component.editForm.get('slug')!.setValue('tienda-nueva');
    component.onSubmit();

    expect(submitted.length).toBe(1);
    expect(submitted[0].slug).toBe('tienda-nueva');
  });
});
