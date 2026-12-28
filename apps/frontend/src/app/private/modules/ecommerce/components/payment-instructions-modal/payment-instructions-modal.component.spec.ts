import { TestBed } from '@angular/core/testing';
import { BankAccountOption } from '../../services/checkout.service';
import { PaymentInstructionsModalComponent } from './payment-instructions-modal.component';

/** QUI-1461: quien transfiere ve la llave Bre-B, y solo si la cuenta la tiene. */
describe('PaymentInstructionsModalComponent · llave Bre-B', () => {
  function fields(bre_b_key?: string | null): string[] {
    TestBed.configureTestingModule({ imports: [PaymentInstructionsModalComponent] }).overrideComponent(
      PaymentInstructionsModalComponent,
      { set: { template: '', imports: [] } },
    );
    const fixture = TestBed.createComponent(PaymentInstructionsModalComponent);
    const account: BankAccountOption = {
      id: 1, name: 'Tienda', bank_name: 'Nequi', account_number: '000-1', bre_b_key, image_url: null,
    };
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('accounts', [account]);
    return fixture.componentInstance.visibleFields().map((field) => `${field.label}: ${field.value}`);
  }

  it('la muestra después del número, sin reemplazarlo', () => {
    expect(fields('@mitienda').slice(-2)).toEqual(['Número de cuenta: 000-1', 'Llave Bre-B: @mitienda']);
  });

  it('sin llave, la cuenta se ve igual que antes', () => {
    expect(fields(null)).toEqual(['Banco: Nequi', 'Titular: Tienda', 'Número de cuenta: 000-1']);
  });
});
