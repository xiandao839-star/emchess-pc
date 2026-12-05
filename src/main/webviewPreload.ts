/**
 * WebView Preload Hook — 100% Native WebSocket Observer, Packet Injector & Ad Blocker.
 *
 * - Captures IN/OUT WebSocket frames directly inside the guest page main world.
 * - Executes direct originalSend.call(target.ws, payload) for Auto-Move & Auto-Chat
 *   without touching game canvas or chat DOM inputs.
 * - Passively reads logged-in user profile hint from storage for instant seat matching.
 * - Hides banner ads via CSS and auto-dismisses ad popup modals via MutationObserver.
 */

import * as crypto from 'crypto';
import { ipcRenderer, webFrame } from 'electron';

const SESSION_NONCE = crypto.randomBytes(16).toString('hex');

interface InjectPayload {
  isBinary: boolean;
  base64?: string;
  text?: string;
}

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
  } else if (payload.kind === 'user-hint') {
    ipcRenderer.send('webview-ws:user-hint', {
      userId: payload.userId || '',
      username: payload.username || '',
    });
  } else if (payload.kind === 'inject-result') {
    ipcRenderer.send('webview-ws:inject-result', {
      ok: payload.ok === true,
      reason: payload.reason || '',
    });
  }
});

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

ipcRenderer.on('webview-ws:reset-session', () => {
  window.postMessage(
    {
      __emNonce: SESSION_NONCE,
      __dir: 'to-page',
      kind: 'reset-session',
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

// Inject WebSocket hook + passive user-identity hint + banner/popup ad cleaner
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

  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data || ev.data.__emNonce !== NONCE || ev.data.__dir !== 'to-page') {
      return;
    }
    if (ev.data.kind === 'reset-session') {
      try {
        for (let i = liveSockets.length - 1; i >= 0; i--) {
          const entry = liveSockets[i];
          if (entry && entry.ws && entry.ws.readyState <= NativeWebSocket.OPEN) {
            try { entry.ws.close(); } catch (e) {}
          }
        }
        liveSockets.length = 0;
      } catch (e) {}
      try { window.localStorage && window.localStorage.clear(); } catch (e) {}
      try { window.sessionStorage && window.sessionStorage.clear(); } catch (e) {}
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
      probeStoredUserIdentity();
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

  // Passively read logged-in userId/username from web storage for instant seat detection
  function probeStoredUserIdentity() {
    try {
      const storages = [window.localStorage, window.sessionStorage];
      let foundId = '';
      let foundName = '';
      for (const st of storages) {
        if (!st) continue;
        for (let i = 0; i < st.length; i++) {
          const k = st.key(i) || '';
          const v = st.getItem(k) || '';
          const lk = k.toLowerCase();
          if ((lk === 'userid' || lk === 'uid' || lk === 'user_id') && v && !foundId) {
            foundId = v.trim();
          }
          if ((lk === 'username' || lk === 'displayname' || lk === 'nickname' || lk === 'user_name') && v && !foundName) {
            foundName = v.trim();
          }
          if (v.startsWith('{') && v.endsWith('}') && v.length < 4096) {
            try {
              const obj = JSON.parse(v);
              if (obj && typeof obj === 'object') {
                const idVal = obj.userId || obj.uid || obj.id || (obj.user && (obj.user.id || obj.user.uid));
                const nameVal = obj.username || obj.userName || obj.displayName || obj.nickname || (obj.user && (obj.user.username || obj.user.name));
                if (idVal && !foundId) foundId = String(idVal);
                if (nameVal && !foundName) foundName = String(nameVal);
              }
            } catch (e) {}
          }
        }
      }
      if (foundId || foundName) {
        window.postMessage({
          __emNonce: NONCE,
          __dir: 'from-page',
          kind: 'user-hint',
          userId: foundId,
          username: foundName
        }, '*');
      }
    } catch (e) {}
  }

  // Ad Blocker CSS + Popup Modal Auto-Closer (scoped strictly to ads, never touches game canvas)
  function installAdCleaner() {
    if (document.getElementById('__em_ad_cleaner_css')) return;
    const style = document.createElement('style');
    style.id = '__em_ad_cleaner_css';
    style.textContent = [
      'ins.adsbygoogle,',
      '.adsbygoogle,',
      '[id^="google_ads"],',
      '[id*="google_ads"],',
      '[id^="div-gpt-ad"],',
      '[class*="ad-banner"],',
      '[class*="banner-ad"],',
      '[class*="ads-banner"],',
      '[class*="ads-container"],',
      '[class*="ads-wrapper"],',
      '[class*="ad-sidebar"],',
      '[class*="floating-ad"],',
      '[class*="sticky-ad"],',
      '[class*="popup-ad"],',
      '[class*="ad-popup"],',
      '[class*="modal-ad"],',
      'iframe[src*="googlesyndication"],',
      'iframe[src*="doubleclick"],',
      'iframe[src*="googleadservices"],',
      'iframe[src*="adservice"],',
      'iframe[src*="admicro"],',
      'iframe[src*="adtima"],',
      'iframe[src*="eclick"],',
      'iframe[src*="mgid"],',
      'iframe[src*="taboola"],',
      'iframe[src*="popads"] { display: none !important; visibility: hidden !important; pointer-events: none !important; width: 0 !important; height: 0 !important; }'
    ].join('\\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function isLikelyAdOverlay(el) {
    if (!el || el.nodeType !== 1) return false;
    // Never touch elements containing the Xiangqi game canvas
    if (el.tagName === 'CANVAS' || el.querySelector('canvas')) return false;

    const idCls = ((el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '')).toLowerCase();
    if (/(^|[\\s_-])(ads?|banner-ad|ad-modal|ad-popup|popup-ad|modal-ad|adsbygoogle|google_ads|interstitial)([\\s_-]|$)/.test(idCls)) {
      return true;
    }
    if (el.querySelector('ins.adsbygoogle, iframe[src*="doubleclick"], iframe[src*="googlesyndication"], iframe[src*="admicro"], iframe[src*="adtima"]')) {
      return true;
    }
    const style = window.getComputedStyle(el);
    if ((style.position === 'fixed' || style.position === 'absolute') && Number(style.zIndex || 0) >= 100) {
      const txt = (el.innerText || '').toLowerCase();
      if (txt.includes('quảng cáo') || txt.includes('skip ad') || txt.includes('bỏ qua quảng cáo') || txt.includes('advertisement')) {
        return true;
      }
    }
    return false;
  }

  function dismissAdPopups() {
    try {
      installAdCleaner();
      const candidates = document.querySelectorAll(
        'div[class*="modal"], div[class*="popup"], div[class*="overlay"], div[class*="ad"], aside[class*="ad"], ins.adsbygoogle'
      );
      candidates.forEach(function (el) {
        if (!isLikelyAdOverlay(el)) return;
        const closeBtn = el.querySelector(
          'button[aria-label*="close" i], button[class*="close" i], .close, .btn-close, [data-dismiss="modal"], [class*="skip" i]'
        );
        if (closeBtn && typeof closeBtn.click === 'function') {
          closeBtn.click();
        } else {
          // Try finding small close button by text ('×', '✕', 'Đóng', 'Bỏ qua')
          const btns = el.querySelectorAll('button, a, span');
          let clicked = false;
          for (let i = 0; i < btns.length; i++) {
            const t = (btns[i].textContent || '').trim().toLowerCase();
            if (t === '×' || t === '✕' || t === 'x' || t === 'đóng' || t === 'bỏ qua' || t === 'skip') {
              if (typeof btns[i].click === 'function') {
                btns[i].click();
                clicked = true;
                break;
              }
            }
          }
          if (!clicked) {
            el.style.setProperty('display', 'none', 'important');
          }
        }
      });
    } catch (e) {}
  }

  function startAdObserver() {
    installAdCleaner();
    dismissAdPopups();
    probeStoredUserIdentity();

    let scheduled = false;
    const observer = new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      setTimeout(function () {
        scheduled = false;
        dismissAdPopups();
      }, 250);
    });
    if (document.documentElement) {
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    setInterval(dismissAdPopups, 3000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startAdObserver, { once: true });
  } else {
    startAdObserver();
  }
})();
`;

void webFrame.executeJavaScript(injectScript).catch(() => {
  // Ignore if frame not ready yet
});
