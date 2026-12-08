export interface CampaignTemplateCandidate {
  id: number;
  status: string;
  category: string;
  is_active: boolean | null;
}

/**
 * QUI-1199 (H28): the template a campaign sends when several share its name and
 * language: approved marketing ones only, an active one before a switched-off one.
 * Shared by the validation (service) and the sending (dispatcher).
 */
export function pickCampaignTemplate<T extends CampaignTemplateCandidate>(rows: T[]): T | null {
  const eligible = rows.filter((row) => row.status === 'APPROVED' && row.category === 'MARKETING');
  return eligible.find((row) => row.is_active !== false) ?? eligible[0] ?? null;
}
