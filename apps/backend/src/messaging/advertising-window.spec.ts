import {
  advertisingDateText,
  advertisingOpenedAt,
  advertisingSendWindow,
  advertisingWaitsUntil,
  isAdvertisingMessage,
  nextAdvertisingTime,
  waitedForAdvertisingHours,
} from './advertising-window';

/** A Colombian wall-clock time (UTC-5 all year). */
const co = (local: string) => new Date(`${local}:00-05:00`);

describe('legal hours of advertising (QUI-1495)', () => {
  it.each([
    ['Monday at 7 a. m.', '2026-10-26T07:00', null],
    ['Monday at 6:59 a. m.', '2026-10-26T06:59', '2026-10-26T07:00'],
    ['Friday at 6:59 p. m.', '2026-10-30T18:59', null],
    ['Friday at 7 p. m.', '2026-10-30T19:00', '2026-10-31T08:00'],
    ['Saturday at 7:30 a. m.', '2026-10-31T07:30', '2026-10-31T08:00'],
    ['Saturday at 2:59 p. m.', '2026-10-31T14:59', null],
    // Monday 2 November is a holiday (All Saints).
    ['Saturday at 3 p. m. before a holiday Monday', '2026-10-31T15:00', '2026-11-03T07:00'],
    ['Sunday', '2026-10-25T10:00', '2026-10-26T07:00'],
    ['a holiday Monday', '2026-11-02T10:00', '2026-11-03T07:00'],
    ['the night before Holy Thursday', '2027-03-24T20:00', '2027-03-27T08:00'],
    ['New Year’s Eve at night', '2026-12-31T20:00', '2027-01-02T08:00'],
  ])('%s', (_name, at, opens) => {
    expect(advertisingWaitsUntil(co(at))).toEqual(opens ? co(opens) : null);
    expect(nextAdvertisingTime(co(at))).toEqual(co(opens ?? at));
  });

  it('says why a date moves and when it goes out', () => {
    expect(advertisingSendWindow(co('2026-10-25T10:00'))).toEqual({
      allowed: false,
      reason: 'sunday',
      send_at: co('2026-10-26T07:00'),
    });
    expect(advertisingSendWindow(co('2026-10-26T10:00'))).toEqual({
      allowed: true,
      reason: null,
      send_at: co('2026-10-26T10:00'),
    });
    expect(advertisingDateText(co('2026-10-26T07:00'))).toMatch(/lunes.*26 de octubre.*7:00/);
  });

  it('knows when the hours in course opened', () => {
    expect(advertisingOpenedAt(co('2026-10-26T13:00'))).toEqual(co('2026-10-26T07:00'));
    expect(advertisingOpenedAt(co('2026-10-31T09:00'))).toEqual(co('2026-10-31T08:00'));
    expect(advertisingOpenedAt(co('2026-10-26T20:00'))).toBeNull();
  });

  it('knows which messages waited for the hours in course', () => {
    const monday = co('2026-10-26T07:00');
    expect(waitedForAdvertisingHours(co('2026-10-24T16:00'), monday)).toBe(true);
    // Created inside the hours of Saturday, but it did not make it.
    expect(waitedForAdvertisingHours(co('2026-10-24T14:59'), monday)).toBe(true);
    expect(waitedForAdvertisingHours(co('2026-10-26T07:00'), co('2026-10-26T18:00'))).toBe(false);
    expect(waitedForAdvertisingHours(null, monday)).toBe(false);
  });

  describe('what is advertising', () => {
    const count = jest.fn();
    const prisma = { crm_message_templates: { count } };
    const message = {
      store_id: 10,
      channel: 'whatsapp',
      template_name: 'promo',
      template_language: 'es',
    };
    beforeEach(() => count.mockReset().mockResolvedValue(1));

    it('is every campaign message, by any channel', async () => {
      for (const channel of ['whatsapp', 'email', 'sms']) {
        expect(await isAdvertisingMessage(prisma, { store_id: 10, channel, campaign_id: 3 })).toBe(true);
      }
      expect(count).not.toHaveBeenCalled();
    });

    it('is a WhatsApp with a MARKETING template of the store, not a service one', async () => {
      expect(await isAdvertisingMessage(prisma, message)).toBe(true);
      expect(count.mock.calls[0][0].where).toMatchObject({
        store_id: 10,
        name: 'promo',
        language: 'es',
        category: 'MARKETING',
      });
      count.mockResolvedValue(0);
      expect(await isAdvertisingMessage(prisma, message)).toBe(false);
    });

    it('is not free text, a service email, nor a test to the person asking', async () => {
      expect(await isAdvertisingMessage(prisma, { store_id: 10, channel: 'whatsapp' })).toBe(false);
      expect(await isAdvertisingMessage(prisma, { ...message, channel: 'email' })).toBe(false);
      expect(
        await isAdvertisingMessage(prisma, { ...message, origin_key: 'notification_flow_test' }),
      ).toBe(false);
    });

    it('is not a notice about an order, a booking or a turn, even with a MARKETING template', async () => {
      expect(
        await isAdvertisingMessage(prisma, { ...message, origin_key: 'service_notice:queue_your_turn' }),
      ).toBe(false);
    });
  });
});
