// Copies the movie from the host's PC straight to each friend's PC over WebRTC.
// The room server only passes the short connection-setup messages ("signals");
// the movie itself never goes through it.

(function () {
  const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
  const SLICE = 64 * 1024; // bytes per WebRTC message
  const READ_SIZE = 1024 * 1024; // bytes read from disk at a time (host)
  const WRITE_SIZE = 4 * 1024 * 1024; // bytes collected before writing to disk (friend)
  const HIGH_WATER = 8 * 1024 * 1024; // pause sending when this much is queued
  const LOW_WATER = 2 * 1024 * 1024; // resume when the queue drains to this

  function waitForDrain(channel) {
    return new Promise((resolve) => {
      if (channel.bufferedAmount <= LOW_WATER) return resolve();
      const onLow = () => {
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onLow);
        resolve();
      };
      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onLow);
    });
  }

  // ---------------- Host ----------------

  class HostTransfer {
    /**
     * @param {object} opts
     * @param {number} opts.size  movie size in bytes
     * @param {(offset:number, length:number) => Promise<Uint8Array>} opts.read
     * @param {(to:string, data:object) => void} opts.signal
     */
    constructor({ size, read, signal }) {
      this.size = size;
      this.read = read;
      this.signal = signal;
      this.peers = new Map(); // friendId -> { pc, channel, stopped }
    }

    async onSignal(from, data) {
      let peer = this.peers.get(from);
      if (!peer) {
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        peer = { pc, channel: null, stopped: false };
        this.peers.set(from, peer);
        pc.onicecandidate = (e) => e.candidate && this.signal(from, { candidate: e.candidate.toJSON() });
        pc.ondatachannel = (e) => this.setupChannel(peer, e.channel);
      }
      const { pc } = peer;
      if (data.sdp) {
        await pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === 'offer') {
          await pc.setLocalDescription(await pc.createAnswer());
          this.signal(from, { sdp: pc.localDescription.toJSON() });
        }
      } else if (data.candidate) {
        await pc.addIceCandidate(data.candidate).catch(() => {});
      }
    }

    setupChannel(peer, channel) {
      peer.channel = channel;
      channel.binaryType = 'arraybuffer';
      channel.bufferedAmountLowThreshold = LOW_WATER;
      channel.onmessage = (e) => {
        if (typeof e.data !== 'string') return;
        let msg;
        try {
          msg = JSON.parse(e.data);
        } catch {
          return;
        }
        if (typeof msg.want === 'number') this.stream(peer, msg.want).catch(() => {});
      };
    }

    async stream(peer, start) {
      const { channel } = peer;
      let offset = Math.max(0, Math.min(start, this.size));
      while (offset < this.size) {
        if (peer.stopped || channel.readyState !== 'open') return;
        if (channel.bufferedAmount > HIGH_WATER) {
          await waitForDrain(channel);
          continue;
        }
        const chunk = await this.read(offset, Math.min(READ_SIZE, this.size - offset));
        if (!chunk.byteLength) throw new Error('Unexpected end of movie file');
        for (let i = 0; i < chunk.byteLength; i += SLICE) {
          if (channel.readyState !== 'open') return;
          channel.send(chunk.subarray(i, Math.min(i + SLICE, chunk.byteLength)));
        }
        offset += chunk.byteLength;
      }
      if (channel.readyState === 'open') channel.send(JSON.stringify({ done: true }));
    }

    /** Drop connections to friends who left the room. */
    keepOnly(memberIds) {
      for (const [id, peer] of this.peers) {
        if (!memberIds.includes(id)) {
          peer.stopped = true;
          peer.pc.close();
          this.peers.delete(id);
        }
      }
    }

    close() {
      this.keepOnly([]);
    }
  }

  // ---------------- Friend ----------------

  class FriendTransfer {
    /**
     * @param {object} opts
     * @param {string} opts.hostId
     * @param {{name:string, size:number}} opts.movie
     * @param {{open:Function, write:Function, finish:Function}} opts.io  disk access
     * @param {(to:string, data:object) => void} opts.signal
     * @param {(info:{received:number, size:number, pct:number, bytesPerSec:number}) => void} opts.onProgress
     * @param {(path:string) => void} opts.onDone
     * @param {(message:string) => void} opts.onError
     */
    constructor(opts) {
      Object.assign(this, opts);
      this.pc = null;
      this.received = 0;
      this.pending = [];
      this.pendingBytes = 0;
      this.writing = Promise.resolve();
      this.speed = { at: performance.now(), bytes: 0, value: 0 };
      this.finished = false;
    }

    async start() {
      const info = await this.io.open(this.movie.name, this.movie.size);
      this.received = info.offset;
      this.report();
      if (info.done) {
        this.finished = true;
        this.onDone(info.path);
        return;
      }

      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      this.pc = pc;
      pc.onicecandidate = (e) => e.candidate && this.signal(this.hostId, { candidate: e.candidate.toJSON() });
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' && !this.finished) {
          this.onError("Couldn't connect to the host's PC. One of your routers may be blocking direct connections.");
        }
      };

      const channel = pc.createDataChannel('movie', { ordered: true });
      channel.binaryType = 'arraybuffer';
      channel.onopen = () => channel.send(JSON.stringify({ want: this.received }));
      channel.onmessage = (e) => this.onData(e.data);
      channel.onclose = () => {
        if (!this.finished && !this.closed) this.onError('The connection to the host dropped. Rejoin to continue where it stopped.');
      };

      await pc.setLocalDescription(await pc.createOffer());
      this.signal(this.hostId, { sdp: pc.localDescription.toJSON() });
    }

    async onSignal(from, data) {
      if (!this.pc || from !== this.hostId) return;
      if (data.sdp) await this.pc.setRemoteDescription(data.sdp);
      else if (data.candidate) await this.pc.addIceCandidate(data.candidate).catch(() => {});
    }

    onData(data) {
      if (typeof data === 'string') {
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }
        if (msg.done) this.complete();
        return;
      }
      this.pending.push(new Uint8Array(data));
      this.pendingBytes += data.byteLength;
      this.received += data.byteLength;
      this.speed.bytes += data.byteLength;
      if (this.pendingBytes >= WRITE_SIZE) this.flush();
      this.report();
    }

    flush() {
      if (!this.pendingBytes) return this.writing;
      const buf = new Uint8Array(this.pendingBytes);
      let pos = 0;
      for (const part of this.pending) {
        buf.set(part, pos);
        pos += part.byteLength;
      }
      this.pending = [];
      this.pendingBytes = 0;
      this.writing = this.writing.then(() => this.io.write(buf));
      return this.writing;
    }

    report() {
      const now = performance.now();
      const elapsed = (now - this.speed.at) / 1000;
      if (elapsed >= 1) {
        // Smooth the speed so the "time left" doesn't jump around.
        const current = this.speed.bytes / elapsed;
        this.speed.value = this.speed.value ? this.speed.value * 0.7 + current * 0.3 : current;
        this.speed.at = now;
        this.speed.bytes = 0;
      }
      const size = this.movie.size || 1;
      this.onProgress({
        received: this.received,
        size,
        pct: Math.min(100, (this.received / size) * 100),
        bytesPerSec: this.speed.value,
      });
    }

    async complete() {
      try {
        await this.flush();
        const result = await this.io.finish();
        if (!result.ok) throw new Error('size mismatch');
        this.finished = true;
        this.received = this.movie.size;
        this.report();
        this.pc.close();
        this.onDone(result.path);
      } catch {
        this.onError('The movie copy was incomplete. Rejoin the room to finish it.');
      }
    }

    close() {
      this.closed = true;
      if (this.pc) this.pc.close();
      // Save what arrived so a later join resumes from here.
      this.flush()
        .then(() => this.io.close())
        .catch(() => {});
    }
  }

  window.CWTransfer = { HostTransfer, FriendTransfer };
})();
