// The playing-screen controls. They only display and report: the main screen shares each
// action with the room, so pause/play/seek happen for everyone.

const $ = (id) => document.getElementById(id);
const { formatTime } = window.CWSync;
const IDLE_MS = 2500;

let view = { title: '', members: [], running: false, countdown: null, inSync: 0, total: 0, connected: true, chat: [], me: null };
let seenChat = 0; // messages already seen (for the unread dot)
let local = { position: 0, duration: 0, volume: 100, muted: false };
let dragging = null; // position (s) while dragging the scrubber

// ---------- rendering ----------

function avatarEl(m, cls = 'avatar') {
  const el = document.createElement('div');
  el.className = cls;
  el.style.background = m.color;
  el.textContent = (m.name[0] || '?').toUpperCase();
  el.title = m.name;
  return el;
}

function renderView() {
  $('title').textContent = view.title;
  document.title = `${view.title} · CircleWatch`;
  $('avatars').replaceChildren(...view.members.map((m) => avatarEl(m)));

  const badge = $('sync-badge');
  badge.classList.toggle('ok', view.connected && view.inSync === view.total);
  badge.classList.toggle('warn', !view.connected || view.inSync < view.total);
  $('sync-text').textContent = !view.connected
    ? 'Reconnecting…'
    : view.inSync === view.total
      ? `All ${view.total} in sync`
      : `${view.inSync} of ${view.total} in sync`;

  // (SVG icons have no .hidden property, so toggle the attribute itself.)
  $('icon-play').toggleAttribute('hidden', view.running);
  $('icon-pause').toggleAttribute('hidden', !view.running);
  $('toggle').setAttribute('aria-label', view.running ? 'Pause for everyone' : 'Play for everyone');

  renderSidebar();

  const cd = $('countdown');
  cd.hidden = view.countdown == null;
  if (view.countdown != null) cd.textContent = String(view.countdown);
  updateIdle();
}

function renderTime() {
  const duration = local.duration || 0;
  const pos = dragging != null ? dragging : local.position;
  const pct = duration ? Math.min(100, (pos / duration) * 100) : 0;
  $('fill').style.width = `${pct}%`;
  $('knob').style.left = `${pct}%`;
  $('time-now').textContent = formatTime(pos);
  $('time-total').textContent = formatTime(duration);
  const s = $('scrubber');
  s.setAttribute('aria-valuemax', String(Math.round(duration)));
  s.setAttribute('aria-valuenow', String(Math.round(pos)));
  s.setAttribute('aria-valuetext', formatTime(pos));
  $('vol-wave').toggleAttribute('hidden', local.muted);
  $('vol-x').toggleAttribute('hidden', !local.muted);
  if (document.activeElement !== $('volume')) $('volume').value = String(Math.round(local.volume));
}

let toastTimer;
function showToast(t) {
  const el = $('toast');
  const toast = typeof t === 'string' ? { text: t } : t;
  el.replaceChildren();
  if (toast.member) el.append(avatarEl(toast.member));
  el.append(document.createTextNode(toast.text));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2500);
}

// ---------- chat and people ----------

function sidebarOpen() {
  return !$('sidebar').hidden;
}

function renderSidebar() {
  const people = view.members.map((m) => {
    const li = document.createElement('li');
    li.className = 'person';
    li.append(avatarEl(m));
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = `${m.name}${m.id === view.me ? ' (you)' : ''}${m.device === 'phone' ? ' · phone' : ''}`;
    const st = document.createElement('span');
    st.className = `state ${m.sync === 'synced' ? 'ok' : m.sync ? 'warn' : ''}`;
    st.textContent = m.sync || '';
    li.append(who, st);
    return li;
  });
  $('people').replaceChildren(...people);

  const box = $('messages');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const msgs = view.chat.map((c) => {
    const div = document.createElement('div');
    div.className = 'msg';
    const name = document.createElement('span');
    name.className = 'name';
    name.style.color = c.color;
    name.textContent = c.name;
    div.append(name, document.createTextNode(c.text));
    return div;
  });
  if (!msgs.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'No messages yet. Say hi!';
    msgs.push(empty);
  }
  box.replaceChildren(...msgs);
  if (atBottom) box.scrollTop = box.scrollHeight;

  // New messages while the sidebar is closed: a dot, and a short preview.
  if (view.chat.length > seenChat) {
    const latest = view.chat[view.chat.length - 1];
    if (sidebarOpen()) seenChat = view.chat.length;
    else if (seenChat) {
      $('unread').hidden = false;
      if (latest.from !== view.me) showToast({ text: `${latest.name}: ${latest.text}`, member: latest });
    }
    if (!seenChat && !sidebarOpen()) seenChat = view.chat.length; // history from before: not "new"
  }
}

