/**
 * Reads the emergency stop. Used by every step that could create, approve, resume or start an ad.
 * It fails CLOSED: if the stop state cannot be read, nothing may start.
 */
import { AdsKillSwitch, killSwitchKey } from '../../models/AdsKillSwitch.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';

export interface StopState {
  stopped: boolean;
  scope?: 'PLATFORM' | 'ORGANIZATION';
  reason?: string;
  since?: Date;
}

export async function readStopState(organizationId: string): Promise<StopState> {
  const engaged = await AdsKillSwitch.find({ key: { $in: [killSwitchKey('PLATFORM'), killSwitchKey('ORGANIZATION', organizationId)] }, engaged: true })
    .select('scope reason engagedAt')
    .lean();
  // the platform switch wins when both are engaged
  const hit = engaged.find((s) => s.scope === 'PLATFORM') ?? engaged[0];
  return hit ? { stopped: true, scope: hit.scope, reason: hit.reason, since: hit.engagedAt } : { stopped: false };
}

/** Throws unless ads may start for this client right now. Pausing and reading results never call this. */
export async function assertAdsNotStopped(organizationId: unknown): Promise<void> {
  let state: StopState;
  try {
    state = await readStopState(String(organizationId));
  } catch (err) {
    logger.error({ message: err instanceof Error ? err.message : 'unknown' }, 'Could not read the Stop All Ads state, refusing to start ads');
    throw new AppError(503, 'ADS_STOP_STATE_UNKNOWN', 'Ads cannot be started because the emergency-stop state could not be checked. Try again shortly.');
  }
  if (state.stopped) {
    const who = state.scope === 'PLATFORM' ? 'the whole platform' : 'this client';
    throw new AppError(423, 'ADS_STOPPED', `All ads are stopped for ${who}. An owner or platform admin must release the stop before anything can be approved or started.`, {
      scope: state.scope,
    });
  }
}
