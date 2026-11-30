// End-to-end test of the room server: host creates, friends join, progress, host leaves.
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const path = require('node:path');
const WebSocket = require('ws');

const PORT = 18080 + Math.floor(Math.random() * 1000);
const URL = `ws://localhost:${PORT}`;

function client() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const inbox = [];
    const waiters = [];
    ws.on('message', (d) => {
      const msg = JSON.parse(d);
      const i = waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
      else inbox.push(msg);
    });
    ws.send2 = (m) => ws.send(JSON.stringify(m));
    ws.next = (pred) =>
      new Promise((res, rej) => {
        const i = inbox.findIndex(pred);
        if (i >= 0) return res(inbox.splice(i, 1)[0]);
        waiters.push({ pred, resolve: res });
        setTimeout(() => rej(new Error('timed out waiting for message')), 2000);
      });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

async function waitForServer(tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const ws = await client();
      ws.close();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('server did not start');
}

(async () => {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  try {
    await waitForServer();

    const host = await client();
    host.send2({ t: 'create', name: 'Host', movie: { name: 'Arrival.2016.mkv', size: 123 } });
    const created = await host.next((m) => m.t === 'joined');
    const code = created.room.code;
    assert.match(code, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    assert.equal(created.room.members[0].progress, 100);
    console.log('ok  host creates room', code);

    const bad = await client();
    bad.send2({ t: 'join', code: 'AAA-AAA', name: 'Nope' });
    assert.equal((await bad.next((m) => m.t === 'error')).t, 'error');
    console.log('ok  wrong code is rejected');

    const friend = await client();
    friend.send2({ t: 'join', code: code.replace('-', '').toLowerCase(), name: 'Marko' });
    const joined = await friend.next((m) => m.t === 'joined');
    assert.equal(joined.room.members.length, 2);
    const hostView = await host.next((m) => m.t === 'room' && m.room.members.length === 2);
    assert.equal(hostView.room.members[1].name, 'Marko');
    assert.notEqual(hostView.room.members[0].color, hostView.room.members[1].color);
    console.log('ok  friend joins with lowercase code, host sees them');

    friend.send2({ t: 'progress', pct: 42 });
    const prog = await host.next((m) => m.t === 'room' && m.room.members[1].progress === 42);
    assert.ok(prog);
    console.log('ok  download progress reaches the host');

    friend.send2({ t: 'chat', text: 'hi' });
    const relayed = await host.next((m) => m.t === 'chat');
    assert.equal(relayed.from, joined.you);
    console.log('ok  other messages are relayed to the room');

    host.close();
    const closed = await friend.next((m) => m.t === 'closed');
    assert.ok(closed.reason);
    console.log('ok  room closes when the host leaves');

    friend.close();
    bad.close();
    console.log('\nAll server tests passed.');
  } finally {
    server.kill();
  }
})().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
