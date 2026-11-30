// Tests for the sync maths: where the movie should be, and how each PC corrects itself.
const assert = require('node:assert/strict');
const { expectedPosition, correction, ClockSync, formatTime } = require('../app/renderer/sync');

const T = 1_000_000; // some server time in ms
const playing = { playing: true, position: 100, at: T };
const paused = { playing: false, position: 100, at: T };

assert.equal(expectedPosition(playing, T + 2500), 102.5);
assert.equal(expectedPosition(playing, T - 1000), 100); // countdown: not started yet
assert.equal(expectedPosition(paused, T + 9999), 100);
console.log('ok  expected position follows the room timeline');

let c = correction(playing, T + 2000, { position: 102 });
assert.deepEqual([c.pause, c.speed, c.seekTo], [false, 1, null]);
console.log('ok  in sync: normal speed');

c = correction(playing, T + 2000, { position: 101.8 }); // 200 ms behind
assert.equal(c.pause, false);
assert.ok(c.speed > 1 && c.speed <= 1.08, `speed ${c.speed}`);
assert.equal(c.seekTo, null);
c = correction(playing, T + 2000, { position: 102.3 }); // 300 ms ahead
assert.ok(c.speed < 1 && c.speed >= 0.92, `speed ${c.speed}`);
console.log('ok  slightly off: gently speeds up or slows down');

c = correction(playing, T + 2000, { position: 95 });
assert.equal(c.seekTo, 102);
console.log('ok  far off: jumps to the right spot');

c = correction(paused, T + 5000, { position: 100.1 });
assert.deepEqual([c.pause, c.seekTo], [true, null]);
c = correction(paused, T + 5000, { position: 90 });
assert.deepEqual([c.pause, c.seekTo], [true, 100]);
console.log('ok  paused: everyone holds the same frame');

c = correction({ playing: true, position: 0, at: T + 3000 }, T + 1000, { position: 0 });
assert.equal(c.pause, true);
console.log('ok  countdown: waits, then all start together');

// Clock sync: server is 5 s ahead, network takes 40 ms each way, one slow outlier.
let local = 0;
const clock = new ClockSync(() => local);
for (const [send, oneWay] of [[0, 40], [1000, 40], [2000, 300], [3000, 40]]) {
  const serverTime = send + oneWay + 5000;
  clock.addSample(send, serverTime, send + oneWay * 2);
}
local = 10_000;
assert.ok(Math.abs(clock.serverNow() - 15_000) < 100, `offset ${clock.offset}`);
assert.ok(clock.ready);
console.log('ok  clock offset measured despite a slow reply');

assert.equal(formatTime(5), '0:05');
assert.equal(formatTime(2538.9), '42:18');
assert.equal(formatTime(6964), '1:56:04');
console.log('ok  times are formatted like 1:56:04');

console.log('\nAll sync tests passed.');
