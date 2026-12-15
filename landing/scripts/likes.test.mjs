import test from 'node:test';
import assert from 'node:assert/strict';
import { animateHeart, fillOffsets, nextScore, play, showReaction } from '../src/likes.js';

test('the side heart appears after the first scroll and stays reachable on short pages', () => {
  assert.equal(showReaction(0, 8000), false);
  assert.equal(showReaction(48, 8000), true);
  assert.equal(showReaction(4136, 8000), true);
  assert.equal(showReaction(0, 32), true);
});

test('ordinary taps only scale the heart slightly without replacing hover or spawning confetti', () => {
  const icon = { animate: (frames, options) => ({ frames, options }) };
  const { frames, options } = animateHeart(icon, false);
  assert.deepEqual(frames, { scale: ['1', '1.025', '1'] });
  assert.ok(options.duration <= 200);
});

test('the fill starts below the tip and rises to the top over 16 taps', () => {
  assert.equal(fillOffsets.length, 17);
  assert.ok(fillOffsets[0] + 3 > 54);
  // At the centre of the heart, the surface is 3 units below the offset.
  assert.ok(Math.abs(fillOffsets[1] + 3 - 35.3) < .1);
  assert.ok(Math.abs(fillOffsets[4] + 3 - 25) < .1);
  assert.ok(fillOffsets.slice(1).every((y, i) => y < fillOffsets[i]));
  assert.ok(fillOffsets.at(-1) + 5.5 <= 3);
});

test('only one tap earns the finale and subsequent taps have no new score', () => {
  let score = 0;
  for (let i = 1; i <= 16; i++) {
    score = nextScore(score);
    assert.equal(score, i);
  }
  assert.equal(nextScore(score), null);
  assert.equal(nextScore('16'), null);
  for (const bad of [null, 'bad', '-1', '2.5']) assert.equal(nextScore(bad), 1);
});

test('taps and finale ascend three C major octaves with the original pitch glide', () => {
  const pitches = [], attacks = [], arrivals = [], starts = [], stops = [];
  const audio = {
    currentTime: 1,
    createOscillator: () => ({
      frequency: {
        setValueAtTime(hz) { attacks.push(hz); },
        exponentialRampToValueAtTime(hz, time) {
          pitches.push(hz);
          arrivals.push(time);
        },
      },
      connect: gain => gain,
      start: t => starts.push(t),
      stop: t => stops.push(t),
    }),
    createGain: () => ({
      gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
    }),
  };
  for (let i = 1; i <= 16; i++) {
    play(audio, i);
    assert.equal(starts[i - 1], audio.currentTime);
    if (i > 1) assert.ok(pitches[i - 1] > pitches[i - 2]);
    if (i < 16) assert.equal(pitches.length, i);
  }
  const offsets = pitches.map(hz => Math.round(12 * Math.log2(hz / 261.63)));
  assert.deepEqual(offsets, [
    0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24, 26,
    28, 29, 31, 33, 35, 36,
  ]);
  assert.ok(pitches.every((hz, i) => attacks[i] === hz * .68 && arrivals[i] === starts[i] + .028));
  assert.ok(starts.slice(16).every((t, i) => t > starts[i + 15]));
  assert.ok(starts.every((t, i) => stops[i] > t && stops[i] < t + 1));
});
