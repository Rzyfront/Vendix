import {
  StoreAddressPayload,
  StoreListItem,
  UpdateStoreDto,
} from '../interfaces/store.interface';

/** Values emitted by `StoreEditModalComponent.onSubmit`. */
export interface StoreEditFormValue {
  name: string;
  status: string;
  logoUrl?: string | null;
  address?: StoreAddressPayload | null;
}

/**
 * Builds the PATCH body for `PATCH /organization/stores/:id` from the
 * "Editar Tienda" modal (QUI-1076).
 *
 * Only fields the modal really edits and the backend `UpdateStoreDto`
 * accepts are sent. Anything else (store_type, slug, domain, ...) is left
 * out so the backend keeps the stored value instead of overwriting it.
 */
export function buildStoreUpdatePayload(
  formValue: StoreEditFormValue,
  original: Pick<StoreListItem, 'logo_url'>,
): UpdateStoreDto {
  const payload: UpdateStoreDto = {
    name: formValue.name,
    is_active: formValue.status === 'active',
  };

  if (formValue.address) {
    payload.address = formValue.address;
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
