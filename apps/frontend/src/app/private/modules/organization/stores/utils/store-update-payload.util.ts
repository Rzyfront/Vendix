import {
  StoreAddressPayload,
  StoreListItem,
  UpdateStoreDto,
} from '../interfaces/store.interface';
import {
  isUnchangedStoreSlug,
  normalizeStoreSlug,
} from '../../../../../shared/utils/store-slug.util';

/** Values emitted by `StoreEditModalComponent.onSubmit`. */
export interface StoreEditFormValue {
  name: string;
  /** QUI-1003 — slug ya verificado por el modal (o el de siempre). */
  slug?: string;
  status: string;
  logoUrl?: string | null;
  address?: StoreAddressPayload | null;
}

/**
 * Builds the PATCH body for `PATCH /organization/stores/:id` from the
 * "Editar Tienda" modal (QUI-1076).
 *
 * Only fields the modal really edits and the backend `UpdateStoreDto`
 * accepts are sent. Anything else (store_type, domain, ...) is left out so the
 * backend keeps the stored value instead of overwriting it.
 *
 * QUI-1003: the slug is sent only when the user changed it. An unchanged slug
 * (even an old one out of format) never travels, so it never blocks the save.
 */
export function buildStoreUpdatePayload(
  formValue: StoreEditFormValue,
  original: Pick<StoreListItem, 'logo_url'> &
    Partial<Pick<StoreListItem, 'slug'>>,
): UpdateStoreDto {
  const payload: UpdateStoreDto = {
    name: formValue.name,
    is_active: formValue.status === 'active',
  };

  if (formValue.address) {
    payload.address = formValue.address;
  }

  const slug = normalizeStoreSlug(formValue.slug);
  if (slug && !isUnchangedStoreSlug(slug, original.slug)) {
    payload.slug = slug;
  }

  // The modal keeps the stored S3 key in `logoUrl`; only send it when the
  // user uploaded or removed the logo, so an untouched save never rewrites it.
  const originalLogo = original.logo_url || '';
  const logo = formValue.logoUrl || '';
  if (logo !== originalLogo) {
    payload.logo_url = logo || null;
  }

  return payload;
}
