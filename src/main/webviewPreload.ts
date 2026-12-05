/**
 * WebView Preload Hook — captures Socket.IO & WebSocket IN/OUT frames directly
 * inside the Electron <webview> Chromium page (replaces Android LocalLoopbackVpnService).
 */

import { ipcRenderer, webFrame } from 'electron';

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// Listen for postMessage events emitted by our injected page-world hook
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || !event.data || event.data.__emchessWsHook !== true) {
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
    });
  }
});

// Inject WebSocket + Socket.IO observer into the guest page main world
const injectScript = `
(function () {
  if (window.__emchessHookInstalled) return;
  window.__emchessHookInstalled = true;

  const NativeWebSocket = window.WebSocket;
  if (!NativeWebSocket) return;

  function toBase64(uint8) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < uint8.length; i += chunk) {
      bin += String.fromCharCode.apply(null, uint8.subarray(i, i + chunk));
    }
    return btoa(bin);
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

  function forwardFrame(direction, url, data) {
    const ts = Date.now();
    if (typeof data === 'string') {
      window.postMessage({
        __emchessWsHook: true,
        kind: 'frame',
        direction,
        url,
        transport: detectTransport(url, data),
        isBinary: false,
        text: data,
        timestamp: ts
      }, '*');
      return;
    }

    if (data instanceof ArrayBuffer) {
      window.postMessage({
        __emchessWsHook: true,
        kind: 'frame',
        direction,
        url,
        transport: detectTransport(url, null),
        isBinary: true,
        base64: toBase64(new Uint8Array(data)),
        timestamp: ts
      }, '*');
      return;
    }

    if (ArrayBuffer.isView(data)) {
      const u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      window.postMessage({
        __emchessWsHook: true,
        kind: 'frame',
        direction,
        url,
        transport: detectTransport(url, null),
        isBinary: true,
        base64: toBase64(u8),
        timestamp: ts
      }, '*');
      return;
    }

    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      data.arrayBuffer().then(function (ab) {
        window.postMessage({
          __emchessWsHook: true,
          kind: 'frame',
          direction,
          url,
          transport: detectTransport(url, null),
          isBinary: true,
          base64: toBase64(new Uint8Array(ab)),
          timestamp: ts
        }, '*');
      }).catch(function () {});
    }
  }

  function HookedWebSocket(url, protocols) {
    const ws = protocols !== undefined
      ? new NativeWebSocket(url, protocols)
      : new NativeWebSocket(url);

    const urlStr = typeof url === 'string' ? url : String(url);

    ws.addEventListener('open', function () {
      window.postMessage({ __emchessWsHook: true, kind: 'open', url: urlStr }, '*');
    });

    ws.addEventListener('close', function () {
      window.postMessage({ __emchessWsHook: true, kind: 'close', url: urlStr }, '*');
    });

    ws.addEventListener('message', function (ev) {
      forwardFrame('IN', urlStr, ev.data);
    });

    const origSend = ws.send.bind(ws);
    ws.send = function (data) {
      try {
        forwardFrame('OUT', urlStr, data);
      } catch (e) {}
      return origSend(data);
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

// Unused helper export kept for type completeness
export { arrayBufferToBase64 };
