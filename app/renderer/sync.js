// Keeps every PC on the same moment of the movie.
//
// The room server holds one "playback" record, e.g. "playing from 2538.0 s as of server
// time T". Each app knows its offset to the server's clock, so it can work out where the
// movie should be right now, compare that with where its own player is, and correct:
//   - far off (> 0.6 s): jump straight to the right spot
//   - a little off: play up to 8 % faster or slower until caught up (pitch stays the same)
//   - close enough (< 40 ms): normal speed

(function (root) {
  const SEEK_THRESHOLD = 0.6; // seconds
  const DEADBAND = 0.04; // seconds
  const MAX_SPEED_CHANGE = 0.08; // ±8 %
  const PAUSED_TOLERANCE = 0.25; // seconds

  /** Where the movie should be (seconds) at the given server time (ms). */
  function expectedPosition(pb, serverNow) {
    if (!pb) return 0;
    if (!pb.playing || serverNow <= pb.at) return pb.position;
    return pb.position + (serverNow - pb.at) / 1000;
  }

  /** Whether the room's movie is currently running at this server time. */
  function isRunning(pb, serverNow) {
    return !!pb && pb.playing && serverNow >= pb.at;
  }

  /**
   * What the local player should do.
   * @param {object} pb       room playback record
   * @param {number} serverNow  current server time (ms)
   * @param {{position:number, paused:boolean}} local  the local player's state
   * @returns {{pause:boolean, speed:number, seekTo:(number|null), drift:number}}
   */
  function correction(pb, serverNow, local) {
    const expected = expectedPosition(pb, serverNow);
    const running = isRunning(pb, serverNow);
    const drift = expected - local.position; // > 0: we are behind
    if (!running) {
      return {
        pause: true,
        speed: 1,
        seekTo: Math.abs(drift) > PAUSED_TOLERANCE ? expected : null,
        drift,
      };
    }
    if (Math.abs(drift) > SEEK_THRESHOLD) {
      return { pause: false, speed: 1, seekTo: expected, drift };
    }
    if (Math.abs(drift) < DEADBAND) return { pause: false, speed: 1, seekTo: null, drift };
    const change = Math.max(-MAX_SPEED_CHANGE, Math.min(MAX_SPEED_CHANGE, drift * 0.3));
    return { pause: false, speed: 1 + change, seekTo: null, drift };
  }

  /**
   * Measures the offset between this PC's clock and the server's, NTP-style:
   * send our time, get the server's, and assume the reply took half the round trip.
   * Keeps the samples with the shortest round trips, which are the most accurate.
   */
  class ClockSync {
    constructor(now = () => Date.now()) {
      this.now = now;
      this.samples = [];
      this.offset = 0;
    }

    /** Record one ping: local send time, server time from the reply, local receive time. */
    addSample(sentAt, serverTime, receivedAt) {
      const rtt = receivedAt - sentAt;
      if (rtt < 0) return;
      this.samples.push({ rtt, offset: serverTime + rtt / 2 - receivedAt });
      this.samples.sort((a, b) => a.rtt - b.rtt);
      this.samples = this.samples.slice(0, 8);
      // Average the best few to smooth out noise.
      const best = this.samples.slice(0, 3);
      this.offset = best.reduce((sum, s) => sum + s.offset, 0) / best.length;
    }

    get ready() {
      return this.samples.length >= 3;
    }

    serverNow() {
      return this.now() + this.offset;
    }
  }

  function formatTime(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }

  const api = { expectedPosition, isRunning, correction, ClockSync, formatTime, SEEK_THRESHOLD, DEADBAND };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CWSync = api;
})(typeof window !== 'undefined' ? window : globalThis);
