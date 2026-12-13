import {
  emailEquals,
  escapeLikePattern,
  literalSearchLength,
  normalizeEmail,
} from './email.util';

describe('Identity email canonicalization', () => {
  it('normalizes the entire email without changing plus addressing', () => {
    expect(normalizeEmail('  Cajero+POS@Example.COM  ')).toBe(
      'cajero+pos@example.com',
    );
  });

  it('is idempotent', () => {
    expect(normalizeEmail(normalizeEmail(' User@Example.COM '))).toBe(
      'user@example.com',
    );
  });

  it('also compares the stored value without case sensitivity', () => {
    expect(emailEquals(' User@Example.COM ')).toEqual({
      equals: 'user@example.com',
      mode: 'insensitive',
    });
  });

  it('escapes ILIKE metacharacters without changing the stored canonical email', () => {
    const email = '  User_Name%Tag@Example.COM  ';
    expect(normalizeEmail(email)).toBe('user_name%tag@example.com');
    expect(emailEquals(email)).toEqual({
      equals: 'user\\_name\\%tag@example.com',
      mode: 'insensitive',
    });
    expect(emailEquals('a\\b@example.com').equals).toBe('a\\\\b@example.com');
  });

  it('r9 H7: escapes LIKE wildcards for searches and counts only literal characters', () => {
    expect(escapeLikePattern('50%_off\\x')).toBe('50\\%\\_off\\\\x');
    expect(literalSearchLength('___')).toBe(0);
    expect(literalSearchLength(' %a_ ')).toBe(1);
    expect(literalSearchLength('fe-77')).toBe(5);
  });
});
