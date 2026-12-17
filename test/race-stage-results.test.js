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
  const { stages } = raceStageResults(own, entries, registrations, protocols);
  assert.deepEqual(stages[0], { station: 'Гребля', stationTime: 190, run: 239, runCategoryPlace: 1, runAgePlace: 1, runBest: 239, categoryPlace: 3, agePlace: 2 });
  assert.equal(stages.length, 8);
  assert.equal(stages[1].categoryPlace, null);
  assert.deepEqual(raceStageResults(own, entries, registrations, protocols.slice(2)), { stages: [], running: null, penalties: [], runPenalty: 0 });
});

test('running ranks include ties and partial splits but require eight runs for a total', () => {
  const entries = [100, 90, 80, 100, 70, 50].map((time, id) => ({
    id, publicId: [id], complete: id !== 5, seconds: 2000, ageGroup: id === 2 ? null : '25–29'
  }));
  const regs = entries.map(({id}) => ({id, pub:id}));
  const protocols = [100, 90, 80, 100, 70, 50].map((run, reg_id) => ({
    reg_id, stages: Array.from({length:8}, (_, i) => ({run: reg_id === 4 && i === 7 ? null : run}))
  }));
  const result = i => raceStageResults(entries[i], entries, regs, protocols);
  const {stages, running} = result(0);
  assert.deepEqual(running, {time:800, best:640, categoryPlace:3, agePlace:2, count:4});
  assert.equal(stages[0].runCategoryPlace, 4);
  assert.equal(stages[0].runAgePlace, 3);
  assert.equal(stages[0].runBest, 70);
  assert.equal(stages[7].runCategoryPlace, 3);
  assert.equal(result(4).running, null);
  assert.equal(result(4).stages[7].runCategoryPlace, null);
  assert.equal(result(2).running.agePlace, null);
});

test('PDF penalties stay separate and only missed laps affect pace', () => {
  const { racePenalties } = require('../lib/race-stage-results');
  assert.deepEqual(racePenalties({penalties:[], penaltyTotal:0}), {penalties:[], runPenalty:0});
  const missed = {label:'Пропуск бегового круга', time:180};
  const other = {label:'Нарушение на станции', time:60};
  const result = racePenalties({penalties:[missed, {label:'Пропус к бегового круга',time:180}, other], penaltyTotal:420});
  assert.deepEqual(result, {penalties:[missed,missed,other], runPenalty:360});
  assert.deepEqual(racePenalties({penaltyTotal:90}), {
    penalties:[{label:'Штраф без описания',time:90}], runPenalty:0
  });
});

test('both teammates see their one shared penalty without changing raw running rank', () => {
  const row = {id:'team',complete:true,seconds:4200,publicId:['a','b']};
  const regs = ['a','b'].map(pub=>({id:pub,pub}));
  const protocol = {stages:Array.from({length:8},()=>({run:240})),
    penalties:[{label:'Пропуск бегового круга',time:180}],penaltyTotal:180};
  const result = raceStageResults(row,[row],regs,regs.map(r=>({...protocol,reg_id:r.id})));
  assert.equal(result.penalties.length,1);
  assert.equal(result.runPenalty,180);
  assert.equal(result.running.time,1920);
  assert.equal(result.running.categoryPlace,1);
});

test('missed laps on the same or different runs retain their own location without adding time twice',()=>{
  const { racePenalties }=require('../lib/race-stage-results');
  const missed={label:'Пропуск бегового круга',time:180};
  const source={penalties:[missed,{label:'Другое',time:30},missed,missed],penaltyTotal:570};
  for(const missedRuns of [[3,5,8],[3,3,null]]){
    const result=racePenalties({...source,missedRuns});
    assert.equal(result.runPenalty,540);
    assert.deepEqual(result.penalties.map(p=>p.runIndex||null),[3,null,missedRuns[1],missedRuns[2]]);
    assert.equal(result.penalties.reduce((sum,p)=>sum+p.time,0),570);
  }
});
