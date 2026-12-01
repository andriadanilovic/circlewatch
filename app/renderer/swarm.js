// BitTorrent-style sharing of the movie between everyone in the room.
//
// The movie is split into 1 MB pieces. Everyone connects directly to everyone else
// (WebRTC). Friends ask anyone who has a piece for it and pass on pieces they have, so
// the host only needs to upload most pieces once. Each piece is checked against the host's
// SHA-256 fingerprint before it is saved, so a broken or tampered piece is thrown away.
//
// Messages on each connection: small JSON control messages, and binary piece data framed as
// [4-byte piece index][4-byte offset in the piece][bytes].

(function () {
  const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
  const SLICE = 64 * 1024;
  const HEADER = 8;
  const MAX_INFLIGHT = 6; // pieces requested from one person at a time
  const REQUEST_TIMEOUT_MS = 30000;
  const HIGH_WATER = 8 * 1024 * 1024;
  const LOW_WATER = 2 * 1024 * 1024;
  const SCAN = 96; // pieces looked at per pick (keeps picking fast for huge movies)
  const ENDGAME = 24; // when this few pieces are left, ask several people for the same one
  const MAX_STRIKES = 3; // bad pieces before we stop trusting someone
  const URGENT_WINDOW = 24; // streaming: pieces ahead of what the player needs, fetched in order
  const TAIL_PIECES = 2; // video files often keep their index at the end
  const STREAM_READY_PIECES = 24; // streaming: buffered before "ready" (24 MB)

  // ---------- small helpers ----------

  function packBits(bytes) {
    const out = new Uint8Array(Math.ceil(bytes.length / 8));
    for (let i = 0; i < bytes.length; i++) if (bytes[i]) out[i >> 3] |= 1 << (i & 7);
    let s = '';
    for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function unpackBits(b64, count) {
    const raw = atob(b64);
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i++) out[i] = (raw.charCodeAt(i >> 3) >> (i & 7)) & 1;
    return out;
  }

  function base64ToBytes(b64) {
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function waitForDrain(ch) {
    return new Promise((resolve) => {
      if (ch.bufferedAmount <= LOW_WATER || ch.readyState !== 'open') return resolve();
      const done = () => {
        ch.removeEventListener('bufferedamountlow', done);
        ch.removeEventListener('close', done);
        resolve();
      };
      ch.addEventListener('bufferedamountlow', done);
      ch.addEventListener('close', done);
    });
  }

  function shuffledOrder(n) {
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
  }

  class Swarm {
    /**
     * @param {object} o
     * @param {string} o.me
     * @param {string} o.hostId
     * @param {{name:string, size:number}} o.movie
     * @param {number} o.pieceSize
     * @param {'download'|'stream'} [o.mode]
     * @param {{count:number, segmentSeconds:number}} [o.segments]  1080p: share converted 4-second
     *        chunks (announced by the host as they're made) instead of 1 MB pieces of the file
     * @param {(to:string, data:object) => void} o.signal
     * @param {object} [o.store]  friend: { open, writePiece, readPiece, close }
     * @param {object} [o.host]   host:   { readPiece(i) -> {data, hash}, hashes(list) -> [[i, hash]] }
     * @param {(p:object) => void} [o.onProgress]
     * @param {(path:string) => void} [o.onDone]
     * @param {(msg:string) => void} [o.onError]
     */
    constructor(o) {
      // leech: only download, never share on (phones: spares their mobile data and battery)
      // maxAhead: only fetch this many pieces ahead of the player (phones: limited memory)
      Object.assign(this, { onProgress() {}, onDone() {}, onError() {}, mode: 'download', leech: false, maxAhead: 0 }, o);
      this.isHost = this.me === this.hostId;
      this.size = this.movie.size;
      this.segmented = !!this.segments;
      this.count = this.segmented ? this.segments.count : Math.ceil(this.size / this.pieceSize);
      this.lengths = []; // segment mode: chunk sizes, known once the host has made them
      this.finalCount = null; // segment mode: how many chunks there are in the end
      this.have = new Uint8Array(this.count);
      this.haveCount = 0;
      this.hashes = new Map(); // piece -> hex (from the host)
      this.requested = new Map(); // piece -> Set(peerId)
      this.incoming = new Map(); // `${peer}:${piece}` -> { buf, got }
      this.waitingForHash = new Map(); // piece -> { data, from }
      this.hashWanted = new Set();
      this.peers = new Map();
      this.linkStates = new Map(); // memberId -> { state, since, relayed } (shown to the person)
      this.strikes = new Map(); // memberId -> bad pieces received from them
      this.blocked = new Set(); // members who sent too many bad pieces: never trusted again
      this.order = shuffledOrder(this.count);
      this.cursor = 0;
      this.urgentFrom = 0; // streaming: first piece the player needs
      this.speed = { at: performance.now(), bytes: 0, value: 0, up: 0, upBytes: 0 };
      this.closed = false;
      this.finished = false;
      this.path = null;
    }

    async start() {
      if (this.isHost) {
        if (!this.segmented) {
          this.have.fill(1);
          this.haveCount = this.count;
        }
        this.finished = true;
      } else {
        const info = await this.store.open(this.movie.name, this.segmented ? this.count : this.size);
        this.have = base64ToBytes(info.have).subarray(0, this.count);
        this.haveCount = this.have.reduce((a, b) => a + b, 0);
        this.path = info.path;
        if (info.done) {
          this.finished = true;
          this.onDone(info.path);
        }
      }
      // Anyone we connected to while loading gets our real piece list now.
      if (!this.leech) for (const peer of this.peers.values()) this.sendJson(peer, { t: 'bits', b: packBits(this.have) });
      this.timer = setInterval(() => this.tick(), 100);
      this.report(true);
    }

    // ---------- connections ----------

    /** Keep a connection to everyone in the room. The member who joined later opens it. */
    updateMembers(ids) {
      this.knownMembers = ids;
      for (const [id, peer] of this.peers) {
        if (!ids.includes(id)) this.dropPeer(id, peer);
      }
      for (const id of ids) {
        if (id !== this.me && !this.peers.has(id) && !this.blocked.has(id) && Number(this.me) > Number(id)) this.connect(id);
      }
    }

    newPeer(id) {
      // iceServers from the room server may include a relay (TURN) for networks that block
      // direct connections; it's only used when a direct connection isn't possible.
      // relayOnly: always go through the relay (for testing the relay: add ?relay=only to the phone link).
      const pc = new RTCPeerConnection({ iceServers: this.iceServers || ICE_SERVERS, iceTransportPolicy: this.relayOnly ? 'relay' : 'all' });
      const peer = {
        id,
        pc,
        ch: null,
        open: false,
        isHost: id === this.hostId,
        bits: new Uint8Array(this.count),
        inflight: new Map(), // piece -> requested at
        queue: [],
        serving: false,
      };
      this.peers.set(id, peer);
      pc.onicecandidate = (e) => e.candidate && this.signal(id, { candidate: e.candidate.toJSON() });
      pc.ondatachannel = (e) => this.setupChannel(peer, e.channel);
      this.linkStates.set(id, { state: 'connecting', since: Date.now() });
      pc.onconnectionstatechange = () => {
        this.linkStates.set(id, { state: pc.connectionState, since: Date.now() });
        this.onLinkChange && this.onLinkChange();
        if (pc.connectionState === 'connected') this.reportRoute(id, pc);
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          if (this.peers.get(id) === peer) this.dropPeer(id, peer);
          // The one who opens connections tries again a bit later.
          if (!this.closed && Number(this.me) > Number(id)) setTimeout(() => this.reconnect(id), 3000);
        }
      };
      return peer;
    }

    /** Note whether a connection goes through the relay (for the status line and diagnostics). */
    async reportRoute(id, pc) {
      try {
        const stats = await pc.getStats();
        let pairId = null;
        stats.forEach((r) => {
          if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId;
        });
        let relayed = false;
        stats.forEach((r) => {
          if (r.type === 'candidate-pair' && (r.id === pairId || (!pairId && r.nominated && r.state === 'succeeded'))) {
            const local = stats.get(r.localCandidateId);
            const remote = stats.get(r.remoteCandidateId);
            relayed = (local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay');
          }
        });
        const link = this.linkStates.get(id);
        if (link) link.relayed = relayed;
        this.onLinkChange && this.onLinkChange();
      } catch {}
    }

    /** How the connection to one member is doing: connecting / connected / failed, and for how long. */
    linkTo(id) {
      const link = this.linkStates.get(id);
      if (!link) return { state: 'waiting', seconds: 0 };
      return { ...link, seconds: (Date.now() - link.since) / 1000 };
    }

    reconnect(id) {
      if (!this.closed && !this.peers.has(id) && !this.blocked.has(id) && this.knownMembers && this.knownMembers.includes(id)) this.connect(id);
    }

    async connect(id) {
      const peer = this.newPeer(id);
      this.setupChannel(peer, peer.pc.createDataChannel('pieces', { ordered: true }));
      await peer.pc.setLocalDescription(await peer.pc.createOffer());
      this.signal(id, { sdp: peer.pc.localDescription.toJSON() });
    }

    async onSignal(from, data) {
      if (this.closed || this.blocked.has(from)) return;
      let peer = this.peers.get(from);
      if (!peer) {
        if (!data.sdp || data.sdp.type !== 'offer') return;
        peer = this.newPeer(from);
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

    setupChannel(peer, ch) {
      peer.ch = ch;
      ch.binaryType = 'arraybuffer';
      ch.bufferedAmountLowThreshold = LOW_WATER;
      ch.onopen = () => {
        peer.open = true;
        if (this.isHost && this.segmented) {
          // Tell them about every chunk made so far (sizes and fingerprints).
          const list = this.lengths.map((len, i) => [i, len, this.hashes.get(i)]).filter((x) => x[1]);
          for (let k = 0; k < list.length; k += 500) this.sendJson(peer, { t: 'segs', l: list.slice(k, k + 500) });
          if (this.finalCount != null) this.sendJson(peer, { t: 'final', n: this.finalCount });
        }
        if (!this.leech) this.sendJson(peer, { t: 'bits', b: packBits(this.have) });
      };
      ch.onclose = () => {
        if (this.peers.get(peer.id) === peer) this.dropPeer(peer.id, peer);
      };
      ch.onmessage = (e) => {
        if (typeof e.data === 'string') this.onControl(peer, e.data);
        else this.onData(peer, e.data);
      };
    }

    dropPeer(id, peer) {
      this.peers.delete(id);
      peer.open = false;
      peer.queue = [];
      for (const i of peer.inflight.keys()) this.unrequest(i, id);
      for (const key of [...this.incoming.keys()]) if (key.startsWith(`${id}:`)) this.incoming.delete(key);
      try {
        peer.pc.close();
      } catch {}
    }

    sendJson(peer, msg) {
      if (peer.ch && peer.ch.readyState === 'open') peer.ch.send(JSON.stringify(msg));
    }

    // ---------- messages ----------

    onControl(peer, text) {
      let m;
      try {
        m = JSON.parse(text);
      } catch {
        return;
      }
      if (m.t === 'bits' && typeof m.b === 'string') {
        peer.bits = unpackBits(m.b, this.count);
      } else if (m.t === 'have' && m.i >= 0 && m.i < this.count) {
        peer.bits[m.i] = 1;
      } else if (m.t === 'req' && m.i >= 0 && m.i < this.count && !this.leech) {
        if (this.have[m.i] && !peer.queue.includes(m.i)) {
          peer.queue.push(m.i);
          this.serve(peer);
        }
      } else if (m.t === 'cancel') {
        peer.queue = peer.queue.filter((i) => i !== m.i);
      } else if (m.t === 'hreq' && this.isHost && Array.isArray(m.l)) {
        const list = m.l.filter((i) => Number.isInteger(i) && i >= 0 && i < this.count).slice(0, 512);
        this.host.hashes(list).then((pairs) => this.sendJson(peer, { t: 'h', l: pairs }), () => {});
      } else if (m.t === 'segs' && peer.isHost && Array.isArray(m.l)) {
        for (const [i, len, hash] of m.l) {
          if (!(i >= 0 && i < this.count) || !(len > 0 && len < 64 * 1024 * 1024)) continue;
          this.lengths[i] = len;
          if (typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) this.hashes.set(i, hash);
        }
      } else if (m.t === 'final' && peer.isHost && m.n > 0 && m.n <= this.count) {
        this.finalCount = m.n;
        this.onFinal && this.onFinal(m.n);
        this.checkFinished();
      } else if (m.t === 'h' && peer.isHost && Array.isArray(m.l)) {
        // Fingerprints are only accepted from the host.
        for (const [i, hash] of m.l) {
          if (typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) this.hashes.set(i, hash);
          this.hashWanted.delete(i);
          const waiting = this.waitingForHash.get(i);
          if (waiting) {
            this.waitingForHash.delete(i);
            this.verify(i, waiting.data, waiting.from);
          }
        }
      }
    }

    onData(peer, buffer) {
      if (buffer.byteLength < HEADER) return;
      const view = new DataView(buffer);
      const i = view.getUint32(0);
      const offset = view.getUint32(4);
      if (i >= this.count) return;
      const len = this.lengthOf(i);
      if (!len) return;
      const chunk = new Uint8Array(buffer, HEADER);
      if (offset + chunk.byteLength > len) return;
      const key = `${peer.id}:${i}`;
      let entry = this.incoming.get(key);
      if (!entry) {
        entry = { buf: new Uint8Array(len), got: 0 };
        this.incoming.set(key, entry);
      }
      entry.buf.set(chunk, offset);
      entry.got += chunk.byteLength;
      this.speed.bytes += chunk.byteLength;
      if (peer.inflight.has(i)) peer.inflight.set(i, performance.now()); // still arriving: not stuck
      if (entry.got >= len) {
        this.incoming.delete(key);
        peer.inflight.delete(i);
        if (this.have[i]) return;
        if (this.hashes.has(i)) this.verify(i, entry.buf, peer.id);
        else {
          this.waitingForHash.set(i, { data: entry.buf, from: peer.id });
          this.hashWanted.add(i);
        }
      }
    }

    async verify(i, data, from) {
      if (this.have[i] || this.closed) return;
      const ok = (await sha256Hex(data)) === this.hashes.get(i);
      if (this.have[i] || this.closed) return;
      if (!ok) {
        // A broken or tampered piece: throw it away and get it from someone else.
        this.unrequest(i);
        const strikes = (this.strikes.get(from) || 0) + 1;
        this.strikes.set(from, strikes);
        // The host is the source of truth and is never blocked; anyone else sending
        // broken pieces repeatedly is cut off for good.
        if (strikes >= MAX_STRIKES && from !== this.hostId) {
          this.blocked.add(from);
          const peer = this.peers.get(from);
          if (peer) this.dropPeer(from, peer);
        }
        return;
      }
      this.have[i] = 1;
      this.haveCount++;
      for (const p of this.requested.get(i) || []) {
        const other = this.peers.get(p);
        if (other && p !== from) {
          other.inflight.delete(i);
          this.sendJson(other, { t: 'cancel', i });
        }
      }
      this.requested.delete(i);
      if (!this.leech) for (const peer of this.peers.values()) this.sendJson(peer, { t: 'have', i });
      try {
        const res = await this.store.writePiece(i, data);
        this.path = res.path;
        if (this.segmented) this.checkFinished();
        else if (res.done && !this.finished) {
          this.finished = true;
          this.report(true);
          this.onDone(res.path);
        }
      } catch (err) {
        this.onError(`Couldn't save the movie: ${err.message || err}`);
      }
      this.report();
      this.tick();
    }

    lengthOf(i) {
      if (this.segmented) return this.lengths[i] || 0;
      return Math.min(this.pieceSize, this.size - i * this.pieceSize);
    }

    /** Segment mode: done once every chunk up to the final count is here. */
    checkFinished() {
      if (!this.segmented || this.finished || this.finalCount == null) return;
      for (let i = 0; i < this.finalCount; i++) if (!this.have[i]) return;
      this.finished = true;
      this.report(true);
      this.onDone(this.path);
    }

    /** Host, segment mode: a new chunk has been made. */
    addSegment({ i, len, hash }) {
      if (!(i >= 0 && i < this.count) || this.have[i]) return;
      this.lengths[i] = len;
      this.hashes.set(i, hash);
      this.have[i] = 1;
      this.haveCount++;
      for (const peer of this.peers.values()) {
        this.sendJson(peer, { t: 'segs', l: [[i, len, hash]] });
        this.sendJson(peer, { t: 'have', i });
      }
    }

    /** Host, segment mode: converting is finished; there are n chunks. */
    setFinal(n) {
      this.finalCount = Math.min(n, this.count);
      for (const peer of this.peers.values()) this.sendJson(peer, { t: 'final', n: this.finalCount });
    }

    // ---------- sending pieces to others ----------

    async serve(peer) {
      if (peer.serving) return;
      peer.serving = true;
      try {
        while (peer.queue.length && peer.open && !this.closed) {
          const i = peer.queue.shift();
          let data;
          if (this.isHost) {
            const res = await this.host.readPiece(i);
            data = res.data;
            this.sendJson(peer, { t: 'h', l: [[i, res.hash]] }); // fingerprint first, then the piece
          } else {
            data = await this.store.readPiece(i);
          }
          for (let off = 0; off < data.byteLength; off += SLICE) {
            if (peer.ch.bufferedAmount > HIGH_WATER) await waitForDrain(peer.ch);
            if (!peer.open || peer.ch.readyState !== 'open') return;
            const part = data.subarray(off, Math.min(off + SLICE, data.byteLength));
            const msg = new Uint8Array(HEADER + part.byteLength);
            const view = new DataView(msg.buffer);
            view.setUint32(0, i);
            view.setUint32(4, off);
            msg.set(part, HEADER);
            peer.ch.send(msg);
            this.speed.upBytes += part.byteLength;
          }
        }
      } catch {
        // reading failed (e.g. the room is closing); the other side will ask again
      } finally {
        peer.serving = false;
      }
    }

    // ---------- choosing what to ask for ----------

    unrequest(i, peerId) {
      const set = this.requested.get(i);
      if (!set) return;
      if (peerId) set.delete(peerId);
      else {
        for (const p of set) {
          const peer = this.peers.get(p);
          if (peer) peer.inflight.delete(i);
        }
        set.clear();
      }
      if (!set.size) this.requested.delete(i);
    }

    request(peer, i) {
      peer.inflight.set(i, performance.now());
      if (!this.requested.has(i)) this.requested.set(i, new Set());
      this.requested.get(i).add(peer.id);
      this.sendJson(peer, { t: 'req', i });
      // Pieces from friends are checked against the host's fingerprint: ask for it now.
      if (!peer.isHost && !this.hashes.has(i)) this.hashWanted.add(i);
    }

    /** How many connected friends (not the host) have piece i. */
    friendsWith(i) {
      let n = 0;
      for (const p of this.peers.values()) if (p.open && !p.isHost && p.bits[i]) n++;
      return n;
    }

    /** Pieces the player needs soon (streaming), in order. */
    *urgentPieces() {
      if (this.mode !== 'stream') return;
      if (!this.segmented) for (let i = this.count - TAIL_PIECES; i < this.count; i++) if (i >= 0) yield i;
      const end = Math.min(this.count, this.urgentFrom + URGENT_WINDOW);
      for (let i = this.urgentFrom; i < end; i++) yield i;
    }

    pick(peer) {
      if (this.maxAhead) {
        // Phones: what the player needs (incl. the file's index at the end), then the next few minutes, in order.
        for (const i of this.urgentPieces()) if (!this.have[i] && !this.requested.has(i) && peer.bits[i]) return i;
        const end = Math.min(this.count, this.urgentFrom + this.maxAhead);
        for (let i = this.urgentFrom; i < end; i++) {
          if (!this.have[i] && !this.requested.has(i) && peer.bits[i] && !(peer.isHost && this.friendsWith(i))) return i;
        }
        for (let i = this.urgentFrom; i < end; i++) if (!this.have[i] && !this.requested.has(i) && peer.bits[i]) return i;
        return -1;
      }
      const wanted = (i) => !this.have[i] && !this.requested.has(i) && peer.bits[i];
      // 1. Streaming: what the player needs next.
      for (const i of this.urgentPieces()) if (wanted(i)) return i;
      if (this.mode === 'stream') {
        // Then keep filling in order ahead of the player, so watching never stalls.
        const end = Math.min(this.count, this.urgentFrom + URGENT_WINDOW * 8);
        for (let i = this.urgentFrom + URGENT_WINDOW; i < end; i++) if (wanted(i) && !(peer.isHost && this.friendsWith(i))) return i;
      }
      // 2. Rarest first, starting from a random place: friends end up with different pieces
      //    and can trade them, instead of all waiting on the host for the same one.
      let best = -1;
      let bestScore = Infinity;
      let looked = 0;
      for (let n = 0; n < this.count && looked < SCAN; n++) {
        const i = this.order[(this.cursor + n) % this.count];
        if (!wanted(i)) continue;
        const friends = this.friendsWith(i);
        // Don't spend the host's upload on pieces a friend can give us.
        if (peer.isHost && friends > 0) continue;
        looked++;
        if (friends < bestScore) {
          best = i;
          bestScore = friends;
          if (friends === 0 && !peer.isHost) break;
        }
      }
      this.cursor = (this.cursor + 7) % this.count;
      if (best >= 0) return best;
      // 3. Endgame: the last few pieces, ask a second person too.
      if (this.count - this.haveCount <= ENDGAME) {
        for (let i = 0; i < this.count; i++) {
          if (!this.have[i] && peer.bits[i] && !peer.inflight.has(i) && this.requested.has(i)) return i;
        }
      }
      return -1;
    }

    tick() {
      if (this.closed) return;
      const now = performance.now();
      // Requests that went quiet: ask someone else.
      for (const peer of this.peers.values()) {
        for (const [i, at] of peer.inflight) {
          if (now - at > REQUEST_TIMEOUT_MS) {
            peer.inflight.delete(i);
            this.unrequest(i, peer.id);
            this.sendJson(peer, { t: 'cancel', i });
          }
        }
      }
      if (!this.finished) {
        // Friends first (they spare the host's upload), then the host.
        const peers = [...this.peers.values()].filter((p) => p.open).sort((a, b) => a.isHost - b.isHost);
        for (const peer of peers) {
          while (peer.inflight.size < MAX_INFLIGHT) {
            const i = this.pick(peer);
            if (i < 0) break;
            this.request(peer, i);
          }
        }
      }
      // Ask the host for fingerprints of pieces coming from friends.
      if (this.hashWanted.size) {
        const host = this.peers.get(this.hostId);
        if (host && host.open) {
          const list = [...this.hashWanted].filter((i) => !this.hashes.has(i)).slice(0, 512);
          this.hashWanted.clear();
          if (list.length) this.sendJson(host, { t: 'hreq', l: list });
        }
      }
      this.report();
    }

    // ---------- streaming ----------

    /** The player needs piece i next (it's reading there). */
    need(i) {
      if (!(i >= 0 && i < this.count)) return;
      const jumped = Math.abs(i - this.urgentFrom) > URGENT_WINDOW;
      this.urgentFrom = i;
      if (jumped) {
        // The player jumped: drop requests for far-away pieces so the ones it needs come first.
        const near = (p) => (p >= i && p < i + URGENT_WINDOW * 8) || p >= this.count - TAIL_PIECES;
        for (const peer of this.peers.values()) {
          for (const p of [...peer.inflight.keys()]) {
            if (!near(p)) {
              peer.inflight.delete(p);
              this.unrequest(p, peer.id);
              this.sendJson(peer, { t: 'cancel', i: p });
            }
          }
        }
      }
      this.tick();
    }

    /** The store dropped piece i to save memory (phones): fetch it again if needed. */
    forget(i) {
      if (this.have[i]) {
        this.have[i] = 0;
        this.haveCount--;
      }
    }

    /** Seconds of movie already here, in a row, from this playback position. */
    aheadSeconds(position, duration) {
      if (this.finished) return Infinity;
      if (this.segmented) {
        const secs = this.segments.segmentSeconds;
        let k = Math.floor(position / secs);
        while (k < this.count && this.have[k]) k++;
        return Math.max(0, k * secs - position);
      }
      if (!duration) return 0;
      const bytesPerSecond = this.size / duration;
      return this.bytesAhead(position * bytesPerSecond) / bytesPerSecond;
    }

    /** Bytes already here, in a row, from this byte of the movie. */
    bytesAhead(fromByte) {
      const first = Math.max(0, Math.min(this.count - 1, Math.floor(fromByte / this.pieceSize)));
      let i = first;
      while (i < this.count && this.have[i]) i++;
      return Math.max(0, Math.min(this.size, i * this.pieceSize) - fromByte);
    }

    /** Enough buffered to start streaming: the beginning and the end of the file. */
    get streamReady() {
      if (this.finished) return true;
      if (this.segmented) {
        // 1080p: the first 3 chunks (12 seconds).
        for (let i = 0; i < Math.min(3, this.count); i++) if (!this.have[i]) return false;
        return true;
      }
      const head = Math.min(this.count, STREAM_READY_PIECES);
      for (let i = 0; i < head; i++) if (!this.have[i]) return false;
      for (let i = Math.max(0, this.count - TAIL_PIECES); i < this.count; i++) if (!this.have[i]) return false;
      return true;
    }

    report(force) {
      const now = performance.now();
      const elapsed = (now - this.speed.at) / 1000;
      if (elapsed >= 1) {
        const down = this.speed.bytes / elapsed;
        const up = this.speed.upBytes / elapsed;
        this.speed.value = this.speed.value ? this.speed.value * 0.7 + down * 0.3 : down;
        this.speed.up = this.speed.up ? this.speed.up * 0.7 + up * 0.3 : up;
        this.speed.at = now;
        this.speed.bytes = 0;
        this.speed.upBytes = 0;
      } else if (!force) {
        return;
      }
      this.onProgress({
        pct: Math.min(100, (this.haveCount / (this.finalCount || this.count)) * 100),
        haveCount: this.haveCount,
        count: this.count,
        bytesPerSec: this.speed.value,
        upBytesPerSec: this.speed.up,
        peers: [...this.peers.values()].filter((p) => p.open).length,
        streamReady: this.streamReady,
        done: this.finished,
      });
    }

    close() {
      this.closed = true;
      clearInterval(this.timer);
      for (const [id, peer] of this.peers) this.dropPeer(id, peer);
      if (this.store) this.store.close().catch(() => {});
    }
  }

  window.CWSwarm = { Swarm };
})();
