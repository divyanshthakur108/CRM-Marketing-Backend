/** Organization states that lock every member out (case-insensitive: older data mixes ACTIVE/active) */
export const isOrganizationBlocked = (status?: string | null): boolean =>
  ['DISABLED', 'SUSPENDED'].includes(String(status ?? '').toUpperCase());

/** A disabled user cannot use any session, including one that was already issued */
export const isUserBlocked = (status?: string | null): boolean => String(status ?? '').toLowerCase() === 'disabled';
