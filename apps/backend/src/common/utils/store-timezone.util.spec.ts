import {
  DEFAULT_STORE_TIMEZONE,
  assertSafeTimezone,
  resolveStoreTimezone,
  resolveOrganizationTimezone,
  resolveLocalDateRange,
  resolveLocalDateOnlyRange,
  resolveOrganizationTimezoneOrDefault,
  localInstantFilter,
  dateOnlyFilter,
  fiscalDayFilter,
  isInvertedRange,
  localPeriodKey,
  enumerateLocalPeriodKeys,
  localPeriodSql,
  zonedWallClockToUtc,
  localOffsetString,
  localDateString,
  dateOnlyString,
  daysBetweenDateStrings,
  localTimeString,
  fiscalIssueDate,
  fiscalIssueTime,
  mixedDateFilter,
} from './store-timezone.util';

const BOGOTA = 'America/Bogota'; // UTC-5, no DST

describe('store-timezone.util', () => {
  describe('assertSafeTimezone', () => {
    it('accepts a valid IANA timezone', () => {
      expect(assertSafeTimezone('America/Bogota')).toBe('America/Bogota');
      expect(assertSafeTimezone('Europe/Madrid')).toBe('Europe/Madrid');
      expect(assertSafeTimezone('Etc/GMT+5')).toBe('Etc/GMT+5');
    });

    it('falls back to DEFAULT for an injection attempt', () => {
      expect(assertSafeTimezone("'; DROP")).toBe(DEFAULT_STORE_TIMEZONE);
      expect(assertSafeTimezone('America/Bogota; SELECT 1')).toBe(
        DEFAULT_STORE_TIMEZONE,
      );
    });

    it('falls back to DEFAULT for undefined / null / empty', () => {
      expect(assertSafeTimezone(undefined)).toBe(DEFAULT_STORE_TIMEZONE);
      expect(assertSafeTimezone(null)).toBe(DEFAULT_STORE_TIMEZONE);
      expect(assertSafeTimezone('')).toBe(DEFAULT_STORE_TIMEZONE);
    });

    it('DEFAULT is America/Bogota', () => {
      expect(DEFAULT_STORE_TIMEZONE).toBe('America/Bogota');
    });
  });

  describe('resolveStoreTimezone', () => {
    it('reads the store_settings JSON mirror when the column is absent', async () => {
      const prisma = {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: { general: { timezone: 'America/New_York' } },
            stores: { timezone: null },
          }),
        },
      } as any;
      await expect(resolveStoreTimezone(prisma, 10)).resolves.toBe(
        'America/New_York',
      );
      // Fetches column + JSON in a single query via the store_settings->stores relation.
      expect(prisma.store_settings.findFirst).toHaveBeenCalledWith({
        where: { store_id: 10 },
        select: { settings: true, stores: { select: { timezone: true } } },
      });
    });

    // (a) COLUMN-FIRST: stores.timezone wins even when the JSON still holds the
    // seeded default — closes the silent bug.
    it('prefers stores.timezone over a JSON left on the default', async () => {
      const prisma = {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: { general: { timezone: 'America/Bogota' } }, // seeded default
            stores: { timezone: 'America/Mexico_City' },
          }),
        },
      } as any;
      await expect(resolveStoreTimezone(prisma, 10)).resolves.toBe(
        'America/Mexico_City',
      );
    });

    it('prefers stores.timezone when the JSON timezone is absent entirely', async () => {
      const prisma = {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: null,
            stores: { timezone: 'America/Mexico_City' },
          }),
        },
      } as any;
      await expect(resolveStoreTimezone(prisma, 10)).resolves.toBe(
        'America/Mexico_City',
      );
    });

    // (b) No column, JSON present → JSON.
    it('falls through to the JSON when stores.timezone is null/empty', async () => {
      const nullColumn = {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: { general: { timezone: 'America/Lima' } },
            stores: { timezone: null },
          }),
        },
      } as any;
      await expect(resolveStoreTimezone(nullColumn, 1)).resolves.toBe(
        'America/Lima',
      );

      const emptyColumn = {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: { general: { timezone: 'America/Lima' } },
            stores: { timezone: '   ' }, // whitespace-only is not a valid IANA id
          }),
        },
      } as any;
      await expect(resolveStoreTimezone(emptyColumn, 1)).resolves.toBe(
        'America/Lima',
      );
    });

    // (c) Nothing configured → DEFAULT (America/Bogota).
    it('falls back to DEFAULT when neither column nor JSON is set', async () => {
      const nothing = {
        store_settings: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ settings: null, stores: { timezone: null } }),
        },
      } as any;
      await expect(resolveStoreTimezone(nothing, 1)).resolves.toBe(
        DEFAULT_STORE_TIMEZONE,
      );
    });

    it('falls back to DEFAULT when the row is missing entirely', async () => {
      const missing = {
        store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      } as any;
      await expect(resolveStoreTimezone(missing, 1)).resolves.toBe(
        DEFAULT_STORE_TIMEZONE,
      );
    });

    it('falls through past an injection-unsafe column to the JSON, then DEFAULT', async () => {
      // Unsafe column value is skipped; unsafe JSON too → DEFAULT.
      const invalid = {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: { general: { timezone: "'; DROP" } },
            stores: { timezone: "'; DROP TABLE stores; --" },
          }),
        },
      } as any;
      await expect(resolveStoreTimezone(invalid, 1)).resolves.toBe(
        DEFAULT_STORE_TIMEZONE,
      );
    });
  });

  describe('resolveOrganizationTimezone (sister — column-first)', () => {
    it('prefers the first active store column over its JSON default', async () => {
      const prisma = {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: { general: { timezone: 'America/Bogota' } },
            stores: { timezone: 'America/Mexico_City' },
          }),
        },
      } as any;
      await expect(resolveOrganizationTimezone(prisma, 7)).resolves.toBe(
        'America/Mexico_City',
      );
      expect(prisma.store_settings.findFirst).toHaveBeenCalledWith({
        where: { stores: { organization_id: 7, is_active: true } },
        select: { settings: true, stores: { select: { timezone: true } } },
        orderBy: { store_id: 'asc' },
      });
    });

    it('falls through to JSON, then DEFAULT', async () => {
      const jsonOnly = {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: { general: { timezone: 'America/Lima' } },
            stores: { timezone: null },
          }),
        },
      } as any;
      await expect(resolveOrganizationTimezone(jsonOnly, 7)).resolves.toBe(
        'America/Lima',
      );

      const none = {
        store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      } as any;
      await expect(resolveOrganizationTimezone(none, 7)).resolves.toBe(
        DEFAULT_STORE_TIMEZONE,
      );
    });
  });

  describe('resolveLocalDateRange (custom range)', () => {
    // Contract test #1 (from the task): the QUI-487 boundary case.
    it('maps a single Bogota calendar day to its exact UTC boundaries', () => {
      const { startDate, endDate } = resolveLocalDateRange(
        { date_from: '2026-06-30', date_to: '2026-06-30' },
        BOGOTA,
      );
      expect(startDate.toISOString()).toBe('2026-06-30T05:00:00.000Z');
      expect(endDate.toISOString()).toBe('2026-07-01T04:59:59.999Z');
    });

    it('spans multiple Bogota calendar days inclusively', () => {
      const { startDate, endDate } = resolveLocalDateRange(
        { date_from: '2026-06-30', date_to: '2026-07-01' },
        BOGOTA,
      );
      expect(startDate.toISOString()).toBe('2026-06-30T05:00:00.000Z');
      expect(endDate.toISOString()).toBe('2026-07-02T04:59:59.999Z');
    });

    it('falls back to DEFAULT timezone when an unsafe tz is passed', () => {
      const { startDate } = resolveLocalDateRange(
        { date_from: '2026-06-30', date_to: '2026-06-30' },
        "'; DROP",
      );
      // Same as Bogota (the default) → UTC-5 boundary.
      expect(startDate.toISOString()).toBe('2026-06-30T05:00:00.000Z');
    });

    it("explicit dates win over preset 'day' (single-day picker)", () => {
      const { startDate, endDate } = resolveLocalDateRange(
        { date_from: '2026-10-11', date_to: '2026-10-11', date_preset: 'day' },
        BOGOTA,
      );
      expect(startDate.toISOString()).toBe('2026-10-11T05:00:00.000Z');
      expect(endDate.toISOString()).toBe('2026-10-12T04:59:59.999Z');
    });

    it("orphan preset 'day' without dates falls back to today (closed end)", () => {
      const { startDate, endDate } = resolveLocalDateRange({ date_preset: 'day' }, BOGOTA);
      expect(endDate.getTime()).toBeGreaterThan(startDate.getTime());
      expect(endDate.getTime() - startDate.getTime()).toBeLessThan(24 * 60 * 60 * 1000);
    });
  });

  describe('localPeriodKey — the QUI-487 bug', () => {
    // Contract test #2: order POS-2026-0004 at 2026-07-01T04:40:02Z is a
    // June 30 sale in Bogota (23:40 local), NOT a July 1 sale.
    it('buckets a 04:40Z order into the previous LOCAL day for Bogota', () => {
      const order = new Date('2026-07-01T04:40:02Z');
      expect(localPeriodKey(order, 'day', BOGOTA)).toBe('2026-06-30');
    });

    it('a 05:30Z order (00:30 local) belongs to the new LOCAL day', () => {
      const order = new Date('2026-07-01T05:30:00Z');
      expect(localPeriodKey(order, 'day', BOGOTA)).toBe('2026-07-01');
    });

    it('produces UTC bucket only when tz is UTC (documents the old bug)', () => {
      const order = new Date('2026-07-01T04:40:02Z');
      // Under UTC the same order wrongly lands on July 1 — the systemic bug.
      expect(localPeriodKey(order, 'day', 'UTC')).toBe('2026-07-01');
    });

    it('week granularity aligns to the local Monday (matches PG DATE_TRUNC)', () => {
      // 2026-06-30 is a Tuesday → ISO week Monday = 2026-06-29.
      const order = new Date('2026-07-01T04:40:02Z'); // 2026-06-30 local
      expect(localPeriodKey(order, 'week', BOGOTA)).toBe('2026-06-29');
    });

    it('month and year granularity', () => {
      const order = new Date('2026-07-01T04:40:02Z'); // 2026-06-30 local
      expect(localPeriodKey(order, 'month', BOGOTA)).toBe('2026-06');
      expect(localPeriodKey(order, 'year', BOGOTA)).toBe('2026');
    });

    it('hour granularity uses local wall-clock hour', () => {
      const order = new Date('2026-07-01T04:40:02Z'); // 2026-06-30 23:40 local
      expect(localPeriodKey(order, 'hour', BOGOTA)).toBe('2026-06-30T23:00');
    });
  });

  describe('enumerateLocalPeriodKeys — zero-fill / SQL label contract', () => {
    // Contract test #4: for a range crossing local midnight, the fill labels
    // match, key-for-key, what the SQL to_char(DATE_TRUNC(...)) would emit for
    // each order in that range.
    it('day granularity yields exactly the local calendar days in range', () => {
      const { startDate, endDate } = resolveLocalDateRange(
        { date_from: '2026-06-30', date_to: '2026-07-01' },
        BOGOTA,
      );
      const keys = enumerateLocalPeriodKeys(startDate, endDate, 'day', BOGOTA);
      expect(keys).toEqual(['2026-06-30', '2026-07-01']);

      // Key-to-key match: each order's SQL label (== localPeriodKey) is present.
      const orderJun30 = new Date('2026-07-01T04:40:02Z'); // 2026-06-30 local
      const orderJul01 = new Date('2026-07-01T05:30:00Z'); // 2026-07-01 local
      expect(keys).toContain(localPeriodKey(orderJun30, 'day', BOGOTA));
      expect(keys).toContain(localPeriodKey(orderJul01, 'day', BOGOTA));
    });

    it('hour granularity fills every local hour of a single day', () => {
      const { startDate, endDate } = resolveLocalDateRange(
        { date_from: '2026-06-30', date_to: '2026-06-30' },
        BOGOTA,
      );
      const keys = enumerateLocalPeriodKeys(startDate, endDate, 'hour', BOGOTA);
      expect(keys).toHaveLength(24);
      expect(keys[0]).toBe('2026-06-30T00:00');
      expect(keys[23]).toBe('2026-06-30T23:00');
      // The QUI-487 order falls into the 23:00 local bucket, present in the fill.
      const order = new Date('2026-07-01T04:40:02Z');
      expect(keys).toContain(localPeriodKey(order, 'hour', BOGOTA));
    });

    it('week granularity yields Monday-aligned labels', () => {
      const { startDate, endDate } = resolveLocalDateRange(
        { date_from: '2026-06-29', date_to: '2026-07-12' },
        BOGOTA,
      );
      const keys = enumerateLocalPeriodKeys(startDate, endDate, 'week', BOGOTA);
      expect(keys).toEqual(['2026-06-29', '2026-07-06']);
    });

    it('month granularity spans month labels', () => {
      const { startDate, endDate } = resolveLocalDateRange(
        { date_from: '2026-05-15', date_to: '2026-07-10' },
        BOGOTA,
      );
      const keys = enumerateLocalPeriodKeys(startDate, endDate, 'month', BOGOTA);
      expect(keys).toEqual(['2026-05', '2026-06', '2026-07']);
    });
  });

  describe('zonedWallClockToUtc — DST generality (not just Colombia)', () => {
    it('resolves New York winter (EST, UTC-5)', () => {
      const utc = zonedWallClockToUtc(2026, 1, 15, 12, 0, 0, 0, 'America/New_York');
      expect(utc.toISOString()).toBe('2026-01-15T17:00:00.000Z');
    });

    it('resolves New York summer (EDT, UTC-4)', () => {
      const utc = zonedWallClockToUtc(2026, 7, 15, 12, 0, 0, 0, 'America/New_York');
      expect(utc.toISOString()).toBe('2026-07-15T16:00:00.000Z');
    });

    it('day bucketing differs across a DST zone at the same UTC instant', () => {
      // 2026-03-01T04:30Z → New York is 2026-02-28 23:30 (EST) → prev day.
      const order = new Date('2026-03-01T04:30:00Z');
      expect(localPeriodKey(order, 'day', 'America/New_York')).toBe('2026-02-28');
    });
  });

  describe('localPeriodSql — SQL fragment shape', () => {
    it('emits a to_char(DATE_TRUNC(... AT TIME ZONE ...)) fragment', () => {
      const sql = localPeriodSql('o.created_at', BOGOTA, 'day');
      const text = sql.sql;
      expect(text).toContain('to_char');
      expect(text).toContain('DATE_TRUNC');
      expect(text).toContain("AT TIME ZONE 'UTC'");
      expect(text).toContain("AT TIME ZONE 'America/Bogota'");
      expect(text).toContain('o.created_at');
    });

    it('sanitizes an unsafe timezone before inlining', () => {
      const sql = localPeriodSql('o.created_at', "'; DROP TABLE orders; --", 'day');
      expect(sql.sql).not.toContain('DROP');
      expect(sql.sql).toContain("AT TIME ZONE 'America/Bogota'");
    });
  });

  // The DIAN habilitación bug: emission timestamps were built by taking the UTC
  // clock and appending a literal `-05:00`, so every document declared an instant
  // five hours in the future and, late in the UTC day, the wrong date too. These
  // guard the helpers that replaced that concatenation.
  describe('localDateString / localTimeString / localOffsetString', () => {
    it('keeps the civil date of the issuer when UTC has already rolled over', () => {
      // 2026-07-30T02:30:00Z is still 2026-07-29 21:30 in Bogota.
      const instant = new Date('2026-07-30T02:30:00Z');
      expect(localDateString(instant, BOGOTA)).toBe('2026-07-29');
      expect(localTimeString(instant, BOGOTA)).toBe('21:30:00-05:00');
    });

    it('never declares a future instant — the offset matches the wall clock', () => {
      // The real HIDRO submission: 13:15:44Z. The old code emitted
      // "13:15:44-05:00" (= 18:15:44Z, five hours ahead). It must be 08:15:44.
      const instant = new Date('2026-07-29T13:15:44Z');
      expect(localTimeString(instant, BOGOTA)).toBe('08:15:44-05:00');

      const [hms, offset] = ['08:15:44', '-05:00'];
      const declared = new Date(
        `${localDateString(instant, BOGOTA)}T${hms}${offset}`,
      );
      expect(declared.getTime()).toBe(instant.getTime());
    });

    it('derives the offset from the zone, including DST and half-hour zones', () => {
      expect(localOffsetString(new Date('2026-07-29T13:15:44Z'), BOGOTA)).toBe(
        '-05:00',
      );
      // New York in July is on DST (-04:00), in January it is not (-05:00).
      expect(
        localOffsetString(new Date('2026-07-15T12:00:00Z'), 'America/New_York'),
      ).toBe('-04:00');
      expect(
        localOffsetString(new Date('2026-01-15T12:00:00Z'), 'America/New_York'),
      ).toBe('-05:00');
      // Half-hour offset: a hand-written `-05:00` could never express this.
      expect(
        localOffsetString(new Date('2026-07-15T12:00:00Z'), 'Asia/Kolkata'),
      ).toBe('+05:30');
    });

    it('pads every component so DIAN receives a fixed-width timestamp', () => {
      const instant = new Date('2026-01-05T14:02:07Z');
      expect(localDateString(instant, BOGOTA)).toBe('2026-01-05');
      expect(localTimeString(instant, BOGOTA)).toBe('09:02:07-05:00');
    });
  });

  // Step 8 (order-truth-and-invoice-tz-plan.md) — relocated from
  // `InvoiceFlowService.formatIssueDate`/`formatIssueTime` so every reader of
  // `cbc:IssueDate`/`cbc:IssueTime` (dian-events, invoice-delivery,
  // fiscal-document.validator, invoicing.service) shares the SAME
  // bifurcation: real time-of-day → convert to the store's civil day;
  // exact UTC midnight → read the naive calendar date as-is, NEVER
  // reconverted (doing so would roll a negative-offset store back a day).
  describe('fiscalIssueDate / fiscalIssueTime', () => {
    it('converts a genuine instant to the civil date/time of the store', () => {
      const instant = new Date('2026-09-26T02:30:00Z');
      expect(fiscalIssueDate(instant, BOGOTA)).toBe('2026-09-25');
      expect(fiscalIssueTime(instant, BOGOTA)).toBe('21:30:00-05:00');
    });

    it('reads an exact-UTC-midnight value as the naive calendar date, never reconverted', () => {
      const naive_date = new Date('2026-09-25T00:00:00Z');
      expect(fiscalIssueDate(naive_date, BOGOTA)).toBe('2026-09-25');
      // Sin timezone la lectura también es UTC cruda — no hay conversión posible.
      expect(fiscalIssueDate(naive_date)).toBe('2026-09-25');
    });

    it('formatIssueTime honra la MISMA fecha civil de formatIssueDate para decidir si created_at es utilizable', () => {
      // `value` es medianoche UTC exacta (fecha naive del 2026-09-25). Con
      // `created_at` en la MISMA fecha civil, se usa su hora real.
      const naive_date = new Date('2026-09-25T00:00:00Z');
      const created_at = new Date('2026-09-25T14:02:07Z'); // 09:02:07 Bogotá
      expect(fiscalIssueTime(naive_date, BOGOTA, created_at)).toBe(
        '09:02:07-05:00',
      );

      // Con `created_at` en OTRA fecha civil (retroactiva), cae a
      // medianoche + desfase de la fecha declarada, nunca a la hora de
      // `created_at`.
      const created_at_other_day = new Date('2026-09-26T14:02:07Z');
      expect(
        fiscalIssueTime(naive_date, BOGOTA, created_at_other_day),
      ).toBe('00:00:00-05:00');
    });

    it('sin timezone, formatIssueDate mantiene la lectura UTC aunque el valor traiga hora real', () => {
      const instant = new Date('2026-09-26T02:30:00Z');
      expect(fiscalIssueDate(instant)).toBe('2026-09-26');
    });
  });
});

