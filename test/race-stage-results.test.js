'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { raceStageResults } = require('../lib/race-stage-results');

test('race station places count timed finishers once per result and share ties', () => {
  const entry = (id, ageGroup, publicId = [id], seconds = 3600) =>
    ({ id, ageGroup, publicId, seconds, complete: true });
  const own = entry('own', '25–29', ['own-a', 'own-b']);
  const entries = [
    own, entry('same', '25–29'), entry('older', '40–44'), entry('tie', '25–29'),
    entry('no-finish', '25–29', ['no-finish'], null)
  ];
  const registrations = entries.flatMap(row => row.publicId.map(pub => ({ id: pub, pub })));
  const protocols = Object.entries({ 'own-a': 190, 'own-b': 110, same: 180, older: 170, tie: 190, 'no-finish': 100 })
    .map(([reg_id, stationTime]) => ({ reg_id, stages: [{ station: 'Гребля', stationTime, run: 239 }] }));
  const stages = raceStageResults(own, entries, registrations, protocols);
  assert.deepEqual(stages[0], { station: 'Гребля', stationTime: 190, run: 239, categoryPlace: 3, agePlace: 2 });
  assert.equal(stages.length, 8);
  assert.equal(stages[1].categoryPlace, null);
  assert.deepEqual(raceStageResults(own, entries, registrations, protocols.slice(2)), []);
});
