import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';

import { DuplicateCustomerDialogComponent } from './duplicate-customer-dialog.component';

describe('DuplicateCustomerDialogComponent — cliente de otra tienda (QUI-1265)', () => {
  const open = (in_store?: boolean) => {
    TestBed.configureTestingModule({
      imports: [DuplicateCustomerDialogComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: {} } }),
      ],
    });
    const fixture = TestBed.createComponent(DuplicateCustomerDialogComponent);
    fixture.componentRef.setInput('existing', {
      id: 7, email: 'ana@test.co', matched_by: ['email'], in_store,
      ...(in_store ? { first_name: 'Ana' } : {}),
    });
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture;
  };
  const button = (text: string) =>
    Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes(text));

  it('ofrece «Agregar a esta tienda» en lugar de editar', () => {
    const fixture = open(false);
    let added = 0;
    fixture.componentInstance.addToStore.subscribe(() => added++);
    expect(button('Editar cliente existente')).toBeUndefined();
    expect(fixture.componentInstance.name()).toBe('Cliente de otra tienda');
    button('Agregar a esta tienda')!.click();
    expect(added).toBe(1);
  });

  it('si ya es de esta tienda, ofrece editarlo', () => {
    open(true);
    expect(button('Editar cliente existente')).toBeDefined();
    expect(button('Agregar a esta tienda')).toBeUndefined();
  });
});
