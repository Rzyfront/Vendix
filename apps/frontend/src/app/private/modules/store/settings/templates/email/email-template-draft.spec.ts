import {
  clearEmailDraft,
  emailDraftKey,
  readEmailDraft,
  sameEmailDraftContent,
  writeEmailDraft,
  type EmailTemplateDraft,
} from './email-template-draft';

/**
 * QUI-1222 S10 · Como dueño de tienda, quiero que mis cambios sin guardar de
 * una plantilla de correo queden como borrador en este equipo, para no
 * perderlos si cierro la pestaña.
 */
describe('email-template-draft (QUI-1222)', () => {
  const draft: EmailTemplateDraft = {
    v: 1,
    name: 'Navidad',
    subject: 'Hola',
    preheader: '',
    mjml: '<mjml></mjml>',
    html: '<p>x</p>',
    saved_at: '2026-12-13T10:00:00.000Z',
  };
  const key = emailDraftKey(7, 3, 5);

  afterEach(() => clearEmailDraft(key));

  it('una clave por tienda, usuario y plantilla; «new» para la que no se ha guardado', () => {
    expect(key).toBe('vx:email-template-draft:7:3:5');
    expect(emailDraftKey(7, 3, null)).toBe('vx:email-template-draft:7:3:new');
    expect(emailDraftKey(8, 3, 5)).not.toBe(key);
  });

  it('guarda, lee y borra el borrador', () => {
    expect(writeEmailDraft(key, draft)).toBeTrue();
    expect(readEmailDraft(key)).toEqual(draft);
    clearEmailDraft(key);
    expect(readEmailDraft(key)).toBeNull();
  });

  it('ignora un valor dañado o de otra forma', () => {
    localStorage.setItem(key, '{no es json');
    expect(readEmailDraft(key)).toBeNull();
    localStorage.setItem(key, JSON.stringify({ ...draft, v: 2 }));
    expect(readEmailDraft(key)).toBeNull();
  });

  it('compara el contenido: con diseño manda el MJML, sin diseño el HTML', () => {
    const current = { name: 'Navidad', subject: 'Hola', preheader: '', mjml: '<mjml></mjml>', html: 'otro' };
    expect(sameEmailDraftContent(draft, current)).toBeTrue();
    expect(sameEmailDraftContent(draft, { ...current, subject: 'Chao' })).toBeFalse();
    const legacy = { ...draft, mjml: null };
    expect(sameEmailDraftContent(legacy, { ...current, mjml: null, html: '<p>x</p>' })).toBeTrue();
    expect(sameEmailDraftContent(legacy, { ...current, mjml: null })).toBeFalse();
  });
});
