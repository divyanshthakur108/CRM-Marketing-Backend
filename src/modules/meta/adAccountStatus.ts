/** Meta's ad account `account_status` codes (Marketing API reference, Ad Account), as words a person can read. */
const LABELS: Record<number, string> = {
  1: 'Active',
  2: 'Disabled',
  3: 'Payment unsettled',
  7: 'Pending risk review',
  8: 'Pending settlement',
  9: 'In grace period',
  100: 'Pending closure',
  101: 'Closed',
  201: 'Active',
  202: 'Closed',
};

export function adAccountStatusLabel(code: number | undefined): string {
  if (code === undefined || code === null) return 'Status not reported';
  return LABELS[code] ?? `Status ${code}`;
}
