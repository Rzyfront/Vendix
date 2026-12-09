import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { RegisterPlatformDianEventDto } from './platform-dian-event.dto';

const errorsOf = (body: object) =>
  validateSync(plainToInstance(RegisterPlatformDianEventDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).map((e) => e.property);

describe('RegisterPlatformDianEventDto (QUI-1188)', () => {
  it('accepts the body the card sends', () => {
    expect(errorsOf({ event_code: '034' })).toEqual([]);
  });

  it('keeps other 3-digit codes for the service to answer DIAN_EVENT_007', () => {
    expect(errorsOf({ event_code: '031' })).toEqual([]);
  });

  it.each([[{}], [{ event_code: '' }], [{ event_code: 34 }], [{ event_code: '34a' }]])(
    'rejects an invalid event_code %j',
    (body) => {
      expect(errorsOf(body)).toContain('event_code');
    },
  );

  it('limits the description that ends up in the signed XML', () => {
    expect(errorsOf({ event_code: '034', description: 'x'.repeat(500) })).toEqual([]);
    expect(errorsOf({ event_code: '034', description: 'x'.repeat(501) })).toContain('description');
    expect(errorsOf({ event_code: '034', description: 5 })).toContain('description');
  });

  it('rejects unknown fields', () => {
    expect(errorsOf({ event_code: '034', note: 'x' })).toContain('note');
  });
});
