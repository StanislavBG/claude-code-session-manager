'use strict';

/**
 * missionLoopSwitch.cjs — the one place that says whether this build runs
 * mission loops. While it is off, creating a PRD with a `mission` brief is
 * refused: without the loop the brief would be accepted and the PRD would run
 * as an ordinary one-pass job, with no judge and no rounds.
 *
 * On since 2026-12-25, when the whole loop was on main and its validators had
 * passed. Turn it off here if a build must not run mission loops. Everything
 * that announces the feature asks missionLoopReady(); no second flag.
 */
const MISSION_LOOP_READY = true;

const MISSION_LOOP_NOT_READY_ERROR =
  'mission: this build of Session Manager cannot run a mission loop yet — plan the piece as ordinary PRDs';

let testOverride = null;

function missionLoopReady() {
  return testOverride ?? MISSION_LOOP_READY;
}

/** Tests only: true or false forces the answer, null goes back to the constant. */
function setMissionLoopReadyForTest(value) {
  testOverride = value;
}

module.exports = { missionLoopReady, setMissionLoopReadyForTest, MISSION_LOOP_NOT_READY_ERROR };
