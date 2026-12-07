/**
 * Text that accompanies a shared/copied ad (QUI-459).
 *
 * Never the ad's `image_url`: it is a signed S3 URL that expires in minutes,
 * so pasting it later gives a dead link. The post copy (which already carries
 * the store CTA) is preferred; the title is the last resort.
 */
export function adShareText(creative: {
  title?: string | null;
  post_copy?: string | null;
}): string {
  return creative.post_copy?.trim() || creative.title?.trim() || '';
}
