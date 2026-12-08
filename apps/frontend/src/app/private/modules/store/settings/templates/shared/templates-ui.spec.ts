import { formatTemplateDate } from './templates-ui';

describe('formatTemplateDate (QUI-1199 H30)', () => {
  // 2026-12-08 03:30 UTC is still 7 dic at night in Bogota and already morning in Tokyo.
  const instant = '2026-12-08T03:30:00.000Z';

  it('shows the date in the store timezone, not the browser one', () => {
    expect(formatTemplateDate(instant, 'America/Bogota')).toMatch(/^7(\/12\/| dic )2026/);
    expect(formatTemplateDate(instant, 'Asia/Tokyo')).toMatch(/^8(\/12\/| dic )2026/);
  });

  it('is empty without a valid date', () => {
    expect(formatTemplateDate(null, 'America/Bogota')).toBe('');
    expect(formatTemplateDate('no-date', 'America/Bogota')).toBe('');
  });
});
