/**
 * WebView Preload Hook — 100% Native WebSocket Observer & Packet Injector.
 *
 * - Captures IN/OUT WebSocket frames directly inside the guest page main world.
 * - Keeps live references to active open WebSocket instances and NativeWebSocket.prototype.send.
 * - Executes direct originalSend.call(activeSocket, payload) for Auto-Move & Auto-Chat
 *   without touching DOM inputs or simulating mouse clicks.
 * - Locks down DevTools shortcuts & context menu inside the guest page.
 */

import * as crypto from 'crypto';
import { ipcRenderer, webFrame } from 'electron';

const SESSION_NONCE = crypto.randomBytes(16).toString('hex');

interface InjectPayload {
  isBinary: boolean;
  base64?: string;
  text?: string;
}

// Forward captured frames from page-world hook -> Electron Main
window.addEventListener('message', (event: MessageEvent) => {
  if (
    event.source !== window ||
    !event.data ||
    event.data.__emNonce !== SESSION_NONCE ||
    event.data.__dir !== 'from-page'
  ) {
    return;
  }
  const payload = event.data;
  if (payload.kind === 'open') {
    ipcRenderer.send('webview-ws:open', { url: payload.url });
  } else if (payload.kind === 'close') {
    ipcRenderer.send('webview-ws:close', { url: payload.url });
  } else if (payload.kind === 'frame') {
    ipcRenderer.send('webview-ws:frame', {
      direction: payload.direction,
      url: payload.url,
      transport: payload.transport,
      isBinary: payload.isBinary,
      text: payload.text,
      base64: payload.base64,
      timestamp: payload.timestamp,
      injected: payload.injected === true,
    });
  } else if (payload.kind === 'inject-result') {
    ipcRenderer.send('webview-ws:inject-result', {
      ok: payload.ok === true,
      reason: payload.reason || '',
    });
  }
});

// Forward native WS send commands from Electron Main -> page-world hook
ipcRenderer.on('webview-ws:inject-send', (_ev, msg: InjectPayload) => {
  window.postMessage(
    {
      __emNonce: SESSION_NONCE,
      __dir: 'to-page',
      kind: 'inject-send',
      isBinary: Boolean(msg.isBinary),
      base64: msg.base64 || '',
      text: msg.text || '',
    },
    '*'
  );
});

// Block DevTools / view-source / inspect shortcuts inside guest page
window.addEventListener(
  'keydown',
  (e: KeyboardEvent) => {
    const key = e.key.toLowerCase();
    if (
      key === 'f12' ||
      (e.ctrlKey && e.shiftKey && (key === 'i' || key === 'j' || key === 'c')) ||
      (e.ctrlKey && key === 'u')
    ) {
      e.preventDefault();
      e.stopPropagation();
    }
  },
  true
);

window.addEventListener(
  'contextmenu',
  (e: MouseEvent) => {
    e.preventDefault();
  },
  true
);

