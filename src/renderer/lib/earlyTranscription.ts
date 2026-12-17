/**
 * Early transcription (rules adapted from FreeFall audio/early.py, MIT):
 * once the speaker has been quiet for `pauseMs`, transcribe what was said so
 * far. If the segment then ends with only quiet after that point, that
 * transcript is the answer; if speech resumes, throw it away. Resuming is
 * judged more strictly (threshold + RESUME_MARGIN) than speech is found.
 * Pure — no DOM, no worker.
 */

export const RESUME_MARGIN = 0.1

export interface PauseTrackerOptions {
  negativeThreshold: number
  pauseMs?: number
  frameSamples?: number
  sampleRate?: number
}

export interface PauseTrackerStep {
  /** Sample index where the current quiet run began, or null when not in a pause. */
  pauseStartedAtSample: number | null
  /** True exactly once per segment, on the frame that completes pauseMs of quiet. */
  fire: boolean
}

export interface PauseTracker {
  push(isSpeechProb: number): PauseTrackerStep
  reset(): void
}

export function createPauseTracker({
  negativeThreshold,
  pauseMs = 350,
  frameSamples = 512,
  sampleRate = 16000,
}: PauseTrackerOptions): PauseTracker {
  const frameMs = (frameSamples / sampleRate) * 1000
  let samples = 0
  let quietFrames = 0
  let pauseStart: number | null = null
  let fired = false

  return {
    push(isSpeechProb: number): PauseTrackerStep {
      const frameStart = samples
      samples += frameSamples
      if (isSpeechProb < negativeThreshold) {
        if (quietFrames === 0) pauseStart = frameStart
        quietFrames += 1
      } else {
        quietFrames = 0
        pauseStart = null
      }
      let fire = false
      if (!fired && quietFrames > 0 && quietFrames * frameMs >= pauseMs) {
        fired = true
        fire = true
      }
      return { pauseStartedAtSample: pauseStart, fire }
    },
    reset(): void {
      samples = 0
      quietFrames = 0
      pauseStart = null
      fired = false
    },
  }
}

/** True when a frame counts as the speaker talking again after the early run. */
export function isResumedSpeech(isSpeechProb: number, positiveSpeechThreshold: number): boolean {
  return isSpeechProb >= positiveSpeechThreshold + RESUME_MARGIN
}

export interface EarlyDecisionInput {
  earlyResult: string | null | undefined
  pauseStartedAtSample: number | null
  segmentEndSample: number
  resumedSpeech: boolean
}

export type EarlyDecision = 'use-early' | 'transcribe-full'

export function earlyDecision({ earlyResult, resumedSpeech }: EarlyDecisionInput): EarlyDecision {
  if (earlyResult == null || resumedSpeech) return 'transcribe-full'
  return 'use-early'
}