function toggleSidebar(open = !sidebarOpen()) {
  $('sidebar').hidden = !open;
  document.body.classList.toggle('sidebar-open', open);
  if (open) {
    seenChat = view.chat.length;
    $('unread').hidden = true;
    $('messages').scrollTop = $('messages').scrollHeight;
    $('chat-input').focus();
  }
  updateIdle();
}

$('chat-toggle').addEventListener('click', () => toggleSidebar());
$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chat-input').value.trim();
  if (text) act({ type: 'chat', text });
  $('chat-input').value = '';
});
$('chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    toggleSidebar(false);
    e.stopPropagation();
  }
});

// ---------- hiding the controls while watching ----------

let idleTimer;
function updateIdle() {
  clearTimeout(idleTimer);
  document.body.classList.remove('idle');
  // Only hide while the movie runs and nobody is interacting.
  if (view.running && dragging == null && !sidebarOpen()) {
    idleTimer = setTimeout(() => document.body.classList.add('idle'), IDLE_MS);
  }
}
document.addEventListener('mousemove', updateIdle);
document.addEventListener('mousedown', updateIdle);

// ---------- actions ----------

const act = (action) => window.cwOverlay.action(action);


$('toggle').addEventListener('click', () => act({ type: 'toggle' }));
$('leave').addEventListener('click', () => act({ type: 'leave' }));
$('no-picture').addEventListener('click', () => act({ type: 'player-window' }));
$('fullscreen').addEventListener('click', () => act({ type: 'fullscreen' }));
$('subs').addEventListener('click', async () => {
  const text = await window.cwOverlay.local('subtitles');
  if (text) showToast(text);
});
$('mute').addEventListener('click', () => window.cwOverlay.local('mute'));
$('volume').addEventListener('input', (e) => window.cwOverlay.local('volume', Number(e.target.value)));

// Clicking the video itself also plays/pauses; double-click toggles full screen.
document.addEventListener('click', (e) => {
  if (e.target === document.body || e.target === document.documentElement) act({ type: 'toggle' });
});
document.addEventListener('dblclick', (e) => {
  if (e.target === document.body || e.target === document.documentElement) act({ type: 'fullscreen' });
});

function scrubPosition(e) {
  const rect = $('scrubber').getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  return frac * (local.duration || 0);
}
$('scrubber').addEventListener('pointerdown', (e) => {
  if (!local.duration) return;
  $('scrubber').setPointerCapture(e.pointerId);
  dragging = scrubPosition(e);
  renderTime();
});
$('scrubber').addEventListener('pointermove', (e) => {
  const tip = $('hover-time');
  if (!local.duration) return;
  const pos = scrubPosition(e);
  tip.hidden = false;
  tip.textContent = formatTime(pos);
  tip.style.left = `${(pos / local.duration) * 100}%`;
  if (dragging != null) {
    dragging = pos;
    renderTime();
  }
});
$('scrubber').addEventListener('pointerleave', () => ($('hover-time').hidden = true));
$('scrubber').addEventListener('pointerup', () => {
  if (dragging == null) return;
  act({ type: 'seek', position: dragging });
  dragging = null;
  updateIdle();
});

document.addEventListener('keydown', (e) => {
  if (e.target && e.target.tagName === 'INPUT') return;
  const key = e.key.toLowerCase();
  if (key === ' ' || key === 'k') act({ type: 'toggle' });
  else if (key === 'arrowleft') act({ type: 'skip', by: -10 });
  else if (key === 'arrowright') act({ type: 'skip', by: 10 });
  else if (key === 'f') act({ type: 'fullscreen' });
  else if (key === 'escape') act({ type: 'exit-fullscreen' });
  else if (key === 'm') window.cwOverlay.local('mute');
  else if (key === 'c') $('subs').click();
  else if (key === 't') toggleSidebar(true);
  else if (key === 'arrowup') window.cwOverlay.local('volume', Math.min(100, local.volume + 5));
  else if (key === 'arrowdown') window.cwOverlay.local('volume', Math.max(0, local.volume - 5));
  else return;
  e.preventDefault();
  updateIdle();
});

// ---------- updates from the app ----------

window.cwOverlay.onView((v) => {
  view = v;
  renderView();
});
window.cwOverlay.onState((s) => {
  local = s;
  renderTime();
});
window.cwOverlay.onToast(showToast);

renderView();
renderTime();
