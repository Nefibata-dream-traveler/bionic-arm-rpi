const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../web/vision_math.js');
const p = (x, y, z = 0) => ({ x, y, z });
const close = (a, b, tolerance = 1e-8) => assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);

test('joint flexion gives 0 for straight and 90 for a right angle', () => {
  close(V.bend(p(0, 0), p(0, 1), p(0, 2)), 0);
  close(V.bend(p(0, 0), p(0, 1), p(1, 1)), 90);
});
test('metric joint angle is invariant under rotation, translation and scale', () => {
  const points = [p(0, 0), p(0, 1), p(1, 1)];
  const rotated = points.map(q => p(12 + 0.01 * q.x, 7 + 0.01 * q.z, -4 - 0.01 * q.y));
  close(V.bend(...rotated), V.bend(...points));
});
test('invalid or coincident landmarks are missing data rather than fabricated straight joints', () => {
  assert.equal(V.bend(p(0, 0), p(0, 0), p(1, 0)), null);
  assert.equal(V.bend(p(NaN, 0), p(0, 1), p(1, 0)), null);
  assert.equal(V.fingers([p(0, 0)]), null);
});
test('finger extraction uses MCP/PIP/DIP separately and the thumb has two flexion joints', () => {
  const hand = Array.from({ length: 21 }, () => p(0, 0));
  const chains = [[1,2,3,4],[5,6,7,8],[9,10,11,12],[13,14,15,16],[17,18,19,20]];
  for (const [number, chain] of chains.entries()) chain.forEach((index, i) => { hand[index] = p((2 - number) * .02, (i + 1) * .02); });
  const result = V.fingers(hand);
  assert.equal(result.length, 5);
  assert.equal(result[0].joints[2], null);
  result.forEach(finger => close(finger.curl, 0));
  hand[7] = p(.04, .04); hand[8] = p(.06, .04);
  const index = V.fingers(hand)[1];
  close(index.joints[0], 0); close(index.joints[1], 90); close(index.joints[2], 0);
});
test('open finger spread is not mistaken for MCP flexion', () => {
  const hand = Array.from({ length: 21 }, () => p(0, .01));
  hand[0] = p(0, 0); hand[5] = p(.03, .04); hand[17] = p(-.03, .04);
  hand[6] = p(.06, .06); hand[7] = p(.09, .08); hand[8] = p(.12, .10);
  close(V.fingers(hand)[1].joints[0], 0);
});
test('wrist needs forearm landmarks and separates neutral, flexion and deviation', () => {
  const hand = Array.from({ length: 21 }, () => p(0, .02));
  hand[0] = p(0, 0); hand[9] = p(0, .06); hand[5] = p(.03, .05); hand[17] = p(-.03, .05);
  const neutral = V.wrist(hand, p(0, -.2), p(0, 0), 'right');
  close(neutral.flex, 0); close(neutral.deviation, 0);
  const flex = V.wrist(hand, p(0, -.2, -.2), p(0, 0), 'right');
  close(flex.flex, 45); close(flex.deviation, 0);
  const side = V.wrist(hand, p(-.2, -.2), p(0, 0), 'right');
  close(side.flex, 0); close(side.deviation, -45);
  assert.equal(V.wrist(hand, null, p(0, 0), 'right'), null);
});
test('calibration maps measured open and closed endpoints and rejects a degenerate range', () => {
  const calibration = { open: [12], closed: [92] };
  close(V.mapCurl(12, calibration, 0), 0);
  close(V.mapCurl(52, calibration, 0), 90);
  close(V.mapCurl(92, calibration, 0), 180);
  close(V.mapCurl(12, { open: [12], closed: [12] }, 0), 12);
});
test('mirroring anatomy preserves the flexion sign when handedness is corrected', () => {
  const hand = Array.from({ length: 21 }, () => p(0, .02));
  hand[0] = p(0, 0); hand[9] = p(0, .06); hand[5] = p(.03, .05); hand[17] = p(-.03, .05);
  const mirror = q => p(-q.x, q.y, q.z);
  const right = V.wrist(hand, p(0, -.2, -.2), p(0, 0), 'right');
  const left = V.wrist(hand.map(mirror), mirror(p(0, -.2, -.2)), p(0, 0), 'left');
  close(left.flex, right.flex); close(left.deviation, right.deviation);
});
test('adaptive filter reduces stationary noise and resets after a tracking gap', () => {
  const filter = new V.OneEuro();
  const raw = [], filtered = [];
  for (let i = 0; i < 200; i++) {
    const value = 50 + 2 * Math.sin(i * 2.31);
    raw.push(value); filtered.push(filter.update(value, i / 20));
  }
  assert.ok(V.deviation(filtered.slice(20)) < V.deviation(raw.slice(20)) * .5);
  close(filter.update(120, 12), 120);
  assert.equal(filter.update(NaN, 12.1), null);
});
test('median ignores missing samples and limits isolated spikes', () => {
  close(V.median([10, 90, 11, NaN]), 11);
  assert.equal(V.median([NaN]), null);
});
test('calibration accepts isolated outliers but rejects movement or many outliers', () => {
  close(V.stableMedian([10,10,10,10,10,10,10,160]),10);
  assert.equal(V.stableMedian([0,10,20,30,40,50,60,70]),null);
  assert.equal(V.stableMedian([0,0,0,0,0,100,100,100]),null);
});
