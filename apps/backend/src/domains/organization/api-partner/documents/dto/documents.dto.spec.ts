import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ListPartnerDocumentsQueryDto } from './documents.dto';

const errorsFor = (query: Record<string, unknown>) =>
  validateSync(plainToInstance(ListPartnerDocumentsQueryDto, query)).map(
    (e) => e.property,
  );

describe('ListPartnerDocumentsQueryDto date filters', () => {
  it('accepts real YYYY-MM-DD civil days', () => {
    expect(
      errorsFor({ date_from: '2027-12-01', date_to: '2028-02-29' }),
    ).toEqual([]);
  });

  it.each(['2026-13-45', '2026-02-30', '2027-02-29', '2026-00-10'])(
    'rejects the impossible date %s instead of querying with it',
    (date) => {
      expect(errorsFor({ date_from: date, date_to: date })).toEqual([
        'date_from',
        'date_to',
      ]);
    },
  );

  it('still rejects other formats', () => {
    expect(errorsFor({ date_from: '01/12/2027' })).toEqual(['date_from']);
  });
});
