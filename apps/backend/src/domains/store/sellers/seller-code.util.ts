import { Prisma, user_state_enum } from '@prisma/client';
import { registerDecorator, ValidationOptions } from 'class-validator';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

/**
 * QUI-1284 · Código de vendedor. Vive en `store_users`: pertenece a la persona
 * EN una tienda y es único allí (índice parcial). Identifica a quien vendió; no
 * es una contraseña ni da permisos.
 */
export const SELLER_CODE_MAX_LENGTH = 20;
export const SELLER_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,19}$/;
export const SELLER_CODE_MESSAGE =
  'El código de vendedor usa solo letras, números, guion y guion bajo (máximo 20)';

const UNIQUE_INDEX = 'store_users_store_id_seller_code_key';

type MembershipDb = Pick<Prisma.TransactionClient, 'store_users'>;

/** `@Transform` de los DTO: sin espacios y en mayúsculas; vacío = sin código. */
export function normalizeSellerCodeInput({ value }: { value: unknown }): unknown {
  if (typeof value !== 'string') return value;
  return value.trim().toUpperCase() || null;
}

export function IsSellerCode(options?: ValidationOptions) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'isSellerCode',
      target: target.constructor,
      propertyName,
      options: { message: SELLER_CODE_MESSAGE, ...options },
      validator: {
        validate: (value: unknown) =>
          typeof value === 'string' && SELLER_CODE_PATTERN.test(value),
      },
    });
}

/**
 * Personal de la tienda. Los clientes también son `store_users`, así que se
 * exige al menos un rol distinto de `customer` (mismo criterio que
 * `staffLookup`).
 */
export const STAFF_USER_WHERE = {
  user_roles: { some: { roles: { name: { not: 'customer' } } } },
} satisfies Prisma.usersWhereInput;

export interface SellerIdentity {
  id: number;
  first_name: string;
  last_name: string;
}

/**
 * Dueño ACTIVO de un código en ESTA tienda. Un código inexistente y uno de
 * persona inactiva se distinguen en el mensaje, sin revelar a quién pertenece.
 */
export async function findActiveSellerByCode(
  db: MembershipDb,
  storeId: number,
  rawCode: string,
): Promise<SellerIdentity> {
  const code = rawCode.trim().toUpperCase();
  const row = code
    ? await db.store_users.findFirst({
        where: { store_id: storeId, seller_code: code, user: STAFF_USER_WHERE },
        select: {
          user: {
            select: { id: true, first_name: true, last_name: true, state: true },
          },
        },
      })
    : null;
  if (!row) {
    throw new VendixHttpException(ErrorCodes.SELLER_CODE_NOT_FOUND_001);
  }
  if (row.user.state !== user_state_enum.active) {
    throw new VendixHttpException(ErrorCodes.SELLER_CODE_INACTIVE_001);
  }
  const { id, first_name, last_name } = row.user;
  return { id, first_name, last_name };
}

/** Persona activa del personal de ESTA tienda; `null` si ya no lo es. */
export async function activeSellerOrNull(
  db: MembershipDb,
  storeId: number,
  userId: number,
): Promise<SellerIdentity | null> {
  const row = await db.store_users.findFirst({
    where: {
      store_id: storeId,
      user_id: userId,
      user: { ...STAFF_USER_WHERE, state: user_state_enum.active },
    },
    select: { user: { select: { id: true, first_name: true, last_name: true } } },
  });
  return row?.user ?? null;
}

/** Igual, pero obligatoria (corrección de vendedor por id). */
export async function findActiveSellerById(
  db: MembershipDb,
  storeId: number,
  userId: number,
): Promise<SellerIdentity> {
  const seller = await activeSellerOrNull(db, storeId, userId);
  if (!seller) throw new VendixHttpException(ErrorCodes.SELLER_INVALID_001);
  return seller;
}

function holderOf(db: MembershipDb, storeId: number, userId: number | null, code: string) {
  return db.store_users.findFirst({
    where: {
      store_id: storeId,
      seller_code: code,
      ...(userId ? { user_id: { not: userId } } : {}),
    },
    select: {
      id: true,
      user: { select: { first_name: true, last_name: true, state: true } },
    },
  });
}

function throwTaken(user?: { first_name: string; last_name: string } | null): never {
  const owner = user ? `${user.first_name} ${user.last_name}`.trim() : '';
  throw new VendixHttpException(
    ErrorCodes.SELLER_CODE_TAKEN_001,
    owner
      ? `Ese código de vendedor ya pertenece a ${owner}`
      : 'Ese código de vendedor ya lo tiene otra persona de la tienda',
    owner ? { owner } : undefined,
  );
}

/** 409 con el nombre del dueño. Una persona archivada no cuenta. */
export async function assertSellerCodeFree(
  db: MembershipDb,
  storeId: number,
  userId: number | null,
  code: string | null | undefined,
): Promise<void> {
  if (!code) return;
  const holder = await holderOf(db, storeId, userId, code);
  if (holder && holder.user.state !== user_state_enum.archived) {
    throwTaken(holder.user);
  }
}

/** Guarda el código ya normalizado (null lo quita). Una persona archivada lo cede. */
export async function saveSellerCode(
  db: MembershipDb,
  storeId: number,
  userId: number,
  code: string | null,
): Promise<void> {
  if (code) {
    const holder = await holderOf(db, storeId, userId, code);
    if (holder && holder.user.state !== user_state_enum.archived) {
      throwTaken(holder.user);
    }
    if (holder) {
      await db.store_users.update({
        where: { id: holder.id },
        data: { seller_code: null },
      });
    }
  }
  try {
    await db.store_users.update({
      where: { store_id_user_id: { store_id: storeId, user_id: userId } },
      data: { seller_code: code },
    });
  } catch (error) {
    // Dos guardados a la vez: decide el índice.
    if (isSellerCodeTaken(error)) throwTaken();
    throw error;
  }
}

/** P2002 del índice; el adaptador de pg lo nombra en distintos lugares. */
function isSellerCodeTaken(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; meta?: unknown } | null;
  if (e?.code !== 'P2002') return false;
  const text = `${JSON.stringify(e.meta ?? {})} ${String(e.message ?? '')}`;
  return text.includes(UNIQUE_INDEX) || text.includes('seller_code');
}
