/**
 * The Facebook permissions a connected Page needs before RealCRM may publish a Reel for it.
 * Source: Meta's Page Reels API documentation. pages_manage_metadata and business_management are NOT needed for Reels;
 * they may be granted and are never checked or removed here.
 */
export const REEL_REQUIRED_PERMISSIONS = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'] as const;

const WHAT_IT_DOES: Record<(typeof REEL_REQUIRED_PERMISSIONS)[number], string> = {
  pages_show_list: 'find your Page',
  pages_read_engagement: 'read the Page and check a Reel after it is sent',
  pages_manage_posts: 'publish the Reel',
};

export interface PermissionCheckResult {
  granted: string[];
  missing: string[];
}

/** Which of the required permissions are not in what Facebook reports as granted */
export function checkReelPermissions(granted: string[] | undefined): PermissionCheckResult {
  const have = new Set((granted ?? []).map((s) => String(s).trim()));
  return { granted: [...have].sort(), missing: REEL_REQUIRED_PERMISSIONS.filter((p) => !have.has(p)) };
}

/** A plain sentence naming each missing permission and what RealCRM needs it for */
export function missingPermissionsMessage(missing: string[]): string {
  const parts = missing.map((p) => {
    const what = WHAT_IT_DOES[p as keyof typeof WHAT_IT_DOES];
    return what ? `${p} (to ${what})` : p;
  });
  return `Facebook did not give RealCRM these permissions: ${parts.join(', ')}. Reconnect Facebook and allow them.`;
}
