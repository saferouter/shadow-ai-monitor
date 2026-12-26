/*
 * Secrets at rest: the seal/open cycle that keeps tokens and the device
 * credential out of content-script-readable plaintext in storage.local.
 * The key holder is injected (no IndexedDB in the test harness); the
 * crypto is Node's WebCrypto — the same API surface Chrome provides.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/secrets.js');
const SR = globalThis.SR;

// An in-memory key holder standing in for the extension origin's IndexedDB.
function memoryBackend() {
  const state = { key: null };
  return {
    state,
    backend: {
      async getKey() {
        if (!state.key) {
          state.key = await crypto.subtle.generateKey(
            { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
          );
        }
        return state.key;
      },
    },
  };
}

test('a sealed value opens to the same value and is opaque at rest', async () => {
  const { backend } = memoryBackend();
  SR.setSecretsBackend(backend);
  const value = { token: 'tok-123', enrollmentToken: 'enr-456' };
  const sealed = await SR.sealValue(value);
  assert.ok(sealed && sealed.v === 1, 'sealed shape');
  const json = JSON.stringify(sealed);
  assert.ok(!json.includes('tok-123') && !json.includes('enr-456'),
    'no plaintext secret survives in the sealed record');
  assert.deepEqual(await SR.openValue(sealed), value);
});

test('plaintext values pass through unchanged (graceful degradation)', async () => {
  const { backend } = memoryBackend();
  SR.setSecretsBackend(backend);
  const legacy = { credential: 'cred-1', destination: 'https://gov.example/' };
  assert.equal(await SR.openValue(legacy), legacy, 'a plaintext record opens as itself');
  // And a null record stays null.
  assert.equal(await SR.openValue(null), null);
});

test('a corrupted sealed record opens to null, never to a guess', async () => {
  const { backend } = memoryBackend();
  SR.setSecretsBackend(backend);
  const sealed = await SR.sealValue({ token: 't' });
  const broken = JSON.parse(JSON.stringify(sealed));
  broken.ct = broken.ct.replace(/./, (c) => (c === 'A' ? 'B' : 'A'));
  broken.iv = broken.iv; // keep iv: the ciphertext alone must fail auth
  assert.equal(await SR.openValue(broken), null);
});

test('keys are per-holder: a record sealed by one backend cannot open under another', async () => {
  const a = memoryBackend();
  const b = memoryBackend();
  SR.setSecretsBackend(a.backend);
  const sealed = await SR.sealValue({ token: 't' });
  SR.setSecretsBackend(b.backend);
  assert.equal(await SR.openValue(sealed), null, 'a foreign key cannot open the record');
  SR.setSecretsBackend(a.backend);
  assert.deepEqual(await SR.openValue(sealed), { token: 't' }, 'the own key still opens it');
});
