'use strict';

const hasTime = value => Number.isFinite(value) && value > 0;

function raceStageResults(row, entries, registrations, protocols) {
  const pubsByReg = new Map(registrations.map(reg => [reg.id, reg.pub]));
  const stagesByPub = new Map(protocols.map(protocol => [pubsByReg.get(protocol.reg_id), protocol.stages]));
  // A pair or relay occupies one place. Use its first saved protocol with timed stages.
  const protocolEntries = new Map();
  const entryByPub = new Map();
  for (const entry of entries) {
    if (!entry.complete || entry.seconds === null) continue;
    for (const pub of entry.publicId) entryByPub.set(pub, entry);
  }
  for (const [pub, stages] of stagesByPub) {
    const entry = entryByPub.get(pub);
    if (!entry || protocolEntries.has(entry.id) || !Array.isArray(stages)) continue;
    if (stages.some(stage => hasTime(stage?.run) || hasTime(stage?.stationTime))) {
      protocolEntries.set(entry.id, { entry, stages });
    }
  }

  const ownStages = protocolEntries.get(row.id)?.stages;
  if (!ownStages) return [];
  return Array.from({ length: 8 }, (_, index) => {
    const stage = ownStages[index];
    const stationTime = hasTime(stage?.stationTime) ? stage.stationTime : null;
    let categoryPlace = stationTime === null ? null : 1;
    let agePlace = stationTime === null || !row.ageGroup ? null : 1;
    if (stationTime !== null) {
      for (const { entry, stages } of protocolEntries.values()) {
        const competitorTime = stages[index]?.stationTime;
        if (!hasTime(competitorTime) || competitorTime >= stationTime) continue;
        categoryPlace++;
        if (agePlace !== null && entry.ageGroup === row.ageGroup) agePlace++;
      }
    }
    return {
      run: hasTime(stage?.run) ? stage.run : null,
      station: stage?.station || '',
      stationTime, categoryPlace, agePlace
    };
  });
}
module.exports = { raceStageResults };
