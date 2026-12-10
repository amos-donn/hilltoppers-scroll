import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampIndex,
  stepTarget,
  offsetFor,
  indexFromOffset,
  acceptsStep,
  innerCanScroll,
} from '../public/snap.js';

test('one flick moves exactly one post, in both directions', () => {
  assert.equal(stepTarget(0, 1, 12), 1);
  assert.equal(stepTarget(5, 1, 12), 6);
  assert.equal(stepTarget(5, -1, 12), 4);
  // Speed is not an input: a hard flick and a soft flick land the same place.
  assert.equal(stepTarget(5, 0.2, 12), 6);
  assert.equal(stepTarget(5, 900, 12), 6);
  assert.equal(stepTarget(5, -900, 12), 4);
});

test('a flick never overshoots the ends or leaves the deck', () => {
  assert.equal(stepTarget(0, -1, 12), 0);
  assert.equal(stepTarget(11, 1, 12), 11);
  assert.equal(stepTarget(11, 40, 12), 11);
  assert.equal(stepTarget(-3, 1, 12), 1);
  assert.equal(clampIndex(99, 12), 11);
  assert.equal(clampIndex(Number.NaN, 12), 0);
  assert.equal(clampIndex(0, 0), 0);
});

test('a post sits on a whole screen: offsets are exact multiples', () => {
  for (const height of [320, 568, 667, 800, 932, 1280]) {
    for (let index = 0; index < 12; index += 1) {
      assert.equal(offsetFor(index, height), index * height);
      assert.equal(indexFromOffset(index * height, height, 12), index);
    }
  }
  assert.equal(indexFromOffset(0, 800, 12), 0);
  assert.equal(indexFromOffset(4000, 800, 12), 5);
});

test('a half-way position settles on one post, never between two', () => {
  assert.equal(indexFromOffset(799, 800, 12), 1);
  assert.equal(indexFromOffset(401, 800, 12), 1);
  assert.equal(indexFromOffset(399, 800, 12), 0);
  assert.equal(indexFromOffset(99999, 800, 12), 11);
});

test('the deck stays locked while a wheel gesture is still arriving', () => {
  let state = { locked: false, lastStepAt: 0 };
  assert.equal(acceptsStep(state, 1000), true);

  state = { locked: true, lastStepAt: 1000 };
  // Momentum events keep coming for a second after the flick.
  for (let now = 1016; now <= 1600; now += 16) {
    assert.equal(acceptsStep(state, now), false);
  }
});

test('a new gesture is accepted again after the lock clears and the hold passes', () => {
  const state = { locked: false, lastStepAt: 1000 };
  assert.equal(acceptsStep(state, 1200), false);
  assert.equal(acceptsStep(state, 1449), false);
  assert.equal(acceptsStep(state, 1450), true);
  assert.equal(acceptsStep(state, 5000), true);
});

test('an expanded caption keeps its own scroll until it runs out', () => {
  const box = { scrollTop: 0, scrollHeight: 600, clientHeight: 200 };
  assert.equal(innerCanScroll(box, 1), true);
  assert.equal(innerCanScroll(box, -1), false);

  const bottom = { scrollTop: 400, scrollHeight: 600, clientHeight: 200 };
  assert.equal(innerCanScroll(bottom, 1), false);
  assert.equal(innerCanScroll(bottom, -1), true);

  const fits = { scrollTop: 0, scrollHeight: 200, clientHeight: 200 };
  assert.equal(innerCanScroll(fits, 1), false);
  assert.equal(innerCanScroll(fits, -1), false);
});
