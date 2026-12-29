// Pure unit tests for the on-device acoustic Auto-Tuner v2 (auto-tuner.js).
import assert from 'node:assert/strict';
import { DEFAULTS } from '../settings.js';
import { hasEnoughAcousticData, recommendTuning } from '../auto-tuner.js';

const makeFrames = (count, fn) => Array.from({ length: count }, (_, i) => fn(i));

// 1. Silence / no audio should refuse cleanly instead of scrambling settings.
const silent = recommendTuning(makeFrames(40, () => ({
  preDb: -120, postDb: -120, preSubDb: -120, subDb: -120, warmDb: -120, midDb: -120, presDb: -120, sibDb: -120,
  clickDuckDb: 0, agcGainDb: 0, perfAvgMs: 2.5, perfUnderruns: 0,
})), DEFAULTS);
assert.equal(silent.ok, false);
assert.equal(silent.reason, 'no-audio');

// 2. Music/gameplay-only audio silenced by AI (no human voice speaking) must NOT
//    fall back to −120 dB bands and hallucinate "Bright mic / De-esser / Auto-level".
const musicOnlyFrames = makeFrames(70, () => ({
  preDb: -32, postDb: -120, preSubDb: -36, subDb: -120, warmDb: -120, midDb: -120, presDb: -120, sibDb: -120,
  clickDuckDb: 0, agcGainDb: 0, perfAvgMs: 4.5, perfUnderruns: 0,
}));
const musicOnlyRes = recommendTuning(musicOnlyFrames, DEFAULTS);
assert.equal(musicOnlyRes.ok, false);
assert.equal(musicOnlyRes.reason, 'no-speech');
assert.equal(hasEnoughAcousticData(musicOnlyFrames, DEFAULTS, 3500), false);

// 3. Isolated single-frame (50 ms) combat grunts/clicks with no real voice must still be rejected.
const gruntOnlyFrames = makeFrames(60, (i) => {
  const isBlip = i === 10 || i === 28 || i === 46;
  return {
    preDb: -28,
    postDb: isBlip ? -36 : -118,
    preSubDb: -30,
    subDb: isBlip ? -42 : -120,
    warmDb: isBlip ? -38 : -120,
    midDb: isBlip ? -35 : -120,
    presDb: -60,
    sibDb: -75,
    clickDuckDb: isBlip ? 20 : 0,
    agcGainDb: 0,
    perfAvgMs: 4.1,
    perfUnderruns: 0,
  };
});
const gruntRes = recommendTuning(gruntOnlyFrames, DEFAULTS);
assert.equal(gruntRes.ok, false);
assert.equal(gruntRes.reason, 'no-speech');

// 4. Loud jazz / PoE2 bleed stream (starting from Lite AI!): quiet voice + heavy music
//    with intermittent −41 dB leaked jazz/grunt bursts in pauses.
const loudJazzFrames = makeFrames(70, (i) => {
  const phase = i % 14;
  const isSpeech = phase < 6;
  const isBleedBurst = phase === 9 || phase === 11;
  const postDb = isSpeech ? -30 : isBleedBurst ? -41 : -64;
  const midDb = isSpeech ? -27 : isBleedBurst ? -42 : -68;
  return {
    preDb: -16, // loud jazz + gameplay
    postDb,
    preSubDb: -18, // loud bass/kick
    subDb: isSpeech ? -35 : -55,
    warmDb: isSpeech ? -38 : -62, // thin mic
    midDb,
    presDb: isSpeech ? -46 : -68, // muffled mic
    sibDb: isSpeech ? -34 : -72, // sibilant
    clickDuckDb: (i === 12 || i === 40) ? 18 : 0,
    agcGainDb: 0,
    perfAvgMs: 2.0,
    perfUnderruns: 0,
  };
});
const jazzRes = recommendTuning(loudJazzFrames, { ...DEFAULTS, aiModel: 'lite' });
assert.equal(jazzRes.ok, true);
assert.equal(jazzRes.settings.aiModel, 'studio', 'should auto-upgrade Lite AI -> Studio AI when heavy music bleeds');
assert.equal(jazzRes.settings.removal, 100);
assert.equal(jazzRes.settings.cleanup, true);
assert.equal(jazzRes.settings.cleanupAmount, 100);
assert.equal(jazzRes.settings.postFilter, 100, 'heavy bleed should push postFilter to 100%');
assert.equal(jazzRes.settings.lowCutHz, 140);
assert.equal(jazzRes.settings.deReverb, 40, 'heavy harmonic bleed should engage tail trim de-reverb');
assert.equal(jazzRes.settings.gateStrength, 75, 'heavy bleed should engage strong gap-targeted bleed gate');
assert.ok(jazzRes.settings.gateThresholdDb <= -36 && jazzRes.settings.gateThresholdDb >= -46, `gate threshold ${jazzRes.settings.gateThresholdDb} should sit safely between −41 dB bleed and −30 dB speech`);
assert.equal(jazzRes.settings.autoLevel, false, 'must NOT enable Auto-level when heavy bleed would be amplified in pauses');
assert.ok(jazzRes.settings.boost >= 115 && jazzRes.settings.boost <= 145, 'should use safe fixed boost instead of Auto-level');
assert.equal(hasEnoughAcousticData(loudJazzFrames, { ...DEFAULTS, aiModel: 'lite' }, 3100), true);

