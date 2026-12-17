'use strict';

const hasTime = value => Number.isFinite(value) && value > 0;

function racePenalties(protocol) {
  const penalties = [];
  let runPenalty = 0;
  for (const item of protocol?.penalties || []) {
    const label = String(item?.label || '').trim();
    // Some PDF text layers split words with spaces.
    const missed = label.toLowerCase().replace(/\s/g, '') === 'пропускбеговогокруга';
    if (missed) {
      const runIndex=protocol.missedRuns?.[runPenalty/180];
      runPenalty += 180;
      penalties.push({label:'Пропуск бегового круга', time:180,...(runIndex?{runIndex}:{})});
    } else if (hasTime(item?.time)) {
      penalties.push({label:label || 'Штраф', time:item.time});
    }
  }
  const remainder = protocol?.penaltyTotal - penalties.reduce((sum,p) => sum + p.time, 0);
  if (remainder > 0) penalties.push({label:'Штраф без описания', time:remainder});
  return { penalties, runPenalty };
}

function raceStageResults(row, entries, registrations, protocols) {
  const pubsByReg = new Map(registrations.map(reg => [reg.id, reg.pub]));
  const byPub = new Map(protocols.map(protocol => [pubsByReg.get(protocol.reg_id), protocol]));
  // A pair or relay occupies one place. Use its first saved protocol with timed stages.
  const protocolEntries = new Map();
  const entryByPub = new Map();
  for (const entry of entries) {
    if (!entry.complete || entry.seconds === null) continue;
    for (const pub of entry.publicId) entryByPub.set(pub, entry);
  }
  for (const [pub, protocol] of byPub) {
    const { stages } = protocol;
    const entry = entryByPub.get(pub);
    if (!entry || protocolEntries.has(entry.id) || !Array.isArray(stages)) continue;
    if (stages.some(stage => hasTime(stage?.run) || hasTime(stage?.stationTime))) {
      protocolEntries.set(entry.id, { entry, stages, protocol });
    }
  }

  const own = protocolEntries.get(row.id);
  const ownStages = own?.stages;
  const details = racePenalties(own?.protocol || protocols.find(p => row.publicId.includes(pubsByReg.get(p.reg_id))));
  if (!ownStages) return { stages: [], running: null, ...details };

  function compare(timeOf) {
    const time = timeOf(ownStages);
    if (!hasTime(time)) return null;
    let categoryPlace = 1, agePlace = row.ageGroup ? 1 : null;
    let best = time, count = 0;
    for (const { entry, stages } of protocolEntries.values()) {
      const other = timeOf(stages);
      if (!hasTime(other)) continue;
      count++;
      if (other >= time) continue;
      best = Math.min(best, other);
      categoryPlace++;
      if (agePlace !== null && entry.ageGroup === row.ageGroup) agePlace++;
    }
    return { time, categoryPlace, agePlace, best, count };
  }

  const stages = Array.from({ length: 8 }, (_, index) => {
    const station = compare(parts => parts[index]?.stationTime);
    const run = compare(parts => parts[index]?.run);
    return {
      run: run?.time ?? null,
      runCategoryPlace: run?.categoryPlace ?? null,
      runAgePlace: run?.agePlace ?? null,
      runBest: run?.best ?? null,
      station: ownStages[index]?.station || '',
      stationTime: station?.time ?? null,
      categoryPlace: station?.categoryPlace ?? null,
      agePlace: station?.agePlace ?? null
    };
  });
  const running = compare(parts => {
    let total = 0;
    for (let i = 0; i < 8; i++) {
      if (!hasTime(parts[i]?.run)) return null;
      total += parts[i].run;
    }
    return total;
  });
  return { stages, running, ...details };
}
module.exports = { raceStageResults, racePenalties };