describe('QUI-712 date-only helpers', () => {
  it('dateOnlyString reads midnight UTC without shifting the day', () => {
    expect(dateOnlyString(new Date('2026-08-21T00:00:00Z'))).toBe('2026-08-21');
    expect(dateOnlyString('2026-08-21T00:00:00Z' as any)).toBe('2026-08-21');
  });

  it('daysBetweenDateStrings returns exact civil days', () => {
    expect(daysBetweenDateStrings('2026-08-21', '2026-08-21')).toBe(0);
    expect(daysBetweenDateStrings('2026-08-21', '2026-08-22')).toBe(1);
    expect(daysBetweenDateStrings('2026-08-21', '2026-08-20')).toBe(-1);
    expect(daysBetweenDateStrings('2026-01-30', '2026-03-01')).toBe(30);
    expect(daysBetweenDateStrings('2026-12-31', '2027-01-01')).toBe(1);
  });
});

describe('QUI-1354 range with hours', () => {
  const iso = (r: { startDate: Date; endDate: Date }) => [
    r.startDate.toISOString(),
    r.endDate.toISOString(),
  ];

  it('reads HH:mm as the store wall clock, both ends inclusive', () => {
    expect(
      iso(
        resolveLocalDateRange(
          { date_from: '2026-12-01T08:00', date_to: '2026-12-12T18:30' },
          BOGOTA,
        ),
      ),
    ).toEqual(['2026-12-01T13:00:00.000Z', '2026-12-12T23:30:59.999Z']);
  });

  it('allows an hour on one end only', () => {
    expect(
      iso(
        resolveLocalDateRange(
          { date_from: '2026-12-01T22:15', date_to: '2026-12-02' },
          BOGOTA,
        ),
      ),
    ).toEqual(['2026-12-02T03:15:00.000Z', '2026-12-03T04:59:59.999Z']);
  });

  it('keeps reading ISO instants as whole calendar days', () => {
    expect(
      iso(
        resolveLocalDateRange(
          {
            date_from: '2026-12-01T08:00:00Z',
            date_to: '2026-12-02T10:00:00.000-05:00',
          },
          BOGOTA,
        ),
      ),
    ).toEqual(['2026-12-01T05:00:00.000Z', '2026-12-03T04:59:59.999Z']);
  });

  it('ignores the hour for date-only columns', () => {
    expect(
      iso(
        resolveLocalDateOnlyRange(
          { date_from: '2026-12-01T08:00', date_to: '2026-12-02T09:00' },
          BOGOTA,
        ),
      ),
    ).toEqual(['2026-12-01T00:00:00.000Z', '2026-12-02T23:59:59.999Z']);
  });

  it.each([
    ['2026-12-01T10:00', '2026-12-01T09:59', true],
    ['2026-12-01T10:00', '2026-12-01T10:00', false],
    ['2026-12-01T10:00', '2026-12-01', false],
    ['2026-12-02', '2026-12-01T23:00', true],
    ['2026-12-01T20:00:00Z', '2026-12-01', false],
  ])('isInvertedRange(%s, %s) = %s', (from, to, expected) => {
    expect(isInvertedRange(from, to)).toBe(expected);
  });
});

