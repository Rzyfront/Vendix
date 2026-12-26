import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BaseReportQueryDto } from './base-report-query.dto';
import { AnalyticsQueryDto } from '../../domains/store/analytics/dto/analytics-query.dto';

/**
 * QUI-1018: an inverted range (`date_from` after `date_to`) used to pass
 * validation and the reports answered 200 with every figure in $0. The base
 * DTO now rejects it so every report inherits the rule.
 */
describe('BaseReportQueryDto date range order (QUI-1018)', () => {
  const INVERTED_MESSAGE =
    'La fecha de inicio no puede ser posterior a la fecha de fin.';

  const messagesFor = async <T extends object>(
    cls: new () => T,
    input: Record<string, unknown>,
  ): Promise<string[]> => {
    const dto = plainToInstance(cls, input, { enableImplicitConversion: true });
    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return errors.flatMap((e) => Object.values(e.constraints ?? {}));
  };

  it('rejects an inverted range with the Spanish message', async () => {
    const messages = await messagesFor(BaseReportQueryDto, {
      date_from: '2026-11-30',
      date_to: '2026-11-01',
    });
    expect(messages).toEqual([INVERTED_MESSAGE]);
  });

  it('accepts the same day on both ends (one-day range)', async () => {
    const messages = await messagesFor(BaseReportQueryDto, {
      date_from: '2026-11-15',
      date_to: '2026-11-15',
    });
    expect(messages).toEqual([]);
  });

  it('accepts a valid ascending range', async () => {
    const messages = await messagesFor(BaseReportQueryDto, {
      date_from: '2026-11-01',
      date_to: '2026-11-30',
    });
    expect(messages).toEqual([]);
  });

  it('accepts a single date (only date_from or only date_to)', async () => {
    expect(
      await messagesFor(BaseReportQueryDto, { date_from: '2026-11-30' }),
    ).toEqual([]);
    expect(
      await messagesFor(BaseReportQueryDto, { date_to: '2026-11-01' }),
    ).toEqual([]);
  });

  it('compares calendar days when a datetime is sent', async () => {
    expect(
      await messagesFor(BaseReportQueryDto, {
        date_from: '2026-11-15T20:00:00Z',
        date_to: '2026-11-15',
      }),
    ).toEqual([]);
    expect(
      await messagesFor(BaseReportQueryDto, {
        date_from: '2026-11-16T00:00:00Z',
        date_to: '2026-11-15T23:59:59Z',
      }),
    ).toEqual([INVERTED_MESSAGE]);
  });

  it('rejects an inverted hour on the same day and accepts a valid one (QUI-1354)', async () => {
    expect(
      await messagesFor(BaseReportQueryDto, {
        date_from: '2026-11-15T18:00',
        date_to: '2026-11-15T08:00',
      }),
    ).toEqual([INVERTED_MESSAGE]);
    expect(
      await messagesFor(BaseReportQueryDto, {
        date_from: '2026-11-15T08:00',
        date_to: '2026-11-15T18:00',
      }),
    ).toEqual([]);
  });

  it('keeps reporting a malformed date as a format error only', async () => {
    const messages = await messagesFor(BaseReportQueryDto, {
      date_from: 'not-a-date',
      date_to: '2026-11-01',
    });
    expect(messages).not.toContain(INVERTED_MESSAGE);
    expect(messages).toHaveLength(1);
  });

  it('reports an impossible date (valid prefix) as a format error only', async () => {
    // `2026-13-45` matches the YYYY-MM-DD prefix and sorts after date_to, but
    // it is not a date: only @IsDateString speaks, never the range rule.
    const messages = await messagesFor(BaseReportQueryDto, {
      date_from: '2026-13-45',
      date_to: '2026-11-01',
    });
    expect(messages).toEqual(['date_from must be a valid ISO 8601 date string']);
  });

  describe('AnalyticsQueryDto (profit-loss endpoints)', () => {
    it('inherits the rule for date_preset=custom with an inverted range', async () => {
      const messages = await messagesFor(AnalyticsQueryDto, {
        date_preset: 'custom',
        date_from: '2026-11-30',
        date_to: '2026-11-01',
      });
      expect(messages).toEqual([INVERTED_MESSAGE]);
    });

    it('still accepts a normal preset without dates', async () => {
      expect(
        await messagesFor(AnalyticsQueryDto, { date_preset: 'thisMonth' }),
      ).toEqual([]);
    });

    it('still accepts a valid custom range', async () => {
      expect(
        await messagesFor(AnalyticsQueryDto, {
          date_preset: 'custom',
          date_from: '2026-11-01',
          date_to: '2026-11-30',
        }),
      ).toEqual([]);
    });

    it('still rejects an unknown preset', async () => {
      const messages = await messagesFor(AnalyticsQueryDto, {
        date_preset: 'bogus',
      });
      expect(messages).toHaveLength(1);
    });
  });
});
