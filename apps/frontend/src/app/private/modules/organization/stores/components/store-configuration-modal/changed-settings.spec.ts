import { changedSettingKeys } from './changed-settings';

describe('changedSettingKeys (QUI-1196 r6 H3)', () => {
  it('manda solo las claves que cambiaron dentro de la sección', () => {
    const read = { notifications: { low_stock_alerts: true, sound_id: 'chime' } };
    const current = { notifications: { low_stock_alerts: true, sound_id: 'bell' } };
    expect(changedSettingKeys(read, current, ['notifications'])).toEqual({
      notifications: { sound_id: 'bell' },
    });
  });

  it('una sección marcada sin cambios reales no viaja', () => {
    const read = { pos: { auto_print_receipt: true } };
    expect(changedSettingKeys(read, { pos: { auto_print_receipt: true } }, ['pos'])).toEqual({});
  });

  it('un valor anidado viaja completo cuando cambia y solo las secciones marcadas cuentan', () => {
    const read = { receipts: { printing: { copies: 1 } }, app: { name: 'A' } };
    const current = { receipts: { printing: { copies: 2 } }, app: { name: 'B' } };
    expect(changedSettingKeys(read, current, ['receipts'])).toEqual({
      receipts: { printing: { copies: 2 } },
    });
  });

  it('una sección que no existía viaja entera', () => {
    expect(changedSettingKeys({}, { inventory: { low_stock_threshold: 4 } }, ['inventory'])).toEqual({
      inventory: { low_stock_threshold: 4 },
    });
  });
});
