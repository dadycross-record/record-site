'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {cleanProtocol,cleanPdf}=require('../lib/race-protocol');

test('race protocol accepts a partial sheet and keeps the printed total distinct from penalties',()=>{
  const protocol=cleanProtocol({number:'R1212-001',name:'Иван Петров',category:'OPEN',journal:'№43',start:'11:07:54',
    stages:[{run:140,station:'Лыжник',stationTime:14}],penalties:[{label:'сломал сани',time:30}],total:480,penaltyTotal:30});
  assert.equal(protocol.total,480);
  assert.equal(protocol.stages.length,1);
  assert.equal(protocol.penalties[0].time,30);
  assert.throws(()=>cleanProtocol({...protocol,total:-1}),/Неверное время/);
  assert.throws(()=>cleanPdf(Buffer.from('not a PDF').toString('base64')),/Нужен PDF/);
});

test('protocol matching distinguishes exact, number conflicts, surname typos and no match',async()=>{
  const {suggestMatches}=await import('../public/protocols/match.mjs');
  const candidates=[
    {id:'exact',number:'100',name:'Пётр Иванов'},
    {id:'number',number:'100',name:'Александр Другов'},
    {id:'typo',number:'200',name:'Пётр Иванво'},
    {id:'unrelated',number:'300',name:'Андрей Сидоров'}
  ];
  const matches=suggestMatches({number:'100',name:'Иванов Петр'},candidates);
  assert.deepEqual(matches.map(m=>m.candidate.id),['exact','number','typo']);
  assert.equal(matches[2].possibleTypo,true);
  assert.deepEqual(suggestMatches({number:'999',name:'Светлана Смирнова'},candidates),[]);
});

test('team batch requires one complete team, matching heat bib, category and reconciled times',async()=>{
  const {planBatch,suggestMatches}=await import('../public/protocols/match.mjs');
  const team={id:'a',members:['a','b'],size:2,name:'Ёлки',category:'Пары мужчины',number:'R1213-045',start:'12:30'};
  const protocol={name:' елки ',category:'Двойки мужчины open',number:'1230045',total:500,
    stages:Array.from({length:8},()=>({station:'Лыжник',run:30,stationTime:10})),penalties:[{time:180}]};
  const check=(patch={},teams=[team],saved=[])=>planBatch([{protocol:{...protocol,...patch}}],teams,saved)[0];
  assert.equal(check().candidate,team);
  assert.equal(check().reason,undefined);
  assert.equal(suggestMatches(protocol,[team])[0].rank,0);
  for(const number of ['045','R1213-045'])assert.equal(check({number}).reason,undefined);
  for(const patch of [{name:'Елка'},{number:'1240045'},{number:'R1212-045'},{category:''},
    {category:'Пары мужчины pro'},{total:320},{stages:protocol.stages.slice(1)}])assert.ok(check(patch).reason);
  assert.ok(check({},[team,team]).reason);
  assert.ok(check({},[{...team,members:['a']}]).reason);
  assert.ok(check({},[team],[{reg_id:'b',protocol}]).reason);
  assert.ok(check({},[{...team,members:undefined}]).reason);
  for(const flags of [{manual:true},{edits:{}},{confirmed:true},{error:'Ошибка'}])
    assert.ok(planBatch([{protocol,...flags}],[team],[])[0].reason);
  const conflict=planBatch([{protocol},{protocol:{...protocol,number:'045'}}],[team],[]);
  assert.ok(conflict.every(m=>m.reason));
});
