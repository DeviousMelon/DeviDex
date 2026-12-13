// Live updates, replacing Supabase Realtime.
//
// Each signed-in person gets one Durable Object (named by their user id). Their
// open tabs keep a WebSocket to it; when the API changes something they should
// see (a new chat message, someone joining a group, a friend request), it asks
// that person's object to pass a small event to their tabs. The sites refetch
// or patch what's on screen from there.
//
// Sockets use the hibernation API: an idle connection costs nothing, and the
// object wakes only to deliver an event. Pings are answered without waking it.

import type { LiveEvent } from './rpc/common';

export const LIVE_PROTOCOL = 'devidex.v1';

export class LiveHub {
  constructor(
    private state: DurableObjectState,
    _env: Env,
  ) {
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/connect') {
      // A person rarely has more than a few tabs open; cap it anyway.
      if (this.state.getWebSockets().length >= 20) return new Response('Too many connections.', { status: 429 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client, headers: { 'sec-websocket-protocol': LIVE_PROTOCOL } });
    }
    if (url.pathname === '/notify' && request.method === 'POST') {
      const body = await request.text();
      for (const socket of this.state.getWebSockets()) {
        try {
          socket.send(body);
        } catch {
          // Closing; the runtime cleans it up.
        }
      }
      return new Response(null, { status: 204 });
    }
    return new Response('Not found.', { status: 404 });
  }

  // Tabs don't send anything but pings (answered automatically above).
  webSocketMessage() {}

  webSocketClose(socket: WebSocket, code: number) {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {
      // Already closed.
    }
  }

  webSocketError() {}
}

/** Delivers queued events. Runs after the response has gone (waitUntil). */
export async function deliver(env: Env, queue: Array<{ userIds: Set<string>; event: LiveEvent }>) {
  if (!env.LIVE || !queue.length) return;
  const perUser = new Map<string, LiveEvent[]>();
  for (const { userIds, event } of queue) {
    for (const userId of userIds) {
      const list = perUser.get(userId) ?? [];
      list.push(event);
      perUser.set(userId, list);
    }
  }
  await Promise.all(
    [...perUser].map(async ([userId, events]) => {
      try {
        const stub = env.LIVE.get(env.LIVE.idFromName(userId));
        await stub.fetch('https://live/notify', { method: 'POST', body: JSON.stringify({ events }) });
      } catch (error) {
        // A missed live update only means someone refreshes by hand.
        console.warn('Live update failed', error);
      }
    }),
  );
}

/** Opens a person's live connection. The caller has already checked their login. */
export function connect(env: Env, userId: string, request: Request): Promise<Response> {
  const stub = env.LIVE.get(env.LIVE.idFromName(userId));
  return stub.fetch(new Request('https://live/connect', { headers: request.headers }));
}
