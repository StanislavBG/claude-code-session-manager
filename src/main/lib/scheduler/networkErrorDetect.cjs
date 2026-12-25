'use strict';

/**
 * networkErrorDetect.cjs — the one list of texts that mean "no network". Used for a
 * job's log (scheduler.cjs detectNetworkErrorInLog) and a judge's output
 * (missionJudge.cjs). Callers decide first that the run failed: a run that worked
 * may name these codes too.
 */

const NETWORK_ERROR_TEXT = [/ENOTFOUND/, /ECONNREFUSED/, /ETIMEDOUT/, /EAI_AGAIN/, /network is unreachable/i];

function hasNetworkErrorText(text) {
  return NETWORK_ERROR_TEXT.some((re) => re.test(String(text ?? '')));
}

module.exports = { hasNetworkErrorText };
