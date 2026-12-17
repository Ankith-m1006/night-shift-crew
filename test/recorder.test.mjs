import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recordedStep } from '../src/bad-night/recorder.mjs';

const request = (path, headers = {}, body = '') => recordedStep({ method: 'POST', path, headers, body });
test('credentials become an owner marker; nested and URL-encoded dummy values never enter the recording', () => {
  const dummy = 'nsdummy-SAMPLE-0000';
  const step = request(`/api/save?q=${dummy}&keep=1`, { cookie: 'private', authorization: 'private', 'content-type': 'application/json' }, JSON.stringify({ items: [dummy], ordinary: 'ok', password: 'private' }));
  assert.equal(step.auth, 'owner'); assert.deepEqual(step.headers, {});
  assert.deepEqual(step.json, { items: ['[removed]'], ordinary: 'ok', password: '[removed]' });
  assert.equal(new URL(step.path, 'http://localhost').searchParams.get('keep'), '1');
  assert.ok(!JSON.stringify(step).includes(dummy));
  assert.equal(request('/submit', { 'content-type': 'application/x-www-form-urlencoded' }, `field=${dummy}`).form.field, '[removed]');
  assert.equal(request(`/api/${dummy}`), null);
});
test('static assets are omitted and anonymous API requests need no session', () => {
  assert.equal(request('/static/app.js'), null);
  assert.equal(request('/api/status').auth, 'none');
});
test('starter files describe two distinct service requests without stored credentials', () => {
  for (const id of ['confirm-appointment', 'scheduled-notifications']) {
    const flow = JSON.parse(readFileSync(new URL(`../flows/pronto/${id}.json`, import.meta.url)));
    assert.equal(flow.id, id); assert.equal(flow.steps.length, 1);
    assert.deepEqual(flow.steps[0].headers, {});
    assert.match(flow.steps[0].auth, /^service:[A-Z_]+$/);
  }
});