describe('list filters (Desde/Hasta)', () => {
  it('localInstantFilter includes the whole last local day', () => {
    expect(localInstantFilter('2026-12-01', '2026-12-12', BOGOTA)).toEqual({
      gte: new Date('2026-12-01T05:00:00.000Z'),
      lte: new Date('2026-12-13T04:59:59.999Z'),
    });
  });

  it('localInstantFilter narrows to the hour, last minute included', () => {
    expect(
      localInstantFilter('2026-12-01T08:00', '2026-12-01T18:30', BOGOTA),
    ).toEqual({
      gte: new Date('2026-12-01T13:00:00.000Z'),
      lte: new Date('2026-12-01T23:30:59.999Z'),
    });
  });

  it('localInstantFilter applies one end alone and nothing without ends', () => {
    expect(localInstantFilter('2026-12-01', undefined, BOGOTA)).toEqual({
      gte: new Date('2026-12-01T05:00:00.000Z'),
    });
    expect(localInstantFilter('', '2026-12-01T09:15', BOGOTA)).toEqual({
      lte: new Date('2026-12-01T14:15:59.999Z'),
    });
    expect(localInstantFilter('', undefined, BOGOTA)).toBeUndefined();
  });

  it('localInstantFilter keeps a full ISO instant as sent by other clients', () => {
    expect(
      localInstantFilter(
        '2026-12-01T05:00:00.000Z',
        '2026-12-02T04:59:59.999Z',
        BOGOTA,
      ),
    ).toEqual({
      gte: new Date('2026-12-01T05:00:00.000Z'),
      lte: new Date('2026-12-02T04:59:59.999Z'),
    });
  });

  it('dateOnlyFilter covers whole days and ignores the hour', () => {
    expect(dateOnlyFilter('2026-12-01T08:00', '2026-12-02')).toEqual({
      gte: new Date('2026-12-01T00:00:00.000Z'),
      lte: new Date('2026-12-02T23:59:59.999Z'),
    });
    expect(dateOnlyFilter(undefined, null)).toBeUndefined();
  });

  it('fiscalDayFilter finds a document on the day it declares', () => {
    const matches = (value: string) => {
      const at = new Date(value).getTime();
      const filter = fiscalDayFilter('2026-12-01', '2026-12-02', BOGOTA)!;
      return filter.OR.some(({ issue_date: c }: any) =>
        c.equals
          ? at === c.equals.getTime()
          : at >= c.gte.getTime() &&
            at <= c.lte.getTime() &&
            at !== c.not.getTime(),
      );
    };
    for (const value of [
      '2026-12-01T00:00:00.000Z',
      '2026-12-02T00:00:00.000Z',
      '2026-12-03T00:00:00.000Z',
      '2026-12-01T04:30:00.000Z',
      '2026-12-01T05:00:00.000Z',
      '2026-12-03T04:30:00.000Z',
    ]) {
      const day = fiscalIssueDate(new Date(value), BOGOTA);
      expect([value, matches(value)]).toEqual([
        value,
        day >= '2026-12-01' && day <= '2026-12-02',
      ]);
    }
    expect(fiscalDayFilter(undefined, undefined, BOGOTA)).toBeUndefined();
  });

  describe('mixedDateFilter', () => {
    const found = (
      value: string,
      from: string | undefined,
      to: string | undefined,
      tz = BOGOTA,
    ) => {
      const at = new Date(value).getTime();
      return mixedDateFilter('order_date', from, to, tz)!.OR.some(
        ({ order_date: c }: any) =>
          c.equals
            ? at === c.equals.getTime()
            : (!c.gte || at >= c.gte.getTime()) &&
              (!c.lte || at <= c.lte.getTime()) &&
              at !== c.not?.getTime(),
      );
    };
    const day = (n: number) => `2026-08-0${n}T00:00:00.000Z`;

    it('a bare date counts on its day when the range starts late in the evening', () => {
      const range = ['2026-08-03T20:00', '2026-08-05'] as const;
      expect([2, 3, 4, 5, 6].map((n) => found(day(n), ...range))).toEqual([
        false, true, true, true, false,
      ]);
      // Instants still follow the hour: 19:59 out, 20:00 in.
      expect(found('2026-08-04T00:59:00.000Z', ...range)).toBe(false);
      expect(found('2026-08-04T01:00:00.000Z', ...range)).toBe(true);
    });

    it('only one end: the other side has no limit', () => {
      expect([2, 3, 4, 5].map((n) => found(day(n), '2026-08-03T20:00', undefined))).toEqual([
        false, true, true, true,
      ]);
      expect([1, 2, 3, 4].map((n) => found(day(n), undefined, '2026-08-03T20:00'))).toEqual([
        true, true, true, false,
      ]);
    });

    it('an evening range of one day does not bring the next day', () => {
      const range = ['2026-08-03T20:00', '2026-08-03T23:00'] as const;
      expect([3, 4].map((n) => found(day(n), ...range))).toEqual([true, false]);
    });

    it('east of UTC the last day counts even when the range ends early', () => {
      const range = ['2026-08-03', '2026-08-05T05:00', 'Asia/Tokyo'] as const;
      expect([2, 3, 4, 5, 6].map((n) => found(day(n), ...range))).toEqual([
        false, true, true, true, false,
      ]);
    });
  });

  it('a failed organization settings read falls back to the default timezone', async () => {
    const prisma = {
      withoutScope: () => ({
        store_settings: { findFirst: () => Promise.reject(new Error('down')) },
      }),
    };
    await expect(resolveOrganizationTimezoneOrDefault(prisma, 1)).resolves.toBe(
      DEFAULT_STORE_TIMEZONE,
    );
  });
});
