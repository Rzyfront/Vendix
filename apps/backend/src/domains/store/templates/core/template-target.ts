import { print_format_type_enum } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  PRINT_LIBRARY_REF_PREFIX,
  TEMPLATE_CHANNELS,
  printLibraryRef,
  type TemplateChannelKey,
} from './templates.types';

/**
 * A template of the module, addressed as `:channel/:ref` (QUI-1199 P5):
 *
 * - `print/<format_type>`: the format of the store (what it prints today);
 * - `print/lib:<id>`: a library or store print template;
 * - `email/<id>` and `whatsapp/<id>`: the template row.
 */
export type TemplateTarget =
  | { channel: 'print'; kind: 'format'; formatType: print_format_type_enum }
  | { channel: 'print'; kind: 'library'; id: number }
  | { channel: 'email'; id: number }
  | { channel: 'whatsapp'; id: number };

const POSITIVE_ID = /^[1-9]\d{0,9}$/;
const FORMAT_TYPES = new Set<string>(Object.values(print_format_type_enum));

function notFound(): never {
  throw new VendixHttpException(ErrorCodes.TEMPLATE_NOT_FOUND_001);
}

function parseId(raw: string, missing: () => never = notFound): number {
  if (!POSITIVE_ID.test(raw)) missing();
  const id = Number(raw);
  return Number.isSafeInteger(id) && id <= 2_147_483_647 ? id : missing();
}

/**
 * A version id from the URL: anything that is not a positive int4 (letters,
 * zero, or beyond 2147483647, which Postgres cannot even compare) is a version
 * that does not exist, 404 `TEMPLATE_VERSION_NOT_FOUND_001`, never a 500.
 */
export function parseTemplateVersionId(raw: string): number {
  return parseId(String(raw ?? '').trim(), () => {
    throw new VendixHttpException(ErrorCodes.TEMPLATE_VERSION_NOT_FOUND_001);
  });
}

/** 404 `TEMPLATE_NOT_FOUND_001` for any channel or reference that cannot exist. */
export function parseTemplateTarget(channel: string, ref: string): TemplateTarget {
  if (!(TEMPLATE_CHANNELS as readonly string[]).includes(channel)) notFound();
  const value = String(ref ?? '').trim();
  switch (channel as TemplateChannelKey) {
    case 'print':
      if (value.startsWith(PRINT_LIBRARY_REF_PREFIX)) {
        return { channel: 'print', kind: 'library', id: parseId(value.slice(PRINT_LIBRARY_REF_PREFIX.length)) };
      }
      if (!FORMAT_TYPES.has(value)) notFound();
      return { channel: 'print', kind: 'format', formatType: value as print_format_type_enum };
    case 'email':
      return { channel: 'email', id: parseId(value) };
    default:
      return { channel: 'whatsapp', id: parseId(value) };
  }
}

/** `template_versions.template_ref` of the target. */
export function templateTargetRef(target: TemplateTarget): string {
  if (target.channel === 'print') {
    return target.kind === 'format' ? target.formatType : printLibraryRef(target.id);
  }
  return String(target.id);
}