// 5. Noisy stream with clean silenced pauses: heavy background cleanly removed,
//    slow room echo, thin/muffled/sibilant quiet voice, clicks -> Auto-level IS safe!
const cleanPauseNoisyFrames = makeFrames(60, (i) => {
  const phase = i % 10;
  const isSpeech = phase < 6;
  const midDb = isSpeech ? -28 : phase === 6 ? -30.5 : phase === 7 ? -32.2 : -82;
  const postDb = isSpeech ? -31 : phase < 8 ? -35 : -88; // cleanly silenced pauses
  return {
    preDb: -14,
    postDb,
    preSubDb: -20,
    subDb: -34,
    warmDb: -39,
    midDb,
    presDb: -47,
    sibDb: isSpeech ? -35 : -85,
    clickDuckDb: (i === 12 || i === 35) ? 20 : 0,
    agcGainDb: 0,
    perfAvgMs: 3.1,
    perfUnderruns: 0,
  };
});
const noisyRes = recommendTuning(cleanPauseNoisyFrames, DEFAULTS);
assert.equal(noisyRes.ok, true);
assert.equal(noisyRes.settings.removal, 100);
assert.equal(noisyRes.settings.cleanup, true);
assert.equal(noisyRes.settings.postFilter, 85);
assert.equal(noisyRes.settings.lowCutHz, 140);
assert.equal(noisyRes.settings.warmthDb, 2.5);
assert.equal(noisyRes.settings.clarityDb, 4.5);
assert.equal(noisyRes.settings.deEsser, 65);
assert.equal(noisyRes.settings.deReverb, 65);
assert.equal(noisyRes.settings.gateStrength, 0);
assert.equal(noisyRes.settings.clickGuardSensitivity, 3.2);
assert.equal(noisyRes.settings.clickGuardStrength, 115);
assert.equal(noisyRes.settings.autoLevel, true, 'Auto-level is safe when pauses are cleanly silenced');

// 6. Clean dry studio voice: crisp bright mic, no music, dry pauses, steady comfortable loudness.
const cleanFrames = makeFrames(60, (i) => {
  const phase = i % 10;
  const isSpeech = phase < 6;
  const midDb = isSpeech ? -22 : phase === 6 ? -36 : -68;
  return {
    preDb: isSpeech ? -18 : -68,
    postDb: isSpeech ? -19 : -70,
    preSubDb: -38,
    subDb: -45,
    warmDb: -24,
    midDb,
    presDb: -25,
    sibDb: -44,
    clickDuckDb: 0,
    agcGainDb: 0,
    perfAvgMs: 2.4,
    perfUnderruns: 0,
  };
});
const cleanRes = recommendTuning(cleanFrames, DEFAULTS);
assert.equal(cleanRes.ok, true);
assert.equal(cleanRes.settings.cleanup, false, 'clean voice should skip unnecessary GTCRN double pass');
assert.equal(cleanRes.settings.postFilter, 55);
assert.equal(cleanRes.settings.lowCutHz, 80);
assert.equal(cleanRes.settings.warmthDb, 0);
assert.equal(cleanRes.settings.clarityDb, 1.0);
assert.equal(cleanRes.settings.deEsser, 0);
assert.equal(cleanRes.settings.deReverb, 0);
assert.equal(cleanRes.settings.gateStrength, 0);
assert.equal(cleanRes.settings.autoLevel, false);
assert.equal(cleanRes.settings.boost, 100);

// 7. Studio AI CPU overload recommends Lite AI.
const cpuFrames = cleanFrames.map((f) => ({ ...f, perfAvgMs: 9.4, perfUnderruns: 5 }));
const cpuRes = recommendTuning(cpuFrames, { ...DEFAULTS, aiModel: 'studio', lowLatency: true });
assert.equal(cpuRes.ok, true);
assert.equal(cpuRes.settings.aiModel, 'lite');
assert.equal(cpuRes.settings.lowLatency, false);

// 8. EQ/boost/AGC compensation prevents double-counting when run with non-default boost/EQ/AGC.
const boostedFrames = cleanFrames.map((f) => ({
  ...f,
  postDb: f.postDb + 3.52 + 6.0, // +150% boost + 6 dB live AGC
  warmDb: f.warmDb + 3.52 + 6.0 + 3.0,
  presDb: f.presDb + 3.52 + 6.0 + 2.5,
  midDb: f.midDb + 3.52 + 6.0,
  agcGainDb: 6.0,
}));
const compRes = recommendTuning(boostedFrames, { ...DEFAULTS, boost: 150, warmthDb: 3.0, clarityDb: 2.5, autoLevel: true });
assert.equal(compRes.ok, true);
assert.equal(compRes.settings.warmthDb, 0, 'warmth offset should be compensated instead of double-counted');
assert.equal(compRes.settings.boost, 100, 'boost + AGC offset should be compensated');

console.log('auto-tuner tests OK — silence/no-speech/grunt guards, loud-jazz bleed + Studio upgrade, clean/CPU profiles, EQ/boost/AGC compensation');
