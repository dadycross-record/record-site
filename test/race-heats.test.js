'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const H=require('../lib/race-heats');
const event={id:H.EVENT_ID,date:'2026-12-12',dateEnd:'2026-12-13',divisions:[
 {id:'race26-k8-f',name:'Дети 8–9',type:'ind'},
 {id:'race26-ind-f',name:'Женщины OPEN',type:'ind'},
 {id:'race26-pair-f',name:'Пары женщины OPEN',type:'team',size:2}]};
const r=(id,div,team,status='new')=>({id,event_id:event.id,div_id:div,team,status,created_at:'2026-11-17T10:'+String(id).padStart(2,'0')+':00',person:{last:'Тест',first:id}});
const rows=[...Array.from({length:7},(_,i)=>r(''+(i+1),'race26-ind-f')),r('8','race26-k8-f'),r('9','race26-pair-f','A'),r('10','race26-pair-f','A')];
test('race heat draft packs at most six athlete places, every ten minutes and by category',()=>{
 const b=H.build(event,rows,{});
 assert.equal(b.days[event.date].length,8);
 assert.equal(b.days[event.dateEnd].length,1);
 assert.equal(b.days[event.dateEnd][0].size,2);
 for(const day of Object.values(b.days))for(const e of day)assert.ok(e.lane+e.size<=7);
 const first=b.days[event.date].filter(x=>x.wave===1);
 assert.equal(new Set(first.map(x=>x.divId)).size,1);
 assert.equal(b.days[event.date].find(x=>x.wave===2).start,'09:10');
});
test('publication locks existing start time and number when late athletes arrive',()=>{
 const saved=H.publish(event,rows,{},event.date);
 const first=H.build(event,rows,saved).days[event.date].find(x=>x.key==='reg:2');
 const changed=H.build(event,[...rows,r('11','race26-ind-f')],saved).days[event.date].find(x=>x.key==='reg:2');
 assert.deepEqual([first.wave,first.lane,first.number],[changed.wave,changed.lane,changed.number]);
});
test('the publication button can publish one day, then a different day and staged moves together',()=>{
 const first=H.publishReady(event,rows,{},[event.date]);
 assert.deepEqual(first.published,{[event.date]:true});
 assert.throws(()=>H.publishReady(event,rows,first,[event.date]),/нет подготовленных/);
 assert.throws(()=>H.publishReady(event,rows,first,[event.dateEnd,event.dateEnd]),/Выберите дни/);
 const staged=H.move(event,rows,first,'reg:1',event.date,10,1);
 const both=H.publishReady(event,rows,staged,[event.date,event.dateEnd]);
 assert.deepEqual(both.published,{[event.date]:true,[event.dateEnd]:true});
 assert.equal(H.build(event,rows,both).days[event.date].find(row=>row.key==='reg:1').wave,10);
 assert.equal(H.build(event,rows,both).days[event.dateEnd].length,1);
});
test('a published legacy plan supports a new start time in a separate draft',()=>{
 const day=event.date,other=event.dateEnd;
 const published=H.publishReady(event,rows,{},[day,other]);
 delete published.publishedStart;
 const original=H.build(event,rows,published);
 const staged=H.recalculate(event,rows,published,day,'11:15');
 const restored=JSON.parse(JSON.stringify(staged));
 const preview=H.build(event,rows,restored,true);
 assert.deepEqual(preview.recalculatedDays,[day]);
 assert.equal(preview.start[day],'11:15');
 assert.equal(preview.publishedStart[day],'09:00');
 assert.equal(preview.days[day][0].start,'11:15');
 assert.deepEqual(H.build(event,rows,restored).days,original.days);
 assert.deepEqual(preview.days[other],original.days[other]);
 const official=H.publishReady(event,rows,restored,[day]);
 assert.equal(official.publishedStart[day],'11:15');
 assert.equal(H.build(event,rows,official).days[day][0].start,'11:15');
 assert.deepEqual(H.build(event,rows,official,true).recalculatedDays,[]);
 assert.throws(()=>H.recalculate(event,rows,official,day,'23:59'),/не помещаются/);
});

