/**
 * The Facebook permissions the Meta Ads connection needs. Source: Meta's Marketing API documentation.
 *  - ads_management: create and change campaigns, ad sets, creatives and ads
 *  - ads_read: read results and insights
 * business_management is not needed for an ad account the person can already see, and is neither required nor touched.
 */
export const ADS_REQUIRED_PERMISSIONS = ['ads_management', 'ads_read'] as const;

const WHAT_IT_DOES: Record<(typeof ADS_REQUIRED_PERMISSIONS)[number], string> = {
  ads_management: 'create and manage ads',
  ads_read: 'read ad results',
};

export function checkAdsPermissions(granted: string[] | undefined): { granted: string[]; missing: string[] } {
  const have = new Set((granted ?? []).map((s) => String(s).trim()));
  return { granted: [...have].sort(), missing: ADS_REQUIRED_PERMISSIONS.filter((p) => !have.has(p)) };
}

export function missingAdsPermissionsMessage(missing: string[]): string {
  const parts = missing.map((p) => {
    const what = WHAT_IT_DOES[p as keyof typeof WHAT_IT_DOES];
    return what ? `${p} (to ${what})` : p;
  });
  return `Facebook did not give RealCRM these ads permissions: ${parts.join(', ')}. Check the ads login configuration in your Meta app, then connect the ad account again.`;
}
