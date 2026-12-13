import { ParsePrintFormatTypePipe } from './parse-print-format-type.pipe';
import { PRINT_FORMAT_TYPES } from '../enums/print-format.enum';
import { VendixHttpException } from 'src/common/errors';

// QUI-1199 E-P13: un `:formatType` desconocido llegaba a Prisma y respondía 500.
describe('ParsePrintFormatTypePipe (E-P13)', () => {
  const pipe = new ParsePrintFormatTypePipe();

  it.each(PRINT_FORMAT_TYPES)('deja pasar el formato válido %s', (formatType) => {
    expect(pipe.transform(formatType)).toBe(formatType);
  });

  it('rechaza un formato desconocido con 404 PRINT_FORMAT_NOT_FOUND_001', () => {
    let thrown: unknown;
    try {
      pipe.transform('ticket_inventado');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(VendixHttpException);
    expect(thrown).toMatchObject({ errorCode: 'PRINT_FORMAT_NOT_FOUND_001' });
    expect((thrown as VendixHttpException).getStatus()).toBe(404);
  });

  it('deja pasar undefined para el filtro opcional por query', () => {
    expect(pipe.transform(undefined)).toBeUndefined();
    expect(pipe.transform('')).toBeUndefined();
  });
});
