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
  const protocol={name:' елки ',category:'Двойки мужчины open',number:'1230045',start:'12:30:59',total:500,
    stages:Array.from({length:8},()=>({station:'Лыжник',run:30,stationTime:10})),penalties:[{time:180}]};
  const check=(patch={},teams=[team],saved=[])=>planBatch([{protocol:{...protocol,...patch}}],teams,saved)[0];
  assert.equal(check().candidate,team);
  assert.equal(check().reason,undefined);
  assert.equal(suggestMatches(protocol,[team])[0].rank,0);
  for(const number of ['045','R1213-045'])assert.equal(check({number}).reason,undefined);
  assert.equal(check({name:'Другое название'}).reason,undefined);
  for(const patch of [{start:'12:40:00'},{number:'1240045'},{number:'R1212-045'},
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

test('team timing sheets allow known division labels and truncated splits, without changing the printed time',async()=>{
  const {planBatch,teamMatch}=await import('../public/protocols/match.mjs');
  const team={id:'a',members:['a','b'],size:2,name:'Команда',number:'R1213-085',start:'12:20',
    category:'Силовые ведомства, ветераны боевых действий, участники СВО'};
  const protocol={name:'КОМАНДА',category:'Силовые ведомства',number:'1220085',start:'12:20:58',total:4760,
    stages:[[281,258],[288,225],[316,245],[321,250],[328,284],[317,178],[324,347],[329,462]]
      .map(([run,stationTime])=>({run,station:'Станция',stationTime})),penalties:[],penaltyTotal:0};
  const match=patch=>teamMatch({...protocol,...patch},[team],[]);
  const [ready]=planBatch([{protocol}],[team],[]);
  assert.equal(ready.reason,undefined);
  assert.equal(ready.candidate,team);
  assert.equal(ready.roundingGap,7);
  assert.equal(protocol.total,4760);
  assert.equal(match({total:4753+15}).reason,undefined);
  assert.ok(match({total:4753+16}).reason);
  assert.ok(match({total:4752}).reason);
  assert.ok(match({category:'Силовые ведомства юниоры'}).reason);
  assert.ok(match({penalties:[{time:5}]}).reason);
  assert.equal(match({penalties:[{time:180}],penaltyTotal:180,total:4940}).reason,undefined);
  for(const [category,label] of [['Пары женщины','Двойки девушки open'],['Пары женщины Профессионалы','Женские пары pro'],
    ['Пары смешанные (микст)','Микст'],['Пары мужчины','Мужские двойки open']]){
    assert.equal(teamMatch({...protocol,category:label},[{...team,category}],[]).reason,undefined);
  }
  assert.ok(teamMatch({...protocol,category:'Двойки девушки pro'},[{...team,category:'Пары женщины'}],[]).reason);
});

test('team import uses the leading file number and timing, never a team name or copy index',async()=>{
  const {fileNumber,planBatch,teamMatch,suggestMatches}=await import('../public/protocols/match.mjs');
  const team={id:'a',members:['a','b'],size:2,name:'Первая',number:'R1213-085',start:'12:20',category:'Пары мужчины'};
  const other={...team,id:'c',members:['c','d'],name:'Вторая',number:'R1213-086'};
  const candidates=[team,other];
  const protocol={name:'Вторая',number:'1220085',category:'Двойки мужчины open',start:'12:20:58',total:807,
    stages:Array.from({length:8},()=>({station:'Лыжник',run:60,stationTime:40})),penalties:[]};
  const filename='№1220085 Вторая (34).pdf';
  assert.equal(fileNumber(filename),'1220085');
  assert.equal(fileNumber('Сводный (34).pdf'),'');
  const [match]=planBatch([{protocol,files:[{name:filename}]}],candidates,[]);
  assert.equal(match.candidate,team);
  assert.equal(match.reason,undefined);
  assert.deepEqual(suggestMatches(protocol,candidates,filename).map(m=>m.candidate.id),['a']);
  assert.ok(teamMatch(protocol,candidates,[],'№1220086 Вторая.pdf').reason);
  assert.ok(teamMatch({...protocol,start:'12:30:30'},candidates,[],filename).reason);
  assert.equal(teamMatch({...protocol,name:''},candidates,[],filename).reason,undefined);
  assert.ok(teamMatch({...protocol,category:''},[...candidates,{number:'R1212-085',start:'12:20'}],[],filename).reason);
  assert.equal(teamMatch(protocol,candidates,[],'protocol-page-1.pdf').candidate,team);
});
