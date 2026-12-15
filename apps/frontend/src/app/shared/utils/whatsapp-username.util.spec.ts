import { FormControl } from '@angular/forms';
import {
  normalizeWhatsappUsername,
  whatsappUsernameLabel,
  whatsappUsernameValidator,
} from './whatsapp-username.util';

/** QUI-1257: same rules as the backend, so the form never accepts what the API rejects. */
describe('whatsapp-username.util', () => {
  it('drops «@», spaces and capitals', () => {
    expect(normalizeWhatsappUsername(' @Laura.G ')).toBe('laura.g');
    for (const empty of ['', ' @ ', null, undefined]) {
      expect(normalizeWhatsappUsername(empty)).toBeNull();
    }
  });

  it('shows it with «@», or nothing', () => {
    expect(whatsappUsernameLabel('laura.g')).toBe('@laura.g');
    expect(whatsappUsernameLabel(null)).toBe('');
  });

  it('accepts an empty field and real user names', () => {
    for (const ok of ['', null, '@Laura.G', 'demo_qui1257', 'a12', 'a'.repeat(35)]) {
      expect(whatsappUsernameValidator(new FormControl(ok))).withContext(`${ok}`).toBeNull();
    }
  });

  it('rejects what WhatsApp would not accept', () => {
    for (const bad of ['ab', 'a'.repeat(36), '12345', '.laura', 'laura.', 'lau..ra', 'www.laura', 'laura.com', 'lauña', 'lau-ra']) {
      expect(whatsappUsernameValidator(new FormControl(bad))).withContext(bad).toEqual({ whatsappUsername: true });
    }
  });
});
