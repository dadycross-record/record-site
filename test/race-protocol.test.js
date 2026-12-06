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
