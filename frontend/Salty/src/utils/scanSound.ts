let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new Ctor()
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {
      // Ignore autoplay resume errors.
    })
  }
  return sharedAudioCtx
}

function playTone(
  ctx: AudioContext,
  frequencyHz: number,
  startOffsetSec: number,
  durationSec: number,
  type: OscillatorType,
  peakGain: number,
): void {
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  const start = ctx.currentTime + startOffsetSec
  const end = start + durationSec

  osc.type = type
  osc.frequency.setValueAtTime(frequencyHz, start)

  gain.gain.setValueAtTime(0.0001, start)
  gain.gain.exponentialRampToValueAtTime(peakGain, start + 0.008)
  gain.gain.exponentialRampToValueAtTime(0.0001, end)

  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(start)
  osc.stop(end + 0.01)
}

export function playScanSuccessBeep(): void {
  try {
    const ctx = getAudioContext()
    if (!ctx) return
    playTone(ctx, 1200, 0, 0.08, 'sine', 0.16)
  } catch {
    // Audio feedback is best-effort and must never break checkout.
  }
}

export function playScanErrorBuzz(): void {
  try {
    const ctx = getAudioContext()
    if (!ctx) return
    playTone(ctx, 280, 0, 0.11, 'square', 0.09)
    playTone(ctx, 280, 0.18, 0.11, 'square', 0.09)
  } catch {
    // Audio feedback is best-effort and must never break checkout.
  }
}
