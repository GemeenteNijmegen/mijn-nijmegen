/**
 * @jest-environment jsdom
 */
/// <reference lib="dom" />
import { setupVerIdEmbedded } from '../verid-embedded';

const ERROR_TEXT = 'Inloggen met uw ID Wallet is niet gelukt. Probeer het opnieuw.';

function json(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function setup(fetchImpl: jest.Mock) {
  document.body.innerHTML = `
    <a href="/login?method=IDWallet" data-verid-embedded>ID Wallet</a>
    <div id="verid-embed" hidden></div>
    <p id="verid-embed-error" hidden role="alert"></p>`;
  const listeners: Record<string, Array<(e?: any) => void>> = {};
  const component: any = {
    open: jest.fn(() => {
      // Listeners must be attached before open()
      for (const n of ['onComplete', 'onError', 'onCancel']) {
        if (!listeners[n]) { throw new Error(`${n} not attached before open`); }
      }
    }),
    destroy: jest.fn(),
  };
  for (const n of ['onReady', 'onComplete', 'onError', 'onCancel']) {
    component[n] = jest.fn((l: any) => {
      (listeners[n] ||= []).push(l); return () => undefined;
    });
  }
  const mount = jest.fn(() => component);
  const navigate = jest.fn();
  const sleep = jest.fn(async () => undefined);
  setupVerIdEmbedded(document, { mount: mount as any, fetch: fetchImpl as any, navigate, sleep });
  const link = document.querySelector('a[data-verid-embedded]') as HTMLAnchorElement;
  const click = async () => {
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(ev);
    await new Promise(r => setTimeout(r, 0));
    return ev;
  };
  const fire = async (n: string, arg?: any) => {
    listeners[n].forEach(l => l(arg));
    await new Promise(r => setTimeout(r, 0));
  };
  const embed = () => document.getElementById('verid-embed') as HTMLElement;
  const err = () => document.getElementById('verid-embed-error') as HTMLElement;
  return { mount, navigate, sleep, component, link, click, fire, embed, err };
}

describe('setupVerIdEmbedded', () => {
  test('click starts a session, mounts the component and opens it after attaching listeners', async () => {
    const f = jest.fn().mockResolvedValue(json({ sessionContext: 'ctx' }));
    const t = setup(f);
    const ev = await t.click();
    expect(ev.defaultPrevented).toBe(true);
    expect(f).toHaveBeenCalledWith('/login/verid/session', {
      method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' },
    });
    expect(t.link.hasAttribute('aria-disabled')).toBe(false); // Usable: it reopens the drawer on a phone
    expect(t.embed().hidden).toBe(false);
    expect(t.mount).toHaveBeenCalledWith({ container: t.embed(), sessionContext: 'ctx' });
    expect(t.component.open).toHaveBeenCalledTimes(1);
  });

  test('a redirect answer navigates without mounting', async () => {
    const t = setup(jest.fn().mockResolvedValue(json({ redirect: '/' })));
    await t.click();
    expect(t.navigate).toHaveBeenCalledWith('/');
    expect(t.mount).not.toHaveBeenCalled();
  });

  test('onComplete polls until completed and navigates', async () => {
    const f = jest.fn()
      .mockResolvedValueOnce(json({ sessionContext: 'ctx' }))
      .mockResolvedValueOnce(json({ status: 'pending' }))
      .mockResolvedValueOnce(json({ status: 'completed', redirect: '/' }));
    const t = setup(f);
    await t.click();
    await t.fire('onComplete');
    expect(f).toHaveBeenCalledWith('/login/verid/status', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    expect(t.sleep).toHaveBeenCalledWith(1000);
    expect(t.navigate).toHaveBeenCalledWith('/');
  });

  test('polling continues after a network error, up to the maximum number of attempts', async () => {
    const f = jest.fn()
      .mockResolvedValueOnce(json({ sessionContext: 'ctx' }))
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(json({ status: 'completed', redirect: '/' }));
    const t = setup(f);
    await t.click();
    await t.fire('onComplete');
    expect(t.sleep).toHaveBeenCalledTimes(1);
    expect(t.navigate).toHaveBeenCalledWith('/');

    const offline = jest.fn().mockResolvedValueOnce(json({ sessionContext: 'ctx' })).mockRejectedValue(new TypeError('network'));
    const t2 = setup(offline);
    await t2.click();
    await t2.fire('onComplete');
    expect(offline).toHaveBeenCalledTimes(31);
    expect(t2.err().textContent).toBe(ERROR_TEXT);
  });

  test('a server error while polling is retried, up to 3 times', async () => {
    const f = jest.fn()
      .mockResolvedValueOnce(json({ sessionContext: 'ctx' }))
      .mockResolvedValueOnce(json({ status: 'failed' }, 500))
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ status: 'completed', redirect: '/' }));
    const t = setup(f);
    await t.click();
    await t.fire('onComplete');
    expect(t.navigate).toHaveBeenCalledWith('/');

    const down = jest.fn().mockResolvedValueOnce(json({ sessionContext: 'ctx' })).mockResolvedValue(json({}, 500));
    const t2 = setup(down);
    await t2.click();
    await t2.fire('onComplete');
    expect(down).toHaveBeenCalledTimes(4); // Session and 3 polls
    expect(t2.err().textContent).toBe(ERROR_TEXT);
  });

  test('failed status, a non-OK response and polling timeout show the error', async () => {
    for (const status of [json({ status: 'failed' }), json({}, 500), { ok: false, status: 500, json: async () => { throw new Error('x'); } } as any]) {
      const f = jest.fn().mockResolvedValueOnce(json({ sessionContext: 'ctx' })).mockResolvedValue(status);
      const t = setup(f);
      await t.click();
      await t.fire('onComplete');
      expect(t.component.destroy).toHaveBeenCalled();
      expect(t.err().hidden).toBe(false);
      expect(t.err().textContent).toBe(ERROR_TEXT);
      expect(t.navigate).not.toHaveBeenCalled();
    }
    const f = jest.fn().mockResolvedValueOnce(json({ sessionContext: 'ctx' })).mockResolvedValue(json({ status: 'pending' }));
    const t = setup(f);
    await t.click();
    await t.fire('onComplete');
    expect(f).toHaveBeenCalledTimes(31);
    expect(t.err().textContent).toBe(ERROR_TEXT);
  });

  test('fallbacks: loader_unavailable, 404 and network error follow the href; 503 shows the error', async () => {
    let t = setup(jest.fn().mockResolvedValue(json({ sessionContext: 'ctx' })));
    await t.click();
    await t.fire('onError', { error: 'loader_unavailable' });
    expect(t.navigate).toHaveBeenCalledWith(t.link.href);

    t = setup(jest.fn().mockResolvedValue(json({ error: 'not_found' }, 404)));
    await t.click();
    expect(t.navigate).toHaveBeenCalledWith(t.link.href);

    t = setup(jest.fn().mockRejectedValue(new TypeError('network')));
    await t.click();
    expect(t.navigate).toHaveBeenCalledWith(t.link.href);

    t = setup(jest.fn().mockResolvedValue(json({ error: 'unavailable' }, 503)));
    await t.click();
    expect(t.navigate).not.toHaveBeenCalled();
    expect(t.err().textContent).toBe(ERROR_TEXT);
    expect(t.err().hidden).toBe(false);
  });

  test('other onError codes leave the card in place', async () => {
    const t = setup(jest.fn().mockResolvedValue(json({ sessionContext: 'ctx' })));
    await t.click();
    await t.fire('onError', { error: 'origin_not_allowed' });
    expect(t.navigate).not.toHaveBeenCalled();
    expect(t.component.destroy).not.toHaveBeenCalled();
    expect(t.embed().hidden).toBe(false);
  });

  test('a click while the card is mounted reopens it (closed phone drawer) in the same session', async () => {
    const f = jest.fn().mockResolvedValue(json({ sessionContext: 'ctx' }));
    const t = setup(f);
    await t.click();
    await t.click();
    expect(t.component.open).toHaveBeenCalledTimes(2);
    expect(f).toHaveBeenCalledTimes(1);
    expect(t.mount).toHaveBeenCalledTimes(1);
    expect(t.component.destroy).not.toHaveBeenCalled();
  });

  test('a click after an error in the card replaces it with a fresh session', async () => {
    const f = jest.fn().mockResolvedValue(json({ sessionContext: 'ctx' }));
    const t = setup(f);
    await t.click();
    await t.fire('onError', { error: 'server_error' });
    expect(t.component.destroy).not.toHaveBeenCalled();
    await t.click();
    expect(t.component.destroy).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.mount).toHaveBeenCalledTimes(2);
    // One card at a time: the old one is gone before the new one is mounted
    expect(t.component.destroy.mock.invocationCallOrder[0]).toBeLessThan(t.mount.mock.invocationCallOrder[1]);
    // The new card reopens like the first one
    await t.click();
    expect(t.mount).toHaveBeenCalledTimes(2);
    expect(t.component.open).toHaveBeenCalledTimes(3);
  });

  test('clicks are ignored while the session is requested and while polling, also after Try again in the card', async () => {
    let answer: (r: Response) => void = () => undefined;
    const f = jest.fn().mockImplementation(() => new Promise<Response>(r => { answer = r; }));
    const t = setup(f);
    await t.click();
    await t.click();
    expect(f).toHaveBeenCalledTimes(1);
    answer(json({ sessionContext: 'ctx' }));
    await new Promise(r => setTimeout(r, 0));
    await t.fire('onError', { error: 'server_error' });
    await t.fire('onComplete'); // Try again in the card succeeded, the poll is now waiting
    await t.click();
    expect(f).toHaveBeenCalledTimes(2); // Session and poll: a new session would replace the state being polled
    answer(json({ status: 'completed', redirect: '/' }));
    await new Promise(r => setTimeout(r, 0));
    expect(t.navigate).toHaveBeenCalledWith('/');
  });

  test('a click after a failed poll starts a fresh session', async () => {
    const f = jest.fn()
      .mockResolvedValueOnce(json({ sessionContext: 'ctx' }))
      .mockResolvedValueOnce(json({ status: 'failed' }))
      .mockResolvedValue(json({ sessionContext: 'ctx' }));
    const t = setup(f);
    await t.click();
    await t.fire('onComplete');
    await t.click();
    expect(t.mount).toHaveBeenCalledTimes(2);
    expect(t.err().hidden).toBe(true);
  });

  test('onCancel destroys, hides and re-enables; next click fetches a fresh session', async () => {
    const f = jest.fn().mockResolvedValue(json({ sessionContext: 'ctx' }));
    const t = setup(f);
    await t.click();
    await t.fire('onCancel');
    expect(t.component.destroy).toHaveBeenCalled();
    expect(t.embed().hidden).toBe(true);
    expect(t.link.hasAttribute('aria-disabled')).toBe(false);
    await t.click();
    expect(f).toHaveBeenCalledTimes(2);
    expect(t.mount).toHaveBeenCalledTimes(2);
  });
  test('a throwing mount cleans up and falls back to the href', async () => {
    const t = setup(jest.fn().mockResolvedValue(json({ sessionContext: 'ctx' })));
    t.mount.mockImplementation(() => { throw new Error('loader not on ver.id'); });
    await t.click();
    expect(t.navigate).toHaveBeenCalledWith(t.link.href);
    expect(t.embed().hidden).toBe(true);
    expect(t.link.hasAttribute('aria-disabled')).toBe(false);
    expect(t.err().hidden).toBe(true);
  });

  test('a throwing open destroys the component and falls back to the href', async () => {
    const t = setup(jest.fn().mockResolvedValue(json({ sessionContext: 'ctx' })));
    t.component.open.mockImplementation(() => { throw new Error('boom'); });
    await t.click();
    expect(t.component.destroy).toHaveBeenCalled();
    expect(t.navigate).toHaveBeenCalledWith(t.link.href);
    expect(t.embed().hidden).toBe(true);
    expect(t.link.hasAttribute('aria-disabled')).toBe(false);
  });

  test('modified and non-primary clicks are left to the browser', async () => {
    const f = jest.fn();
    const t = setup(f);
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
      t.link.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    await new Promise(r => setTimeout(r, 0));
    expect(f).not.toHaveBeenCalled();
    expect(t.link.hasAttribute('aria-disabled')).toBe(false);
  });

  test('the error is un-hidden and emptied before the text is set, so role=alert announces it', async () => {
    const f = jest.fn().mockResolvedValue(json({ error: 'unavailable' }, 503));
    const t = setup(f);
    const steps: string[] = [];
    const el = t.err();
    const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')!;
    Object.defineProperty(el, 'textContent', {
      configurable: true,
      get() { return desc.get!.call(el); },
      set(v: string) { steps.push(`${el.hidden ? 'hidden' : 'visible'}:${v}`); desc.set!.call(el, v); },
    });
    await t.click();
    expect(steps).toEqual(['visible:', `visible:${ERROR_TEXT}`]);
  });
});
