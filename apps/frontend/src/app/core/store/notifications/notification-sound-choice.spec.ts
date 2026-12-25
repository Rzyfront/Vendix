import { catalogSoundFor, noticeSoundId, parseNoticeSound, playNoticeSound } from './notification-sound-choice';

/** QUI-1196 · S1.4: the notice rings with its flow sound, or not at all. */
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

// The sound of a live event, validated before it reaches the effect.
describe('parseNoticeSound', () => {
  it('flujo sin sonido, sonido elegido y valores que no sirven', () => {
    expect(parseNoticeSound({ id: null })).toEqual({ id: null });
    expect(parseNoticeSound({ id: 'abc' })).toEqual({ id: 'abc' });
    expect(parseNoticeSound({ id: '' })).toBeUndefined();
    expect(parseNoticeSound({ id: 5 })).toBeUndefined();
    expect(parseNoticeSound({})).toBeUndefined();
    expect(parseNoticeSound(null)).toBeUndefined();
    expect(parseNoticeSound('abc')).toBeUndefined();
  });
});

/** QUI-1196 · what the `playSound$` effect runs for each live notice. */
describe('playNoticeSound', () => {
  const settings = { sound_muted: false, sound_id: 'store-bell', sound_volume: 55 };
  const catalog = [
    { id: 'store-bell', url: '/s/bell.mp3' },
    { id: 'chime', url: '/s/chime.mp3' },
  ];

  function deps() {
    return {
      loadCatalog: jasmine.createSpy('loadCatalog').and.callFake(async () => catalog),
      play: jasmine.createSpy('play').and.callFake(async () => undefined),
    };
  }

  it('plays the sound of the flow the event carries, at the store volume', async () => {
    const d = deps();
    await playNoticeSound({ sound: { id: 'chime' } }, settings, d);
    expect(d.play).toHaveBeenCalledWith('chime', '/s/chime.mp3', 55);
  });

  // QUI-1395: the sound the person chose on this device.
  it('the personal tone replaces only the general one; its volume applies to all', async () => {
    const personal = { enabled: true, volume: 20, sound_id: 'chime' };
    const d = deps();
    await playNoticeSound({ sound: { id: 'store-bell' } }, settings, d, personal);
    expect(d.play).toHaveBeenCalledWith('chime', '/s/chime.mp3', 20);

    const own = deps();
    await playNoticeSound({ sound: { id: 'chime' } }, settings, own, { ...personal, volume: 0, sound_id: 'x' });
    expect(own.play).toHaveBeenCalledWith('chime', '/s/chime.mp3', 0);
  });

  it('a silenced device does not ring, and the person never rings what the store muted', async () => {
    const d = deps();
    const personal = { enabled: true, volume: 100, sound_id: 'chime' };
    await playNoticeSound({}, settings, d, { ...personal, enabled: false });
    await playNoticeSound({}, { ...settings, sound_muted: true }, d, personal);
    await playNoticeSound({ sound: { id: null } }, settings, d, personal);
    expect(d.play).not.toHaveBeenCalled();
  });

  it('without a personal choice it plays as before', async () => {
    const d = deps();
    await playNoticeSound({}, settings, d, { enabled: true, volume: null, sound_id: null });
    expect(d.play).toHaveBeenCalledWith('store-bell', '/s/bell.mp3', 55);
  });

  it('a silent flow ({ id: null }) plays nothing and never reads the catalog', async () => {
    const d = deps();
    await playNoticeSound({ sound: { id: null } }, settings, d);
    expect(d.loadCatalog).not.toHaveBeenCalled();
    expect(d.play).not.toHaveBeenCalled();
  });

  it('an event without sound plays the store default; the global mute plays nothing', async () => {
    const d = deps();
    await playNoticeSound({}, settings, d);
    expect(d.play).toHaveBeenCalledWith('store-bell', '/s/bell.mp3', 55);
    const muted = deps();
    await playNoticeSound({ sound: { id: 'chime' } }, { ...settings, sound_muted: true }, muted);
    expect(muted.play).not.toHaveBeenCalled();
  });

  it('never throws when the catalog or the player fails', async () => {
    const d = deps();
    d.play.and.callFake(async () => {
      throw new Error('autoplay blocked');
    });
    await expectAsync(playNoticeSound({ sound: { id: 'chime' } }, settings, d)).toBeResolvedTo(undefined);
  });
});
