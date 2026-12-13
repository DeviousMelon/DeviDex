import { supabase } from './supabase';
import { accessToken } from './api';

// Live updates from DeviDex's Worker, replacing Supabase Realtime.
//
// One WebSocket per tab, opened while something is listening and the person is
// signed in. The Worker sends small events ("a message arrived in chat X",
// "your friend requests changed"); pages patch or refetch from there. If the
// connection drops it comes back on its own, and listeners get a
// 'reconnected' event so they can catch up on anything missed meanwhile.

export type LiveEvent =
  | { type: 'message'; conversationId: string; message: Record<string, unknown> }
  | { type: 'members'; conversationId: string }
  | { type: 'friends' }
  | { type: 'reconnected' };

type Listener = (event: LiveEvent) => void;

const listeners = new Set<Listener>();
let socket: WebSocket | null = null;
let pingTimer: number | undefined;
let retryTimer: number | undefined;
let retryDelay = 1000;
let opening = false;
let hasConnectedBefore = false;

function emit(event: LiveEvent) {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch (error) {
      console.error('Live update handler failed', error);
    }
  }
}

function close() {
  window.clearInterval(pingTimer);
  window.clearTimeout(retryTimer);
  const current = socket;
  socket = null;
  if (current) {
    current.onclose = null;
    current.close(1000);
  }
}

function scheduleRetry() {
  window.clearTimeout(retryTimer);
  if (!listeners.size) return;
  retryTimer = window.setTimeout(() => void open(), retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30_000);
}

async function open() {
  if (socket || opening || !listeners.size) return;
  opening = true;
  try {
    const token = await accessToken();
    if (!token || !listeners.size) return;
    const url = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/api/live`;
    // Browsers can't set headers on a WebSocket, so the login token travels
    // in the subprotocol list; the Worker checks it before connecting.
    const next = new WebSocket(url, ['devidex.v1', `bearer.${token}`]);
    socket = next;
    next.onopen = () => {
      retryDelay = 1000;
      if (hasConnectedBefore) emit({ type: 'reconnected' });
      hasConnectedBefore = true;
      // Keeps proxies from closing an idle connection; answered by Cloudflare
      // without waking anything up.
      window.clearInterval(pingTimer);
      pingTimer = window.setInterval(() => {
        if (next.readyState === WebSocket.OPEN) next.send('ping');
      }, 30_000);
    };
    next.onmessage = (message) => {
      if (message.data === 'pong') return;
      try {
        const body = JSON.parse(String(message.data)) as { events?: LiveEvent[] };
        for (const event of body.events ?? []) emit(event);
      } catch {
        // Not ours; ignore.
      }
    };
    next.onclose = () => {
      if (socket === next) socket = null;
      window.clearInterval(pingTimer);
      scheduleRetry();
    };
  } finally {
    opening = false;
  }
}

/** Listen for live updates. Returns the function that stops listening. */
export function subscribeLive(listener: Listener): () => void {
  listeners.add(listener);
  void open();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      close();
      hasConnectedBefore = false;
    }
  };
}

// A new login (or signing out) means a new connection for the right person.
supabase?.auth.onAuthStateChange((event) => {
  if (event !== 'SIGNED_IN' && event !== 'SIGNED_OUT') return;
  window.setTimeout(() => {
    close();
    hasConnectedBefore = false;
    retryDelay = 1000;
    void open();
  }, 0);
});
