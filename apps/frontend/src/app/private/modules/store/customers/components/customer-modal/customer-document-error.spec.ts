import { FormControl, FormGroup, Validators } from '@angular/forms';
import { findDocumentType } from '../../../../../../shared/constants/document-types';
import { PosCustomerModalComponent } from '../../../pos/components/pos-customer-modal.component';
import { CustomerModalComponent } from './customer-modal.component';

/**
 * QUI-1268 — el error del número de PPT dice el formato esperado en Clientes y
 * en el POS. Solo se ejercita `getFieldError`, con los mismos validadores que
 * arma cada modal a partir del catálogo.
 */
describe('error del número de documento', () => {
  const errorsFor = (code: string, value: string) => {
    const type = findDocumentType(code)!;
    const control = new FormControl(value, [
      Validators.pattern(type.regex),
      Validators.maxLength(type.maxLength),
    ]);
    control.markAsTouched();
    const selectedDocumentType = () => type;
    const customers = CustomerModalComponent.prototype.getFieldError.call(
      {
        form: new FormGroup({ document_number: control }),
        selectedDocumentType,
      } as unknown as CustomerModalComponent,
      'document_number',
    );
    const pos = PosCustomerModalComponent.prototype.getFieldError.call(
      {
        customerForm: new FormGroup({ documentNumber: control }),
        selectedDocumentType,
      } as unknown as PosCustomerModalComponent,
      'documentNumber',
    );
    return { customers, pos: pos ?? '' };
  };

  it('acepta números de PPT de 6 a 8 dígitos', () => {
    for (const number of ['482913', '4829137', '48291375']) {
      expect(errorsFor('PPT', number)).toEqual({ customers: '', pos: '' });
    }
  });

  it('explica el formato del PPT con letras o con más de 8 dígitos', () => {
    for (const number of ['48A9137', '482913756']) {
      const { customers, pos } = errorsFor('PPT', number);
      expect(customers).toBe(
        'Número de documento inválido para Permiso por Protección Temporal: solo números, de 1 a 8 dígitos',
      );
      expect(pos).toContain('solo números, de 1 a 8 dígitos');
    }
  });

  it('los demás tipos conservan su mensaje', () => {
    expect(errorsFor('CC', '12AB56')).toEqual({
      customers: 'Número de documento inválido para Cédula de Ciudadanía',
      pos: 'El formato del documento no es válido',
    });
    expect(errorsFor('CC', '12345678901').customers).toBe('Máximo 10 caracteres');
  });
});
