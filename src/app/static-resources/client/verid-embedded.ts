/// <reference lib="dom" />
// Bundled into the browser script by esbuild, so a devDependency is intended
// eslint-disable-next-line import/no-extraneous-dependencies
import { mountVeridEmbeddedComponent } from '@ver-id/embedded-browser-client';

const ERROR_TEXT = 'Inloggen met uw ID Wallet is niet gelukt. Probeer het opnieuw.';
const POLL_ATTEMPTS = 30;
const POLL_INTERVAL_MS = 1000;
const JSON_HEADERS = { Accept: 'application/json' };

export interface VerIdEmbeddedDeps {
  mount: typeof mountVeridEmbeddedComponent;
  fetch: typeof fetch;
  navigate: (url: string) => void;
  sleep: (ms: number) => Promise<void>;
}

export function setupVerIdEmbedded(doc: Document, deps: VerIdEmbeddedDeps): void {
  const link = doc.querySelector<HTMLAnchorElement>('a[data-verid-embedded]');
  const container = doc.getElementById('verid-embed');
  const errorEl = doc.getElementById('verid-embed-error');
  if (!link || !container || !errorEl) {
    return;
  }

  const setBusy = (busy: boolean) => {
    if (busy) {
      link.setAttribute('aria-disabled', 'true');
    } else {
      link.removeAttribute('aria-disabled');
    }
  };
  const showError = () => {
    // Visible and empty first, then the text: a role=alert region announces the change, also on a repeated failure
    errorEl.hidden = false;
    errorEl.textContent = '';
    errorEl.textContent = ERROR_TEXT;
  };

  /** Poll the status endpoint. Anything unexpected counts as failed. */
  async function poll(): Promise<string | undefined> {
    for (let i = 0; i < POLL_ATTEMPTS; i++) {
      if (i > 0) {
        await deps.sleep(POLL_INTERVAL_MS);
      }
      try {
        const response = await deps.fetch('/login/verid/status', { credentials: 'same-origin', headers: JSON_HEADERS });
        if (!response.ok) { return undefined; }
        const body = await response.json();
        if (body.status === 'completed' && typeof body.redirect === 'string') { return body.redirect; }
        if (body.status !== 'pending') { return undefined; }
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  link.addEventListener('click', async (event) => {
    // Leave modified and non-primary clicks (new tab, etc.) to the browser
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    if (link.getAttribute('aria-disabled') === 'true') {
      return;
    }
    setBusy(true);
    errorEl.hidden = true;

    let response: Response;
    try {
      response = await deps.fetch('/login/verid/session', { method: 'POST', credentials: 'same-origin', headers: JSON_HEADERS });
    } catch {
      deps.navigate(link.href); // Network error: fall back to the redirect flow
      return;
    }
    if (response.status === 404) {
      deps.navigate(link.href);
      return;
    }
    let body: any;
    try {
      body = response.ok ? await response.json() : undefined;
    } catch {
      body = undefined;
    }
    if (body?.redirect) {
      deps.navigate(body.redirect);
      return;
    }
    if (!body?.sessionContext) {
      showError();
      setBusy(false);
      return;
    }

    container.hidden = false;
    let component: ReturnType<typeof deps.mount> | undefined;
    try {
      component = deps.mount({ container, sessionContext: body.sessionContext });
      setupComponent(component);
      component.open();
    } catch {
      // mount() throws for e.g. an unreachable loader or an invalid context: use the redirect flow
      try { component?.destroy(); } catch { /* ignore */ }
      container.hidden = true;
      setBusy(false);
      deps.navigate(link.href);
    }
  });

  function setupComponent(component: ReturnType<typeof deps.mount>) {
    component.onComplete(async () => {
      const redirect = await poll();
      if (redirect) {
        deps.navigate(redirect);
      } else {
        component.destroy();
        showError();
        setBusy(false);
      }
    });
    component.onError((e) => {
      if (e.error === 'loader_unavailable') {
        deps.navigate(link.href);
      }
      // Other errors are shown by the Ver.iD card itself
    });
    component.onCancel(() => {
      component.destroy();
      container.hidden = true;
      setBusy(false);
    });
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    setupVerIdEmbedded(document, {
      mount: mountVeridEmbeddedComponent,
      fetch: window.fetch.bind(window),
      navigate: (url) => window.location.assign(url),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  });
}