test('a full recalculation applies draft rules and keeps the numbers already assigned',()=>{
 const day=event.date;
 const official=H.publishReady(event,rows,{},[day]);
 const bibs=new Map(H.build(event,rows,official).days[day].map(row=>[row.key,row.number]));
 H.configureRules(event,official,day,{individual:2,team:3,interval:7,rests:{'race26-k8-f':15}});
 const draft=H.recalculate(event,rows,official,day,'10:00');
 const preview=H.build(event,rows,draft,true);
 const republished=H.build(event,rows,H.publishChanges(event,rows,draft,day));
 const schedule=board=>board.days[day].map(({key,wave,lane,start,number})=>({key,wave,lane,start,number}));
 assert.deepEqual(schedule(republished),schedule(preview));
 assert.equal(republished.days[day].find(row=>row.key==='reg:1').start,'10:22');
 assert.ok(republished.days[day].every(row=>row.number===bibs.get(row.key)));
 assert.ok(republished.days[day].every(row=>row.lane<=2));
});
test('changing only the first start keeps the prior manual allocations',()=>{
 const day=event.date;
 const original=H.publishReady(event,rows,{},[day]);
 const manual=H.move(event,rows,original,'reg:2',day,8,2);
 const published=H.publishChanges(event,rows,manual,day);
 const shifted=H.recalculate(event,rows,published,day,'10:00');
 const before=H.build(event,rows,published).days[day].find(row=>row.key==='reg:2');
 const after=H.build(event,rows,shifted,true).days[day].find(row=>row.key==='reg:2');
 assert.deepEqual([after.wave,after.lane,after.number,after.start],[before.wave,before.lane,before.number,'11:10']);
 const committed=H.publishChanges(event,rows,shifted,day);
 assert.deepEqual(H.build(event,rows,committed).days[day].find(row=>row.key==='reg:2'),after);
});
test('manual moves are staged, not visible publicly, then applied on full republish',()=>{
 const initial=H.publish(event,rows,{},event.date);
 const stable=H.build(event,rows,initial).days[event.date].find(x=>x.key==='reg:2');
 const draft=H.move(event,rows,initial,'reg:2',event.date,9,1);
 assert.equal(H.build(event,rows,draft).days[event.date].find(x=>x.key==='reg:2').wave,stable.wave);
 assert.equal(H.build(event,rows,draft,true).days[event.date].find(x=>x.key==='reg:2').wave,9);
 const published=H.publish(event,rows,draft,event.date,true);
 assert.equal(H.build(event,rows,published).days[event.date].find(x=>x.key==='reg:2').wave,9);
});
test('late team joins only once roster is complete and occupies two lanes',()=>{
 const partial=H.build(event,rows.filter(x=>x.id!=='10'),{});
 assert.equal(partial.days[event.dateEnd].length,0);
 assert.equal(H.build(event,rows,{}).days[event.dateEnd][0].size,2);
});
test('moving into an occupied spot raises a conflict',()=>{
 const saved=H.publish(event,rows,{},event.date);
 const original=H.build(event,rows,saved).days[event.date];
 const one=original.find(x=>x.key==='reg:1'),two=original.find(x=>x.key==='reg:2');
 assert.throws(()=>H.move(event,rows,saved,two.key,event.date,one.wave,one.lane),/Конфликт/);
});

