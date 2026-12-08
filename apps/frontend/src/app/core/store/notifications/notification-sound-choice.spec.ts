import { catalogSoundFor, noticeSoundId } from './notification-sound-choice';

/** QUI-1196 r2 H11 · S1.4: the notice rings with its flow sound, or not at all. */
describe('notice sound choice', () => {
  const settings = { sound_muted: false, sound_id: 'store-bell' };
  const catalog = [
    { id: 'store-bell', url: '/s/bell.mp3' },
    { id: 'chime', url: '/s/chime.mp3' },
  ];

  it('plays the flow sound the event carries', () => {
    expect(noticeSoundId({ sound: { id: 'chime' } }, settings)).toBe('chime');
  });

  it('«Sin sonido» (sound id null) does not play', () => {
    expect(noticeSoundId({ sound: { id: null } }, settings)).toBeNull();
  });

  it('an event without sound (other emitters) plays the store default, as before', () => {
    expect(noticeSoundId({}, settings)).toBe('store-bell');
    expect(noticeSoundId({ sound: null }, settings)).toBe('store-bell');
  });

  it('a store without default sound stays silent for events without sound', () => {
    expect(noticeSoundId({}, { sound_muted: false, sound_id: null })).toBeNull();
  });

  it('global silence wins over the flow sound', () => {
    expect(noticeSoundId({ sound: { id: 'chime' } }, { ...settings, sound_muted: true })).toBeNull();
    expect(noticeSoundId({ sound: { id: 'chime' } }, null)).toBeNull();
  });

  it('a flow sound removed from the catalog falls back to the store default', () => {
    expect(catalogSoundFor(catalog, 'gone', settings)?.id).toBe('store-bell');
    expect(catalogSoundFor(catalog, 'chime', settings)?.id).toBe('chime');
    expect(catalogSoundFor(catalog, 'gone', { sound_id: 'also-gone' })).toBeNull();
  });
});
