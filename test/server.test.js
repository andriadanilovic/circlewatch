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
        setTimeout(() => rej(new Error("timed out waiting for message")), 4000);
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
    env: { ...process.env, PORT: String(PORT), RECONNECT_GRACE_MS: '1500' },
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

    friend.send2({ t: 'note', text: 'hi' });
    const relayed = await host.next((m) => m.t === 'note');
    assert.equal(relayed.from, joined.you);
    console.log('ok  other messages are relayed to the room');

    friend.send2({ t: 'chat', text: `  ${'x'.repeat(600)}  ` });
    const chat = await host.next((m) => m.t === 'chat');
    assert.deepEqual([chat.msg.from, chat.msg.name, chat.msg.text.length], [joined.you, 'Marko', 500]);
    await friend.next((m) => m.t === 'chat'); // the sender sees it too
    const late = await client();
    late.send2({ t: 'join', code, name: 'Late', device: 'phone' });
    const lateJoined = await late.next((m) => m.t === 'joined');
    assert.equal(lateJoined.chat.length, 1);
    assert.equal(lateJoined.room.members.find((m) => m.name === 'Late').device, 'phone');
    late.send2({ t: 'leave' });
    console.log('ok  chat reaches everyone; late joiners get recent chat; phones are marked');

    friend.send2({ t: 'hd', duration: 100 }); // only the host may
    host.send2({ t: 'hd', duration: 7000 });
    const hd = await friend.next((m) => m.t === 'room' && m.room.hd);
    assert.deepEqual(hd.room.hd, { duration: 7000, segmentSeconds: 4 });
    console.log('ok  host can add a 1080p version for phones');

    const sneaky = await client();
    sneaky.send2({ t: 'create', name: 'X', movie: { name: 'totally-a-movie.exe', size: 1000 } });
    assert.match((await sneaky.next((m) => m.t === 'error')).msg, /video/);
    sneaky.send2({ t: 'create', name: 'X', movie: { name: 'film.mkv', size: -5 } });
    assert.equal((await sneaky.next((m) => m.t === 'error')).t, 'error');
    console.log('ok  rooms for non-video files are refused');

    const pest = await client();
    pest.send2({ t: 'join', code, name: 'Pest' });
    const pestJoined = await pest.next((m) => m.t === 'joined');
    friend.send2({ t: 'kick', id: pestJoined.you }); // not the host: ignored
    host.send2({ t: 'kick', id: created.you }); // host can't kick themselves
    host.send2({ t: 'kick', id: pestJoined.you });
    assert.match((await pest.next((m) => m.t === 'closed')).reason, /removed/);
    const afterKick = await host.next((m) => m.t === 'room' && m.room.members.length === 2);
    assert.deepEqual(afterKick.room.members.map((m) => m.name), ['Host', 'Marko']);
    console.log('ok  only the host can remove someone');

    // Friend's connection drops: they stay in the room (shown as away) and can resume.
    friend.close();
    const away = await host.next((m) => m.t === 'room' && m.room.members.some((x) => x.away));
    assert.equal(away.room.members.length, 2);
    const friendAgain = await client();
    friendAgain.send2({ t: 'resume', code, token: joined.token });
    const resumed = await friendAgain.next((m) => m.t === 'joined');
    assert.equal(resumed.you, joined.you);
    await host.next((m) => m.t === 'room' && m.room.members.every((x) => !x.away));
    console.log('ok  dropped connection resumes the same place');

    const stranger = await client();
    stranger.send2({ t: 'resume', code, token: 'not-a-real-token' });
    assert.equal((await stranger.next((m) => m.t === 'resume-failed')).t, 'resume-failed');
    console.log('ok  resume needs the secret token');

    // Host drops and doesn't come back: after the grace period the room closes.
    host.close();
    const closed = await friendAgain.next((m) => m.t === 'closed');
    assert.ok(closed.reason);
    console.log('ok  room closes when the host leaves');

    // Code guessing: after 10 wrong codes in total (1 above + 9 here) the address must wait,
    // even if the next guess would be right.
    // Screen sharing: 1080p needs no movie length; older apps are asked to update; the host can
    // start alone; signals reach the friend.
    const sharer = await client();
    sharer.send2({ t: 'create', name: 'Sharer', movie: { name: 'b.mkv', size: 10, mode: 'screen', quality: '1080p' } });
    const shareRoom = (await sharer.next((m) => m.t === 'joined')).room;
    assert.equal(shareRoom.movie.mode, 'screen');
    assert.equal(shareRoom.movie.quality, '1080p');
    assert.equal(shareRoom.hd, null);
    sharer.send2({ t: 'control', action: 'start' });
    assert.equal((await sharer.next((m) => m.t === 'playback')).playback.action, 'start');
    const oldApp = await client();
    oldApp.send2({ t: 'join', code: shareRoom.code, name: 'Old' });
    assert.match((await oldApp.next((m) => m.t === 'error')).msg, /Update CircleWatch/);
    const viewer = await client();
    viewer.send2({ t: 'join', code: shareRoom.code, name: 'Viewer', caps: ['screen'] });
    const viewerJoined = await viewer.next((m) => m.t === 'joined');
    assert.ok(viewerJoined.room.playback, 'a viewer joining late sees the movie is on');
    sharer.send2({ t: 'signal', to: viewerJoined.you, s: 's', data: { sid: 'x', sdp: { type: 'offer', sdp: 'v=0' } } });
    const sig = await viewer.next((m) => m.t === 'signal');
    assert.equal(sig.s, 's');
    assert.equal(sig.data.sid, 'x');
    assert.equal((await fetch(`http://localhost:${PORT}/shared/screenshare.js`)).status, 200);
    console.log('ok  screen-share rooms: alone start, old apps asked to update, signals relayed');

    // Guests of a live stream can jump: the host shares the movie's length, a guest's jump
    // reaches everyone (the host's player follows it, so the stream shows it live).
    viewer.send2({ t: 'length', length: 5400 });
    sharer.send2({ t: 'length', length: 5400.4 });
    const withLength = await viewer.next((m) => m.t === 'room' && m.room.length);
    assert.equal(withLength.room.length, 5400.4, 'only the host can set the length');
    viewer.send2({ t: 'control', action: 'seek', position: 1234 });
    const jumped = await sharer.next((m) => m.t === 'playback' && m.playback.action === 'seek');
    assert.equal(jumped.playback.position, 1234);
    assert.equal(jumped.playback.by, viewerJoined.you);
    assert.equal((await viewer.next((m) => m.t === 'playback' && m.playback.action === 'seek')).playback.position, 1234);
    console.log('ok  live stream: host shares the length, a guest jump reaches everyone');

    const guesser = await client();
    for (let i = 0; i < 9; i++) {
      guesser.send2({ t: 'join', code: `ZZZ-ZZ${i + 2}`, name: 'G' });
      assert.match((await guesser.next((m) => m.t === 'error')).msg, /doesn't exist/);
    }
    guesser.send2({ t: 'create', name: 'H2', movie: { name: 'a.mp4', size: 10 } });
    const room2 = (await guesser.next((m) => m.t === 'joined')).room.code;
    const late2 = await client();
    late2.send2({ t: 'join', code: room2, name: 'Late' });
    assert.match((await late2.next((m) => m.t === 'error')).msg, /Too many wrong/);
    console.log('ok  too many wrong codes blocks further tries');

    // The server also answers plain web requests (hosting providers check this).
    const page = await fetch(`http://localhost:${PORT}/health`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /running/);
    const app = await fetch(`http://localhost:${PORT}/join/K7F-29Q`);
    assert.equal(app.status, 200);
    assert.match(app.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal((await fetch(`http://localhost:${PORT}/../package.json`)).status, 404);
    console.log('ok  status page responds');


    for (const c of [friendAgain, bad, sneaky, pest, guesser, late, late2, stranger, sharer, oldApp, viewer]) c.close();
    console.log('\nAll server tests passed.');
  } finally {
    server.kill();
  }
})().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
