// Plays the movie player's sound (raw 16-bit 48 kHz stereo chunks from movie-audio.exe) into
// the screen share. Keeps a small buffer: builds up 60 ms before playing, and drops the oldest
// sound if it falls more than 250 ms behind, so it stays in step with the picture.

const START_FRAMES = 48000 * 0.06;
const MAX_FRAMES = 48000 * 0.25;

class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = []; // Int16Array chunks (interleaved L/R)
    this.offset = 0; // position in queue[0] (samples)
    this.frames = 0; // frames waiting
    this.playing = false;
    this.port.onmessage = (e) => {
      const chunk = new Int16Array(e.data);
      this.queue.push(chunk);
      this.frames += chunk.length / 2;
      while (this.frames > MAX_FRAMES && this.queue.length > 1) {
        const dropped = this.queue.shift();
        this.frames -= (dropped.length - this.offset) / 2;
        this.offset = 0;
      }
    };
  }

  process(_inputs, outputs) {
    const left = outputs[0][0];
    const right = outputs[0][1] || left;
    if (!this.playing && this.frames < START_FRAMES) return true; // outputs stay silent
    this.playing = true;
    for (let i = 0; i < left.length; i++) {
      const chunk = this.queue[0];
      if (!chunk) {
        left[i] = right[i] = 0;
        continue;
      }
      left[i] = chunk[this.offset] / 32768;
      right[i] = chunk[this.offset + 1] / 32768;
      this.offset += 2;
      this.frames--;
      if (this.offset >= chunk.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
    if (!this.queue.length) this.playing = false; // ran dry: build up again
    return true;
  }
}

registerProcessor('pcm-player', PcmPlayer);
