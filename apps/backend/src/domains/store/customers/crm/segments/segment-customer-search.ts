import { Prisma } from '@prisma/client';
import { escapeLike } from '../../../../../common/utils/search-text.util';

/** Longest search text the API accepts. */
export const SEGMENT_SEARCH_MAX_LENGTH = 100;
/** Words of the text that must match; the rest are ignored. */
const SEARCH_WORDS_MAX = 8;
/** Shortest stored phone compared against a longer one with country code. */
const FULL_PHONE_MIN_DIGITS = 8;
/** `57`, `593`, `0057`…: digits a country code can add before the phone. */
const COUNTRY_CODE_MAX_DIGITS = 5;

/** Only digits and the separators people write in phones and documents. */
const NUMERIC_TEXT = /^[+\d\s().,-]*\d[+\d\s().,-]*$/;

const digitsOf = (value: string) => value.replace(/\D/g, '');

/** Lowercase and without accents (`ñ` stays), like the POS search. */
const fold = (value: Prisma.Sql) => Prisma.sql`lower(public.immutable_unaccent(${value}))`;
const contains = (haystack: Prisma.Sql, text: string) =>
  Prisma.sql`${haystack} LIKE ${fold(Prisma.sql`${`%${escapeLike(text)}%`}::text`)} ESCAPE '\\'`;

const NAME = Prisma.sql`concat_ws(' ', u."first_name", u."last_name", u."legal_name")`;
const TEXT = fold(Prisma.sql`concat_ws(' ', u."first_name", u."last_name", u."legal_name", u."email")`);
const COMPACT_NAME = fold(Prisma.sql`regexp_replace(${NAME}, '\\s', '', 'g')`);
/** With its verification digit, so a NIT is found with and without it. */
const DOCUMENT = Prisma.sql`regexp_replace(
  lower(concat(u."document_number", u."verification_digit")), '[^a-z0-9]', '', 'g')`;
const PHONE = Prisma.sql`regexp_replace(COALESCE(u."phone", ''), '[^0-9]', '', 'g')`;

function documentMatches(text: string): Prisma.Sql {
  const document = text.toLowerCase().replace(/[^a-z0-9]/g, '');
  return Prisma.sql`${DOCUMENT} LIKE ${`%${document}%`}::text`;
}

/**
 * The phone contains the digits, or the digits are that same phone with a
 * country code the store did not save (`+57 300…` finds `300…`).
 */
function phoneMatches(text: string): Prisma.Sql {
  const digits = digitsOf(text);
  const options = [Prisma.sql`${PHONE} LIKE ${`%${digits}%`}::text`];
  // «+57 30» while typing: the code is there but the phone is not complete.
  const withoutCode = /^\s*(?:\+|00)\s*57/.test(text) ? digits.replace(/^(?:00)?57/, '') : '';
  if (withoutCode) options.push(Prisma.sql`${PHONE} LIKE ${`%${withoutCode}%`}::text`);
  if (digits.length > FULL_PHONE_MIN_DIGITS) {
    options.push(Prisma.sql`(
      length(${PHONE}) BETWEEN ${Math.max(FULL_PHONE_MIN_DIGITS, digits.length - COUNTRY_CODE_MAX_DIGITS)}::int
                           AND ${digits.length - 1}::int
      AND right(${digits}::text, length(${PHONE})) = ${PHONE}
    )`);
  }
  return Prisma.sql`(${Prisma.join(options, ' OR ')})`;
}

/**
 * Condition over `users u` for the text typed in a segment: name, business
 * name, document, phone or email, ignoring case, accents, spaces and the
 * phone's country code. A number is one single value; words match in any
 * order. `null` when there is nothing to search.
 */
export function segmentCustomerSearch(search: string | null | undefined): Prisma.Sql | null {
  const text = (search ?? '').normalize('NFC').trim();
  if (!text) return null;
  if (NUMERIC_TEXT.test(text)) {
    return Prisma.sql`(${documentMatches(text)} OR ${phoneMatches(text)} OR ${contains(TEXT, text)})`;
  }

  const words = text.split(/\s+/).slice(0, SEARCH_WORDS_MAX);
  const everyWord = words.map((word) => {
    const options = [contains(TEXT, word)];
    if (/\d/.test(word) && !word.includes('@')) options.push(documentMatches(word));
    if (NUMERIC_TEXT.test(word)) options.push(phoneMatches(word));
    return Prisma.sql`(${Prisma.join(options, ' OR ')})`;
  });
  const options = [
    Prisma.sql`(${Prisma.join(everyWord, ' AND ')})`,
    contains(COMPACT_NAME, text.replace(/\s+/g, '')),
  ];
  // «AB 123 456»: letters and digits of one document written with spaces.
  if (/\d/.test(text) && !text.includes('@')) options.push(documentMatches(text));
  return Prisma.sql`(${Prisma.join(options, ' OR ')})`;
}
