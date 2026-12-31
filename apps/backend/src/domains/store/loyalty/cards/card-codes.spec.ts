import { newScanCode, readScanCode } from './card-codes';

/** Como cajero, quiero que el lector distinga una tarjeta de un producto. */
describe('El código de la tarjeta (QUI-1492)', () => {
  it('reconoce el que imprime Vendix, en minúsculas o con espacios', () => {
    const code = newScanCode();
    expect(readScanCode(code)).toBe(code);
    expect(readScanCode(` ${code.toLowerCase()}\n`)).toBe(code);
  });

  it.each(['7702001234567', 'VXF-001', 'VXF123', 'VXFILOU000000000000', `${newScanCode()}1`, ''])(
    '«%s» no es una tarjeta',
    (code) => expect(readScanCode(code)).toBeNull(),
  );
});
