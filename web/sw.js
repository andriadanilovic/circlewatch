// Lets the phone's video player read a movie that is still arriving (Original quality).
// The page holds the pieces; when the player asks for a byte range of /cw-stream/..., this
// worker asks the page for those bytes and answers the player with them.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/cw-stream/')) {
    e.respondWith(serve(e, url));
  }
});

async function askPage(client, request) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 120000);
    channel.port1.onmessage = (msg) => {
      clearTimeout(timer);
      resolve(msg.data);
    };
    client.postMessage(request, [channel.port2]);
  });
}

async function serve(e, url) {
  const streamId = url.pathname.split('/')[2];
  const range = /bytes=(\d*)-(\d*)/.exec(e.request.headers.get('range') || '');
  const start = range && range[1] ? Number(range[1]) : 0;
  const end = range && range[2] ? Number(range[2]) : null;

  const clients = [];
  const own = e.clientId && (await self.clients.get(e.clientId));
  if (own) clients.push(own);
  for (const c of await self.clients.matchAll({ type: 'window' })) if (c !== own) clients.push(c);

  for (const client of clients) {
    const reply = await askPage(client, { type: 'cw-range', streamId, start, end });
    if (!reply || reply.missing) continue; // not this page's stream
    if (reply.error) return new Response(reply.error, { status: 416 });
    return new Response(reply.data, {
      status: 206,
      headers: {
        'content-type': reply.contentType,
        'content-length': String(reply.data.byteLength),
        'content-range': `bytes ${reply.start}-${reply.start + reply.data.byteLength - 1}/${reply.total}`,
        'accept-ranges': 'bytes',
      },
    });
  }
  return new Response('Stream not found', { status: 404 });
}