test('draft moves and swaps keep the rest of the schedule and starting numbers',()=>{
 const day=event.date,original=H.build(event,rows,{}).days[day];
 const first=original.find(x=>x.key==='reg:1'),last=original.find(x=>x.key==='reg:7');
 const moved=H.move(event,rows,{},first.key,day,8,2);
 const byKey=(cfg,key)=>H.build(event,rows,cfg).days[day].find(x=>x.key===key);
 assert.deepEqual(byKey(moved,last.key),{...last,locked:true});
 assert.equal(byKey(moved,first.key).number,first.number);
 const swapped=H.move(event,rows,moved,first.key,day,last.wave,last.lane,last.key);
 assert.equal(byKey(swapped,last.key).wave,8);
 assert.equal(byKey(swapped,first.key).divId,first.divId);
 assert.throws(()=>H.move(event,rows,swapped,last.key,day,first.wave,first.lane,'reg:3'),/изменился/);
 const extra=r('20',first.divId);
 const numbers=H.build(event,[...rows,extra],moved).days[day].map(x=>x.number);
 assert.equal(new Set(numbers).size,numbers.length);
});

test('a category moves as a block, shifting occupied waves only where needed',()=>{
 const day=event.date,d=event.divisions[1].id;
 const published=H.publish(event,rows,H.publish(event,rows,{},event.dateEnd),day);
 const original=H.build(event,rows,published);
 const draft=H.moveDivision(event,rows,published,day,d,1);
 const preview=H.build(event,rows,draft,true);
 assert.deepEqual(H.build(event,rows,draft).days,original.days);
 assert.deepEqual([...new Set(preview.days[day].filter(x=>x.divId===d).map(x=>x.wave))],[1,2]);
 assert.equal(preview.days[day].find(x=>x.key==='reg:8').wave,3);
 for(const row of preview.days[day]){
  const prev=original.days[day].find(x=>x.key===row.key);
  assert.deepEqual([row.lane,row.number,row.divId],[prev.lane,prev.number,prev.divId]);
 }
 const applied=H.publishChanges(event,rows,draft,day);
 assert.deepEqual(H.build(event,rows,applied).days,preview.days);
 assert.deepEqual(applied.publishedPayment,published.publishedPayment);
 assert.throws(()=>H.moveDivision(event,rows,draft,day,d,90),/не хватит времени/);
});

test('day settings control capacity and interval, and add rest only at the selected boundary',()=>{
 const day=event.date,child=event.divisions[0].id;
 const cfg=H.settingsFor(event,{});
 H.configureRules(event,cfg,day,{individual:2,team:3,interval:7,rests:{[child]:15}});
 const plan=H.build(event,rows,cfg);
 const starts=[...new Set(plan.days[day].map(x=>x.start))];
 assert.deepEqual(starts,['09:00','09:22','09:29','09:36','09:43']);
 assert.deepEqual(plan.breaks[day],[{afterDiv:child,beforeWave:2,minutes:15,start:'09:07',end:'09:22'}]);
 assert.equal(plan.days[event.dateEnd][0].start,'09:00');
 assert.equal(plan.days[day][1].laneCapacity,2);
 assert.throws(()=>H.configureRules(event,cfg,day,{individual:2,team:3,interval:7,rests:{'race26-pair-f':10}}),/Проверьте/);
});

test('published breaks and times survive cancellations, late applications and edits to draft settings',()=>{
 const day=event.date,child=event.divisions[0].id;
 const cfg=H.settingsFor(event,{});
 H.configureRules(event,cfg,day,{individual:1,team:2,interval:7,rests:{[child]:15}});
 const published=H.publish(event,rows,cfg,day);
 const initial=H.build(event,rows,published);
 H.configureRules(event,published,day,{individual:3,team:2,interval:12,rests:{[child]:0}});
 const changed=rows.map(reg=>reg.id==='8'?{...reg,status:'cancelled'}:reg);
 changed.push(r('11',child));
 const next=H.build(event,changed,published);
 assert.deepEqual(next.days[day].filter(x=>x.divId!==child),initial.days[day].filter(x=>x.divId!==child));
 assert.equal(next.days[day].find(x=>x.key==='reg:11').start,'09:00');
 assert.deepEqual(next.breaks[day],initial.breaks[day]);
 const late=H.build(event,[...rows,r('11',child)],published);
 assert.equal(late.days[day].find(x=>x.key==='reg:11').start,'10:11');
 assert.equal(late.days[day].find(x=>x.key==='reg:1').start,'09:22');
 const updated=H.publish(event,rows,published,day,true);
 assert.deepEqual(H.build(event,rows,updated).breaks[day],[]);
 assert.equal(H.build(event,rows,updated).days[day].find(x=>x.key==='reg:1').start,'09:12');
});

