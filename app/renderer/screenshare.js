// Screen sharing, like Discord's "Go Live": the host's PC plays the movie in its own player,
// captures that window and the sound, and sends both live to everyone in the room (WebRTC).
// Friends just watch the picture; nobody needs a copy of the file.
//
// The host opens one connection per friend. Each offer carries a session id (`sid`) so a late
// answer or candidate from an older connection is never mixed into a newer one.
// Used by the PC app (host and friends) and the phone web app (friends).

(function () {
  const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];

  // Original: keep the full resolution and let the bitrate go high. 1080p: scale down to 1080
  // lines and use about a third of the bitrate, which suits slower uploads.
  const QUALITY = {
    original: { maxBitrate: 30_000_000, maxHeight: 0, maxFramerate: 60, degradation: 'maintain-resolution' },
    '1080p': { maxBitrate: 10_000_000, maxHeight: 1080, maxFramerate: 30, degradation: 'balanced' },
  };
  const AUDIO_BITRATE = 256_000; // stereo movie sound (WebRTC's default is mono speech quality)

  /** Ask for stereo, high-bitrate Opus (movie sound, not a voice call). */
  function stereoOpus(sdp) {
    const opus = new Set();
    for (const m of sdp.matchAll(/a=rtpmap:(\d+) opus\//gi)) opus.add(m[1]);
    return sdp.replace(/a=fmtp:(\d+) ([^\r\n]*)/g, (line, pt, params) => {
      if (!opus.has(pt)) return line;
      const extra = [['stereo', 1], ['sprop-stereo', 1], ['maxaveragebitrate', AUDIO_BITRATE]]
        .filter(([key]) => !new RegExp(`(^|;)\\s*${key}=`).test(params))
        .map(([key, value]) => `${key}=${value}`);
      return extra.length ? `a=fmtp:${pt} ${params};${extra.join(';')}` : line;
    });
  }

  /** Prefer H.264: most PCs encode it in hardware, and every phone can decode it. */
  function preferH264(transceiver) {
    try {
      // (Chromium only accepts codecs from the receiver's list here.)
      const caps = RTCRtpReceiver.getCapabilities && RTCRtpReceiver.getCapabilities('video');
      if (!caps || !transceiver.setCodecPreferences) return;
      const rank = (c) => (/h264/i.test(c.mimeType) ? 0 : /vp9/i.test(c.mimeType) ? 1 : /vp8/i.test(c.mimeType) ? 2 : 3);
      transceiver.setCodecPreferences([...caps.codecs].sort((a, b) => rank(a) - rank(b)));
    } catch {}
  }

  const newSid = () => Math.random().toString(36).slice(2, 10);

  class ScreenHost {
    /**
     * @param {object} o
     * @param {string} o.me
     * @param {'original'|'1080p'} o.quality
     * @param {(to:string, data:object) => void} o.signal
     * @param {Array} [o.iceServers]
     * @param {() => void} [o.onChange]  someone connected or dropped
     */
    constructor(o) {
      Object.assign(this, { onChange() {}, quality: 'original' }, o);
      this.peers = new Map(); // memberId -> { pc, sid, video, audio, state }
      this.members = [];
      this.stream = null;
      this.closed = false;
      // Going full screen changes the captured size: keep the 1080p limit right.
      this.timer = setInterval(() => this.peers.forEach((p) => this.applyParams(p)), 3000);
    }

    /** Everyone in the room gets a connection; people who left lose theirs. */
    updateMembers(ids) {
      this.members = ids.filter((id) => id !== this.me);
      for (const [id, peer] of this.peers) if (!this.members.includes(id)) this.drop(id, peer);
      for (const id of this.members) if (!this.peers.has(id)) this.connect(id);
    }

    /** How many friends are receiving the picture right now. */
    get watching() {
      let n = 0;
      for (const p of this.peers.values()) if (p.state === 'connected') n++;
      return n;
    }

    isWatching(id) {
      const p = this.peers.get(id);
      return !!p && p.state === 'connected';
    }

    async connect(id) {
      if (this.closed) return;
      const pc = new RTCPeerConnection({ iceServers: this.iceServers || ICE_SERVERS });
      const peer = { id, pc, sid: newSid(), state: 'connecting' };
      this.peers.set(id, peer);
      peer.video = pc.addTransceiver('video', { direction: 'sendonly' });
      peer.audio = pc.addTransceiver('audio', { direction: 'sendonly' });
      preferH264(peer.video);
      pc.onicecandidate = (e) => e.candidate && this.signal(id, { sid: peer.sid, candidate: e.candidate.toJSON() });
      pc.onconnectionstatechange = () => {
        if (this.peers.get(id) !== peer) return;
        peer.state = pc.connectionState;
        this.onChange();
        if (pc.connectionState === 'failed') {
          this.drop(id, peer);
          setTimeout(() => !this.closed && this.members.includes(id) && !this.peers.has(id) && this.connect(id), 3000);
        }
      };
      try {
        await this.attach(peer);
        const offer = await pc.createOffer();
        await pc.setLocalDescription({ type: 'offer', sdp: stereoOpus(offer.sdp) });
        this.signal(id, { sid: peer.sid, sdp: pc.localDescription.toJSON() });
      } catch (err) {
        console.warn('screen share: offer failed', err);
      }
    }

    async onSignal(from, data) {
      if (this.closed || !data) return;
      // A friend's app (re)started watching: give them a fresh connection.
      if (data.hello) {
        if (!this.members.includes(from)) return;
        const old = this.peers.get(from);
        if (old) this.drop(from, old);
        return this.connect(from);
      }
      const peer = this.peers.get(from);
      if (!peer || data.sid !== peer.sid) return; // from an older connection
      if (data.sdp && data.sdp.type === 'answer') {
        await peer.pc.setRemoteDescription(data.sdp);
        await this.applyParams(peer);
      } else if (data.candidate) {
        await peer.pc.addIceCandidate(data.candidate).catch(() => {});
      }
    }

    /** Start sending a new capture (or null to stop the picture without dropping anyone). */
    async setStream(stream) {
      this.stream = stream;
      const video = stream && stream.getVideoTracks()[0];
      if (video && 'contentHint' in video) video.contentHint = 'motion'; // a movie, not a slide
      await Promise.all([...this.peers.values()].map((p) => this.attach(p).then(() => this.applyParams(p))));
    }

    async attach(peer) {
      const stream = this.stream;
      const video = (stream && stream.getVideoTracks()[0]) || null;
      const audio = (stream && stream.getAudioTracks()[0]) || null;
      await peer.video.sender.replaceTrack(video).catch(() => {});
      await peer.audio.sender.replaceTrack(audio).catch(() => {});
    }

    async applyParams(peer) {
      const q = QUALITY[this.quality] || QUALITY.original;
      const sender = peer.video.sender;
      const track = sender.track;
      if (!track || !peer.pc.remoteDescription) return;
      const height = (track.getSettings && track.getSettings().height) || 0;
      const scale = q.maxHeight && height > q.maxHeight ? height / q.maxHeight : 1;
      const key = `${q.maxBitrate}:${scale}`;
      if (peer.paramsKey === key) return;
      try {
        const params = sender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        Object.assign(params.encodings[0], { maxBitrate: q.maxBitrate, maxFramerate: q.maxFramerate, scaleResolutionDownBy: scale });
        params.degradationPreference = q.degradation;
        await sender.setParameters(params).catch(async () => {
          delete params.degradationPreference;
          await sender.setParameters(params);
        });
        const audio = peer.audio.sender.getParameters();
        if (audio.encodings && audio.encodings.length) {
          audio.encodings[0].maxBitrate = AUDIO_BITRATE;
          await peer.audio.sender.setParameters(audio).catch(() => {});
        }
        peer.paramsKey = key;
      } catch (err) {
        console.warn('screen share: quality settings failed', err);
      }
    }

    drop(id, peer) {
      if (this.peers.get(id) === peer) this.peers.delete(id);
      try {
        peer.pc.close();
      } catch {}
      this.onChange();
    }

    close() {
      this.closed = true;
      clearInterval(this.timer);
      for (const [id, peer] of [...this.peers]) this.drop(id, peer);
    }
  }

  class ScreenViewer {
    /**
     * @param {object} o
     * @param {string} o.hostId
     * @param {(to:string, data:object) => void} o.signal
     * @param {Array} [o.iceServers]
     * @param {(stream:MediaStream) => void} [o.onStream]  a new picture to show
     * @param {() => void} [o.onChange]  connected / picture started / picture stopped
     */
    constructor(o) {
      Object.assign(this, { onStream() {}, onChange() {} }, o);
      this.pc = null;
      this.sid = null;
      this.stream = null;
      this.state = 'waiting';
      this.closed = false;
    }

    /** Tell the host we're here (it also connects on its own when we join). */
    start() {
      this.signal(this.hostId, { hello: true });
    }

    /** True while frames are actually arriving (the host is sharing the movie). */
    get live() {
      const track = this.stream && this.stream.getVideoTracks()[0];
      return !!track && track.readyState === 'live' && !track.muted;
    }

    async onSignal(from, data) {
      if (this.closed || from !== this.hostId || !data) return;
      if (data.sdp && data.sdp.type === 'offer') {
        if (this.pc) this.pc.close();
        const pc = new RTCPeerConnection({ iceServers: this.iceServers || ICE_SERVERS });
        this.pc = pc;
        this.sid = data.sid;
        this.state = 'connecting';
        const sid = data.sid;
        pc.onicecandidate = (e) => e.candidate && this.signal(this.hostId, { sid, candidate: e.candidate.toJSON() });
        pc.onconnectionstatechange = () => {
          if (this.pc !== pc) return;
          this.state = pc.connectionState;
          this.onChange();
          // The host retries failed connections; ask again in case it missed it.
          if (pc.connectionState === 'failed') setTimeout(() => this.pc === pc && !this.closed && this.start(), 4000);
        };
        pc.ontrack = () => {
          if (this.pc !== pc) return;
          const tracks = pc.getReceivers().map((r) => r.track).filter(Boolean);
          this.stream = new MediaStream(tracks);
          for (const t of tracks) {
            t.onmute = () => this.onChange();
            t.onunmute = () => this.onChange();
          }
          this.onStream(this.stream);
          this.onChange();
        };
        await pc.setRemoteDescription(data.sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription({ type: 'answer', sdp: stereoOpus(answer.sdp) });
        this.signal(this.hostId, { sid, sdp: pc.localDescription.toJSON() });
      } else if (data.candidate && this.pc && data.sid === this.sid) {
        await this.pc.addIceCandidate(data.candidate).catch(() => {});
      }
    }

    close() {
      this.closed = true;
      if (this.pc) this.pc.close();
      this.pc = null;
      this.stream = null;
    }
  }

  const api = { ScreenHost, ScreenViewer, stereoOpus, QUALITY };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.CWScreen = api;
})();
