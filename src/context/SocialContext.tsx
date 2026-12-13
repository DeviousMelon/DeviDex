import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { apiCall } from '../lib/api';
import { subscribeLive } from '../lib/live';
import { useAuth } from './AuthContext';

interface SocialContextValue {
  /** Friend requests waiting for you to answer. */
  incomingRequests: number;
  /** Conversations with messages you have not read. */
  unreadConversations: number;
  refreshCounts: () => Promise<void>;
}

const SocialContext = createContext<SocialContextValue | undefined>(undefined);

/**
 * Keeps the header badges current. Counts are fetched on sign-in, whenever the
 * tab regains focus, and live when the Worker says a friend request or a
 * message for this person arrived (lib/live.ts).
 */
export function SocialProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [incomingRequests, setIncomingRequests] = useState(0);
  const [unreadConversations, setUnreadConversations] = useState(0);

  const refreshCounts = useCallback(async () => {
    if (!user) {
      setIncomingRequests(0);
      setUnreadConversations(0);
      return;
    }

    const [requests, unread] = await Promise.all([
      apiCall<number>('count_incoming_friend_requests', undefined, 0),
      apiCall<number>('get_unread_conversation_count', undefined, 0),
    ]);

    // Either call failing simply leaves that badge at zero rather than
    // breaking the header.
    setIncomingRequests(requests.error ? 0 : Number(requests.data ?? 0));
    setUnreadConversations(unread.error ? 0 : Number(unread.data ?? 0));
  }, [user]);

  useEffect(() => {
    void refreshCounts();
    if (!user) return;

    const stop = subscribeLive((event) => {
      if (event.type === 'friends' || event.type === 'reconnected' || (event.type === 'message' && event.message.deleted_at == null)) {
        void refreshCounts();
      }
    });

    const onFocus = () => void refreshCounts();
    window.addEventListener('focus', onFocus);

    return () => {
      window.removeEventListener('focus', onFocus);
      stop();
    };
  }, [refreshCounts, user]);

  const value = useMemo(
    () => ({ incomingRequests, unreadConversations, refreshCounts }),
    [incomingRequests, unreadConversations, refreshCounts],
  );

  return <SocialContext.Provider value={value}>{children}</SocialContext.Provider>;
}

export function useSocial() {
  const context = useContext(SocialContext);
  if (!context) throw new Error('useSocial must be used inside <SocialProvider>.');
  return context;
}