test('a rest that pushes a category past midnight prevents publication',()=>{
 const day=event.date;
 const cfg=H.settingsFor(event,{start:{[day]:'23:35'}});
 H.configureRules(event,cfg,day,{individual:6,team:3,interval:10,rests:{'race26-k8-f':20}});
 const plan=H.build(event,rows,cfg);
 assert.equal(plan.days[day].length,1);
 assert.equal(plan.unplacedByDay[day],7);
 assert.throws(()=>H.publish(event,rows,cfg,day),/не хватило времени/);
});

test('payment selection rebuilds heats and classifies a mixed team as unpaid',()=>{
 const [paid,unpaid,both]=[{paid:true,unpaid:false},{paid:false,unpaid:true},{paid:true,unpaid:true}];
 const regs=[
  r('1','race26-ind-f',null,'paid'),r('2','race26-ind-f'),r('3','race26-ind-f',null,'cancelled'),
  r('4','race26-pair-f','A','paid'),r('5','race26-pair-f','A'),
  r('6','race26-pair-f','B','paid'),r('7','race26-pair-f','B','paid'),
  r('8','race26-pair-f','C','paid')
 ];
 const ids=payment=>Object.values(H.build(event,regs,{payment}).days).flat().map(x=>x.ids);
 assert.deepEqual(ids(paid),[['1'],['6','7']]);
 assert.deepEqual(ids(unpaid),[['2'],['4','5']]);
 assert.deepEqual(ids(both),[['1'],['2'],['4','5'],['6','7']]);
 assert.equal(H.validPayment({paid:false,unpaid:false}),false);
});

test('a published day keeps its payment selection until a full republication',()=>{
 const paid={paid:true,unpaid:false},unpaid={paid:false,unpaid:true};
 const regs=[r('1','race26-ind-f',null,'paid'),r('2','race26-ind-f'),r('3','race26-pair-f','A'),r('4','race26-pair-f','A')];
 const day=event.date;
 const saved=H.publish(event,regs,{payment:paid},day);
 const draft=H.move(event,regs,{...saved,payment:unpaid},'reg:1',day,9,1);
 const late=[...regs,r('5','race26-ind-f')];
 const existing=H.build(event,late,draft);
 assert.deepEqual(existing.days[day].map(x=>x.ids),[['1']]);
 assert.deepEqual(existing.days[event.dateEnd].map(x=>x.ids),[['3','4']]);
 const revised=H.publish(event,late,draft,day,true);
 assert.deepEqual(H.build(event,late,revised).days[day].map(x=>x.ids),[['2'],['5']]);
 assert.equal(revised.assignments['reg:1'],undefined);
 const afterPayment=late.map(reg=>reg.id==='2'?{...reg,status:'paid'}:reg);
 assert.deepEqual(H.build(event,afterPayment,revised).days[day].map(x=>x.ids),[['2'],['5']]);
});

