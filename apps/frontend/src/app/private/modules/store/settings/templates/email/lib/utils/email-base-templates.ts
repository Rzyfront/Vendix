/**
 * QUI-1131 · Base templates of the visual email designer. The definitions live
 * in the shared contract (`shared/constants/email-base-templates`, mirrored in
 * `libs/shared-types` and the backend); this module keeps the designer imports.
 */

import type { IconName } from '../../../../../../../../shared/components/icon/icons.registry';
import type { EmailBaseTemplateIcon } from '../../../../../../../../shared/constants/email-base-templates';

export * from '../../../../../../../../shared/constants/email-base-templates';

// Compile-time guard: every icon of the shared starting points is registered.
const STARTER_ICONS_ARE_REGISTERED: EmailBaseTemplateIcon extends IconName ? true : never = true;
void STARTER_ICONS_ARE_REGISTERED;
