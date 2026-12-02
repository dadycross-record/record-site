'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { refreshSafe } = require('../public/js/live-refresh');

test('auto refresh waits for navigation, pending writes and open edits', () => {
  const view = { route: 'orders', visible: true };
  assert.equal(refreshSafe(view), true);
  assert.equal(refreshSafe({ ...view, visible: false }), false);
  assert.equal(refreshSafe({ ...view, writing: true }), false);
  assert.equal(refreshSafe({ ...view, editing: true }), false);
  assert.equal(refreshSafe({ ...view, route: 'form' }), false);
  assert.equal(refreshSafe({ ...view, route: 'adminPeople' }), false);
});