test('a trailing singleton is balanced across automatic heats of its category',()=>{
 const ev={id:H.EVENT_ID,date:'2026-12-12',dateEnd:'2026-12-13',divisions:[
  {id:'race26-ind-f',name:'Женщины OPEN',type:'ind'},
  {id:'race26-pair-f',name:'Двойки OPEN',type:'team',size:2},
  {id:'race26-relay-f',name:'Эстафеты',type:'team',size:4}
 ]};
 const regs=[];
 for(let i=1;i<=13;i++)regs.push(r(String(i),'race26-ind-f'));
 for(let i=1;i<=4;i++)for(let j=1;j<=2;j++)regs.push(r('p'+i+j,'race26-pair-f','Двойка-'+i));
 for(let i=1;i<=4;i++)for(let j=1;j<=4;j++)regs.push(r('e'+i+j,'race26-relay-f','Четвёрка-'+i));
 const b=H.build(ev,regs,{});
 const firstDay=b.days[ev.date],secondDay=b.days[ev.dateEnd];
 assert.deepEqual([1,2,3].map(wave=>firstDay.filter(x=>x.wave===wave).length),[5,4,4]);
 const doubles=secondDay.filter(x=>x.divId==='race26-pair-f');
 const relays=secondDay.filter(x=>x.divId==='race26-relay-f');
 assert.deepEqual([1,2].map(wave=>doubles.filter(x=>x.wave===wave).length),[2,2]);
 assert.deepEqual([3,4].map(wave=>relays.filter(x=>x.wave===wave).length),[2,2]);
 assert.ok(relays.every(x=>x.ids.length===4));
 assert.ok(secondDay.every(x=>x.lane<=3));
 assert.ok(secondDay.every(x=>!secondDay.some(y=>y.wave===x.wave&&y.divId!==x.divId)));
 assert.throws(()=>H.move(ev,regs,{},relays[0].key,ev.dateEnd,3,4),/Неверный заход/);
 const mixed=H.move(ev,regs,{},relays[0].key,ev.dateEnd,1,3);
 const mixedWave=H.build(ev,regs,mixed,true).days[ev.dateEnd].filter(row=>row.wave===1);
 assert.deepEqual(mixedWave.map(row=>row.divId),[doubles[0].divId,doubles[0].divId,relays[0].divId]);
 assert.deepEqual(mixedWave[2].ids,relays[0].ids);
});

test('mixed heats are editable in a draft and keep categories, bibs and rest after publication',()=>{
 const day=event.date,child=event.divisions[0].id,adult=event.divisions[1].id;
 const cfg=H.settingsFor(event,{});
 H.configureRules(event,cfg,day,{individual:6,team:3,interval:10,rests:{[child]:15}});
 const published=H.publishReady(event,rows,cfg,[day]);
 const official=H.build(event,rows,published);
 const draft=H.move(event,rows,published,'reg:1',day,1,2);
 const preview=H.build(event,rows,draft,true);
 const publicBoard=H.build(event,rows,draft);
 assert.deepEqual(publicBoard.days,official.days);
 assert.deepEqual(publicBoard.breaks,official.breaks);
 assert.deepEqual(preview.days[day].filter(row=>row.wave===1).map(row=>row.divId),[child,adult]);
 assert.equal(preview.days[day].find(row=>row.key==='reg:1').number,official.days[day].find(row=>row.key==='reg:1').number);
 assert.deepEqual(preview.breaks[day],[{afterDiv:child,beforeWave:2,minutes:15,start:'09:10',end:'09:25'}]);
 const saved=JSON.parse(JSON.stringify(H.publishChanges(event,rows,draft,day)));
 assert.deepEqual(H.build(event,rows,saved).days,preview.days);
 const swapped=H.move(event,rows,saved,'reg:5',day,1,1,'reg:8');
 assert.equal(H.build(event,rows,swapped,true).days[day].find(row=>row.key==='reg:8').divId,child);
});

test('a late entry leaves published lanes in place until an explicit recalculation',()=>{
 const day=event.date,adult=event.divisions[1].id;
 const initial=rows.filter(row=>row.id!=='7');
 const saved=H.publishReady(event,initial,{},[day]);
 const official=H.build(event,rows,saved);
 assert.equal(official.days[day].filter(row=>row.divId===adult&&row.wave===3).length,1);
 const draft=H.recalculate(event,rows,saved,day,saved.start[day]);
 assert.deepEqual(H.build(event,rows,draft).days,official.days);
 const preview=H.build(event,rows,draft,true).days[day];
 assert.deepEqual([2,3].map(wave=>preview.filter(row=>row.divId===adult&&row.wave===wave).length),[4,3]);
});
