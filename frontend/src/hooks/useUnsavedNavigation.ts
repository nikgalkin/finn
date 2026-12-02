import { useEffect, useState } from 'react';
import { UNSAVED_NAVIGATION_REQUEST_EVENT, type UnsavedNavigationRequestDetail } from '../lib/unsavedNavigation';
import { useEscapeToDashboard } from './useEscapeToDashboard';

export function useUnsavedNavigation({ isDirty, escapeBlocked }: { isDirty: boolean; escapeBlocked: boolean }) {
  const [pendingNavigation, setPendingNavigation] = useState<string | null>(null);

  useEscapeToDashboard({
    blocked: escapeBlocked || pendingNavigation !== null,
    confirmWhen: isDirty,
    onConfirmRequired: () => setPendingNavigation('/')
  });

  useEffect(() => {
    if (!isDirty) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const handleLinkClick = (event: MouseEvent) => {
      if (pendingNavigation !== null || event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

      const anchor = (event.target as Element | null)?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor || anchor.target === '_blank') return;

      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin || !url.hash.startsWith('#/')) return;

      event.preventDefault();
      event.stopPropagation();
      setPendingNavigation(url.hash.slice(1));
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('click', handleLinkClick, true);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('click', handleLinkClick, true);
    };
  }, [isDirty, pendingNavigation]);

  useEffect(() => {
    const handleNavigationRequest = (event: Event) => {
      const route = (event as CustomEvent<UnsavedNavigationRequestDetail>).detail?.route;
      if (route) setPendingNavigation(route);
    };

    window.addEventListener(UNSAVED_NAVIGATION_REQUEST_EVENT, handleNavigationRequest);
    return () => window.removeEventListener(UNSAVED_NAVIGATION_REQUEST_EVENT, handleNavigationRequest);
  }, []);

  return { pendingNavigation, cancelLeave: () => setPendingNavigation(null) };
}
