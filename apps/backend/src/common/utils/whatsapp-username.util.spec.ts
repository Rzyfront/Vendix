import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCustomerDto } from '../../domains/store/customers/dto/create-customer.dto';
import { UpdateCustomerDto } from '../../domains/store/customers/dto/update-customer.dto';
import {
  isWhatsappUserId,
  isWhatsappUsername,
  normalizeWhatsappUsername,
} from './whatsapp-username.util';

describe('WhatsApp user name (QUI-1257)', () => {
  it.each([
    ['@Laura.G', 'laura.g'],
    ['  laura_g ', 'laura_g'],
    ['@ laura g', 'laurag'],
    ['@', null],
    ['', null],
    [null, null],
  ])('normalizes «%s» to %s', (raw, expected) => {
    expect(normalizeWhatsappUsername(raw)).toBe(expected);
  });

  it.each(['abc', 'laura.g', 'demo_qui1257', '1a2', 'a'.repeat(35)])('«%s» is valid', (value) => {
    expect(isWhatsappUsername(value)).toBe(true);
  });

  it.each([
    'ab',
    'a'.repeat(36),
    '12345',
    '.laura',
    'laura.',
    'laura..g',
    'www.laura',
    'laura.com',
    'láura',
    'laura-g',
    'Laura',
  ])('«%s» is not', (value) => {
    expect(isWhatsappUsername(value)).toBe(false);
  });

  it.each([
    ['CO.13491208655302741918', true],
    ['US.ENT.11815799212886844830', true],
    ['+573001234567', false],
    ['laura.g', false],
    ['CO.', false],
  ])('user id «%s»: %s', (value, expected) => {
    expect(isWhatsappUserId(value)).toBe(expected);
  });

  describe('customer form', () => {
    const errorsOf = async (dto: object) =>
      (await validate(dto)).map((error) => error.property);

    it('a customer needs no phone when it has a WhatsApp user', async () => {
      const dto = plainToInstance(CreateCustomerDto, {
        first_name: 'Usuario',
        last_name: 'Demo',
        whatsapp_username: ' @Demo_QUI1257 ',
      });
      expect(await errorsOf(dto)).toEqual([]);
      expect(dto.whatsapp_username).toBe('demo_qui1257');
    });

    it('rejects an impossible user, empties it with «» and leaves it alone when absent', async () => {
      expect(
        await errorsOf(plainToInstance(CreateCustomerDto, { whatsapp_username: 'no vale!' })),
      ).toContain('whatsapp_username');
      expect(plainToInstance(UpdateCustomerDto, { whatsapp_username: '' }).whatsapp_username).toBeNull();
      expect(plainToInstance(UpdateCustomerDto, {}).whatsapp_username).toBeUndefined();
    });
  });
});
