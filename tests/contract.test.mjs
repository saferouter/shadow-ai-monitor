/*
 * The extension's side of the event contract (1c-16).
 *
 * The collector validates inbound envelopes against
 * `spec/event-envelope.schema.json`, and its conformance suite proves
 * the collector side. Nothing proved THIS side: `SR.buildEvent` could
 * drift from the contract and nothing would notice until a collector
 * 400'd a real batch. This test validates envelopes built by
 * `SR.buildEvent` against the VENDORED contract schema
 * (`tests/fixtures/event-envelope.schema.json`, pinned to the
 * collector commit in .github/workflows/test.yml — CI diffs the
 * fixture against the pinned upstream file, so the vendored copy
 * cannot rot silently).
 *
 * The schema validator below is a deliberately small subset of
 * JSON Schema (type, enum, required, properties, additionalProperties,
 * min/maxLength, min/maxProperties, minimum/maximum) — exactly the
 * keywords the contract schema uses, and no runtime dependency.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/events.js');
const SR = globalThis.SR;

const schema = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/event-envelope.schema.json'), 'utf8')
);

function matchesType(value, type) {
  switch (type) {
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    default: return false;
  }
}

function validate(value, node, where, problems) {
  if (node.enum) {
    if (!node.enum.includes(value)) problems.push(`${where}: ${JSON.stringify(value)} is not in the enum`);
    return;
  }
  // A union type ("type": ["string", "null"]) accepts any listed member.
  if (Array.isArray(node.type)) {
    const members = node.type.filter((t) => t !== 'null');
    if (value === null ? !node.type.includes('null') : !members.some((t) => matchesType(value, t))) {
      problems.push(`${where}: ${JSON.stringify(value)} is not one of ${node.type.join('|')}`);
    }
    return;
  }
  switch (node.type) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        problems.push(`${where}: expected an object`);
        return;
      }
      const props = node.properties ?? {};
      for (const key of node.required ?? []) {
        if (value[key] === undefined) problems.push(`${where}: missing required "${key}"`);
      }
      const extra = Object.keys(value).filter((k) => !(k in props));
      if (node.additionalProperties === false && extra.length) {
        problems.push(`${where}: unexpected keys ${extra.join(', ')}`);
      }
      if (node.minProperties !== undefined && Object.keys(value).length < node.minProperties) {
        problems.push(`${where}: fewer than ${node.minProperties} properties`);
      }
      if (node.maxProperties !== undefined && Object.keys(value).length > node.maxProperties) {
        problems.push(`${where}: more than ${node.maxProperties} properties`);
      }
      for (const [key, sub] of Object.entries(value)) {
        const propSchema = props[key] ?? (typeof node.additionalProperties === 'object' ? node.additionalProperties : null);
        if (propSchema) validate(sub, propSchema, `${where}.${key}`, problems);
      }
      return;
    }
    case 'string': {
      if (typeof value !== 'string') { problems.push(`${where}: expected a string`); return; }
      if (node.minLength !== undefined && value.length < node.minLength) problems.push(`${where}: shorter than ${node.minLength}`);
      if (node.maxLength !== undefined && value.length > node.maxLength) problems.push(`${where}: longer than ${node.maxLength}`);
      return;
    }
    case 'integer': {
      if (!Number.isInteger(value)) { problems.push(`${where}: expected an integer, got ${JSON.stringify(value)}`); return; }
      if (node.minimum !== undefined && value < node.minimum) problems.push(`${where}: below the minimum ${node.minimum}`);
      if (node.maximum !== undefined && value > node.maximum) problems.push(`${where}: above the maximum ${node.maximum}`);
      return;
    }
    default:
      problems.push(`${where}: unpinned schema type ${node.type} — extend the mini-validator if the contract grows one`);
  }
}

function contractProblems(envelope) {
  const problems = [];
  validate(envelope, schema, 'envelope', problems);
  return problems;
}

test('every envelope the reporter builds satisfies the vendored contract schema', () => {
  const envelopes = [
    // The plain paste: full classes, strong split derived by the builder.
    SR.buildEvent({ site: 'chatgpt.com', type: 'paste', action: 'warned', classes: { pan: 2, email: 1 }, strongIdentifiers: 2, bytes: 1024 }),
    // Upload with the scan fields (valid on upload by contract).
    SR.buildEvent({ site: 'docs.google.com', type: 'upload', action: 'audited', classes: {}, bytes: 5000, scannedBytes: 4000, unscannedFiles: 1 }),
    // The late-block addendum: delta amounts under the same submissionId
    // the settled report carried.
    SR.buildEvent({ site: 'docs.google.com', type: 'upload', action: 'blocked', classes: { pan: 1 }, strongClasses: { pan: 1 }, bytes: 5000, scannedBytes: 1000, unscannedFiles: 0, submissionId: '11111111-1111-4111-8111-111111111111' }),
    // A visit: no identifiers by contract.
    SR.buildEvent({ site: 'chatgpt.com', type: 'visit', action: 'allowed', classes: {}, bytes: 0 }),
    // An appeal: carries the event it contests.
    SR.buildEvent({ site: 'chatgpt.com', type: 'exception-request', action: 'blocked', classes: {}, bytes: 0, relatedEventId: 'ev-1' }),
    // Managed identity: subject rides along.
    SR.buildEvent({ site: 'chatgpt.com', type: 'paste', action: 'blocked', classes: { aadhaar: 1 }, bytes: 32, subject: { user: 'R. Rao', email: 'r.rao@example.com' } }),
  ];
  for (const envelope of envelopes) {
    assert.deepEqual(contractProblems(envelope), [], `envelope ${envelope.eventId}: ${contractProblems(envelope).join('; ')}`);
  }
});

test('a stricter collector that rejects unknown fields can still ingest every envelope', () => {
  // The reference collector drops unknown fields; a hand-stricter one may
  // reject them instead. That is only survivable if every field the
  // reporter can emit is a NAMED property of the contract schema — so
  // validate the same envelopes against the schema with the envelope-level
  // additionalProperties flipped to false. If buildEvent grows a field the
  // schema does not name, this test fails before any collector does.
  const strict = { ...schema, additionalProperties: false };
  const envelopes = [
    SR.buildEvent({ site: 'chatgpt.com', type: 'paste', action: 'warned', classes: { pan: 1 }, bytes: 10 }),
    SR.buildEvent({ site: 'chatgpt.com', type: 'upload', action: 'blocked', classes: { pan: 1 }, strongClasses: { pan: 1 }, bytes: 4096, scannedBytes: 4096, unscannedFiles: 0, submissionId: '22222222-2222-4222-8222-222222222222' }),
    SR.buildEvent({ site: 'chatgpt.com', type: 'drop', action: 'allowed', classes: {}, bytes: 8, submissionId: '33333333-3333-4333-8333-333333333333' }),
    SR.buildEvent({ site: 'chatgpt.com', type: 'visit', action: 'allowed', classes: {}, bytes: 0 }),
    SR.buildEvent({ site: 'chatgpt.com', type: 'exception-request', action: 'blocked', classes: {}, bytes: 0, relatedEventId: 'ev-1' }),
    SR.buildEvent({ site: 'chatgpt.com', type: 'paste', action: 'blocked', classes: { aadhaar: 1 }, bytes: 32, subject: { user: 'R. Rao', email: 'r.rao@example.com' } }),
  ];
  for (const envelope of envelopes) {
    const problems = [];
    validate(envelope, strict, 'envelope', problems);
    assert.deepEqual(problems, [], `strict envelope ${envelope.eventId}: ${problems.join('; ')}`);
  }
});

test('schemaVersion is pinned to 1 and the builder never emits a different one', () => {
  for (const type of ['paste', 'drop', 'upload', 'visit', 'exception-request']) {
    const e = SR.buildEvent({ site: 'x.com', type, action: 'audited', classes: {} });
    assert.equal(e.schemaVersion, 1);
  }
});

test('the contract fixture is the collector\'s current schema', () => {
  // Belt and braces beside the CI diff: the fixture must be the draft
  // 2020-12 schema describing v1, with the five required keys.
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual([...schema.required].sort(), ['action', 'classes', 'eventId', 'site', 'type']);
  assert.deepEqual(schema.properties.schemaVersion.enum, [1]);
});