// Inject WebSocket hook + native originalSend injector into guest page main world
const injectScript = `
(function () {
  if (window.__emNativeWsInstalled) return;
  window.__emNativeWsInstalled = true;

  const NONCE = ${JSON.stringify(SESSION_NONCE)};
  const NativeWebSocket = window.WebSocket;
  if (!NativeWebSocket) return;
  const originalSend = NativeWebSocket.prototype.send;

  const liveSockets = [];

  function toBase64(uint8) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < uint8.length; i += chunk) {
      bin += String.fromCharCode.apply(null, uint8.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function fromBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out.buffer;
  }

  function detectTransport(url, text) {
    if (typeof url === 'string' && (url.includes('socket.io') || url.includes('EIO='))) {
      return 'socketio';
    }
    if (typeof text === 'string' && /^4[0-4]/.test(text)) {
      return 'socketio';
    }
    return 'websocket';
  }

  function forwardFrame(direction, url, data, injected) {
    const ts = Date.now();
    if (typeof data === 'string') {
      window.postMessage({
        __emNonce: NONCE,
        __dir: 'from-page',
        kind: 'frame',
        direction,
        url,
        transport: detectTransport(url, data),
        isBinary: false,
        text: data,
        timestamp: ts,
        injected: Boolean(injected)
      }, '*');
      return;
    }

    if (data instanceof ArrayBuffer) {
      window.postMessage({
        __emNonce: NONCE,
        __dir: 'from-page',
        kind: 'frame',
        direction,
        url,
        transport: detectTransport(url, null),
        isBinary: true,
        base64: toBase64(new Uint8Array(data)),
        timestamp: ts,
        injected: Boolean(injected)
      }, '*');
      return;
    }

    if (ArrayBuffer.isView(data)) {
      const u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      window.postMessage({
        __emNonce: NONCE,
        __dir: 'from-page',
        kind: 'frame',
        direction,
        url,
        transport: detectTransport(url, null),
        isBinary: true,
        base64: toBase64(u8),
        timestamp: ts,
        injected: Boolean(injected)
      }, '*');
      return;
    }

    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      data.arrayBuffer().then(function (ab) {
        window.postMessage({
          __emNonce: NONCE,
          __dir: 'from-page',
          kind: 'frame',
          direction,
          url,
          transport: detectTransport(url, null),
          isBinary: true,
          base64: toBase64(new Uint8Array(ab)),
          timestamp: ts,
          injected: Boolean(injected)
        }, '*');
      }).catch(function () {});
    }
  }

  function pickActiveGameSocket() {
    for (let i = liveSockets.length - 1; i >= 0; i--) {
      const entry = liveSockets[i];
      if (!entry || !entry.ws || entry.ws.readyState !== NativeWebSocket.OPEN) continue;
      if (entry.isGameSocket) return entry;
    }
    for (let i = liveSockets.length - 1; i >= 0; i--) {
      const entry = liveSockets[i];
      if (entry && entry.ws && entry.ws.readyState === NativeWebSocket.OPEN) return entry;
    }
    return null;
  }

  // Handle native ws.send() injection requests from Electron Main
  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data || ev.data.__emNonce !== NONCE || ev.data.__dir !== 'to-page') {
      return;
    }
    if (ev.data.kind !== 'inject-send') return;

    const target = pickActiveGameSocket();
    if (!target) {
      window.postMessage({
        __emNonce: NONCE,
        __dir: 'from-page',
        kind: 'inject-result',
        ok: false,
        reason: 'NO_ACTIVE_SOCKET'
      }, '*');
      return;
    }

    try {
      const payload = ev.data.isBinary ? fromBase64(ev.data.base64) : String(ev.data.text || '');
      originalSend.call(target.ws, payload);
      forwardFrame('OUT', target.url, payload, true);
      window.postMessage({
        __emNonce: NONCE,
        __dir: 'from-page',
        kind: 'inject-result',
        ok: true,
        reason: ''
      }, '*');
    } catch (err) {
      window.postMessage({
        __emNonce: NONCE,
        __dir: 'from-page',
        kind: 'inject-result',
        ok: false,
        reason: String(err && err.message ? err.message : err)
      }, '*');
    }
  });

  function HookedWebSocket(url, protocols) {
    const ws = protocols !== undefined
      ? new NativeWebSocket(url, protocols)
      : new NativeWebSocket(url);

    const urlStr = typeof url === 'string' ? url : String(url);
    const lowUrl = urlStr.toLowerCase();
    const isGameSocket =
      lowUrl.includes('ziga') ||
      lowUrl.includes('chess') ||
      lowUrl.includes('xiangqi') ||
      lowUrl.includes('game') ||
      lowUrl.includes('socket.io');

    const entry = { ws, url: urlStr, isGameSocket };
    liveSockets.push(entry);

    ws.addEventListener('open', function () {
      window.postMessage({ __emNonce: NONCE, __dir: 'from-page', kind: 'open', url: urlStr }, '*');
    });

    ws.addEventListener('close', function () {
      const idx = liveSockets.indexOf(entry);
      if (idx >= 0) liveSockets.splice(idx, 1);
      window.postMessage({ __emNonce: NONCE, __dir: 'from-page', kind: 'close', url: urlStr }, '*');
    });

    ws.addEventListener('message', function (ev) {
      forwardFrame('IN', urlStr, ev.data, false);
    });

    ws.send = function (data) {
      try {
        forwardFrame('OUT', urlStr, data, false);
      } catch (e) {}
      return originalSend.call(ws, data);
    };

    return ws;
  }

  HookedWebSocket.prototype = NativeWebSocket.prototype;
  HookedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
  HookedWebSocket.OPEN = NativeWebSocket.OPEN;
  HookedWebSocket.CLOSING = NativeWebSocket.CLOSING;
  HookedWebSocket.CLOSED = NativeWebSocket.CLOSED;

  window.WebSocket = HookedWebSocket;
})();
`;

void webFrame.executeJavaScript(injectScript).catch(() => {
  // Ignore if frame not ready yet
});
