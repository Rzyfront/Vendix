import { refundEventInterestText, refundInterestText } from './refund-interest.util';

describe('refundInterestText (QUI-1398)', () => {
  const format = (value: number) => `$${value}`;

  it('dice qué se decidió con los intereses', () => {
    expect(refundInterestText({ interest_forgiven: '60000.00', interest_refund: 40000 }, format))
      .toBe('Intereses: $60000 quitados, $40000 devueltos');
    expect(refundEventInterestText({ interest: { kept_owed: 5, kept_paid: 7 } }, format))
      .toBe('Intereses: $5 los sigue debiendo, $7 los conserva la tienda');
  });

  it('sin intereses no dice nada', () => {
    expect(refundInterestText({ interest_refund: 0 }, format)).toBeNull();
    expect(refundEventInterestText({ refund_id: 1 }, format)).toBeNull();
    expect(refundEventInterestText(null, format)).toBeNull();
  });
});
