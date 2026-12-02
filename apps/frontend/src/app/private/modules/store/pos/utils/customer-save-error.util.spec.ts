import { HttpErrorResponse } from '@angular/common/http';

import { resolveCustomerSaveError } from './customer-save-error.util';

describe('resolveCustomerSaveError — cliente existente del 409 (QUI-461b)', () => {
  const conflict = (details: Record<string, unknown>) =>
    new HttpErrorResponse({
      status: 409,
      error: { statusCode: 409, error_code: 'SYS_CONFLICT_001', message: 'Duplicado', details },
    });

  it('id válido: lo expone con el nombre del snapshot', () => {
    const r = resolveCustomerSaveError(
      conflict({
        kind: 'email',
        existing_customer_id: 7,
        existing_customer: { id: 7, first_name: 'Ana', last_name: 'Pérez' },
      }),
    );
    expect(r.existingCustomerId).toBe(7);
    expect(r.existingCustomerName).toBe('Ana Pérez');
    expect(r.duplicateField).toBe('email');
  });

  it('sin existing_customer_id usa el id del snapshot', () => {
    const r = resolveCustomerSaveError(conflict({ kind: 'email', existing_customer: { id: 9 } }));
    expect(r.existingCustomerId).toBe(9);
  });

  for (const bad of [1.5, 0, -3, '7', null]) {
    it(`id ${JSON.stringify(bad)} → null`, () => {
      const r = resolveCustomerSaveError(
        conflict({ kind: 'email', existing_customer_id: bad, existing_customer: { id: bad } }),
      );
      expect(r.existingCustomerId).toBeNull();
    });
  }

  it('in_store true / false / ausente', () => {
    const inStore = (value: unknown) =>
      resolveCustomerSaveError(
        conflict({
          kind: 'document',
          existing_customer_id: 7,
          existing_customer: value === undefined ? { id: 7 } : { id: 7, in_store: value },
        }),
      ).inStore;
    expect(inStore(true)).toBeTrue();
    expect(inStore(false)).toBeFalse();
    expect(inStore(undefined)).toBeNull();
  });

  it('errores que no son 409: todo null', () => {
    const r = resolveCustomerSaveError(
      new HttpErrorResponse({
        status: 500,
        error: { details: { existing_customer_id: 7, existing_customer: { id: 7, in_store: true } } },
      }),
    );
    expect(r.duplicateField).toBeNull();
    expect(r.existingCustomerName).toBeNull();
    expect(r.existingCustomerId).toBeNull();
    expect(r.inStore).toBeNull();
  });
});
