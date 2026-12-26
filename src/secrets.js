/*
 * Shadow AI Monitor — secrets at rest.
 *
 * chrome.storage.local is readable from content scripts by default: the
 * governance tokens and the device credential must not sit there in
 * plaintext. They are sealed with an AES-GCM key that lives in this
 * extension origin's IndexedDB — an origin content scripts cannot reach
 * (their storage calls open the page's origin, not the extension's). The
 * service worker and the trusted extension pages share the key.
 *
 * What this layer is: a wall between content-script reads and secrets at
 * rest. What it is not: protection against a compromised renderer —
 * content-script code runs inside that renderer, and a renderer compromise
 * is outside what an extension can defend here (see docs/PRIVACY.md).
 *
 * Graceful degradation: without WebCrypto or IndexedDB the values fall
 * back to plaintext (durability beats hardening); real Chrome always has
 * both. The key holder is injectable so tests can run the cycle without
 * IndexedDB.
 */
(function () {
  'use strict';
  const SR = (globalThis.SR = globalThis.SR || {});

  const DB = 'shadow-ai-monitor-secrets';
  const STORE = 'keys';
  const KEY_ID = 'secrets-aes-256-gcm';

  // The injected holder is parked on a stable global so re-evaluating this
  // module (the worker re-imports its scripts on every load) keeps the
  // backend an earlier load installed.
  let injected = globalThis.__SAM_SECRETS_BACKEND__ || null;

  function defaultBackend() {
    return {
      async getKey() {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
        const db = await new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const read = new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, 'readonly');
          const rq = tx.objectStore(STORE).get(KEY_ID);
          rq.onsuccess = () => resolve(rq.result);
          rq.onerror = () => reject(rq.error);
        });
        let key = await read;
        if (!key) {
          key = await crypto.subtle.generateKey(
            { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
          );
          await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(key, KEY_ID);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        }
        return key;
      },
    };
  }

  async function getKey() {
    return (injected || defaultBackend()).getKey();
  }

  const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  // Seal a JSON-serializable value. Returns null when sealing is
  // unavailable or fails — the caller then stores the value in plaintext
  // (and openValue passes plaintext through unchanged).
  SR.sealValue = async function (value) {
    try {
      if (!globalThis.crypto || !crypto.subtle) return null;
      const key = await getKey();
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        new TextEncoder().encode(JSON.stringify(value))
      );
      return { v: 1, iv: b64(iv), ct: b64(new Uint8Array(ct)) };
    } catch (e) {
      return null;
    }
  };

  // Open a sealed value. A plaintext value (or an absent one) is returned
  // unchanged; an unopenable sealed value is treated as absent — a key
  // mismatch must never be papered over by pretending the secret is zero.
  SR.openValue = async function (sealed) {
    if (!sealed || typeof sealed !== 'object' || sealed.v !== 1) return sealed || null;
    try {
      if (!globalThis.crypto || !crypto.subtle) return null;
      const key = await getKey();
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: unb64(sealed.iv) },
        key,
        unb64(sealed.ct)
      );
      return JSON.parse(new TextDecoder().decode(plain));
    } catch (e) {
      return null;
    }
  };

  SR.setSecretsBackend = function (b) {
    injected = b;
    globalThis.__SAM_SECRETS_BACKEND__ = b;
  };
})();
