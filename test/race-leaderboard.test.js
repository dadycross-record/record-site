'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {raceBoard,raceAgeGroup,ageOn,ageBand}=require('../lib/race-leaderboard');
const event={
 id:'evmvwkp907',name:'RECORD RACE',date:'2026-12-12',dateEnd:'2026-12-13',
 divisions:[
 {id:'race26-ind-f',name:'Женщины',type:'ind'},
 {id:'race26-ind-fpro',name:'Женщины Профессионалы',type:'ind'},
 {id:'race26-pair-m',name:'Пары мужчины',type:'team'},
 {id:'race26-relay-m',name:'Эстафета мужчины',type:'team'},
 {id:'race26-first-f',name:'Первый старт женщины',type:'ind'}
 ],
 workouts:['race26-ind-f','race26-ind-fpro','race26-pair-m','race26-relay-m','race26-first-f'].map(id=>({id:'w-'+id,day:id.includes('pair')||id.includes('relay')?'2026-12-13':'2026-12-12',type:'time',divs:[id]}))
};
function reg(id,div,dob,extra={}){
 return {id,pub:'P'+id,event_id:event.id,div_id:div,status:'paid',
 person:{first:id,last:'Тест',dob,gender:'F'},...extra};
}
function sc(rid,div,seconds){return {reg_id:rid,workout_id:'w-'+div,value:seconds,state:'accepted'};}
test('ages use competition day, and fractional average stays in correct five-year band',()=>{
 assert.equal(ageOn('1986-12-13','2026-12-12'),39);
 assert.equal(ageOn('1986-12-13','2026-12-13'),40);
 assert.equal(ageBand(39.5),3);
 assert.equal(ageBand(49.5),5);
 assert.equal(ageBand(24.5),0);
});
test('single-entry age groups keep their own standings',()=>{
 const d='race26-ind-f';
 const rr=[reg('a',d,'1980-01-01'),reg('b',d,'1987-01-01'),reg('c',d,'1988-01-01'),reg('d',d,'1995-01-01')];
 const s=[sc('a',d,300),sc('b',d,400),sc('c',d,500),sc('d',d,350)];
 const board=raceBoard(event,rr,s).divisions.find(x=>x.id===d);
 assert.equal(board.entries.find(r=>r.name.endsWith(' a')).absolutePlace,1);
 assert.equal(board.entries.find(r=>r.name.endsWith(' d')).absolutePlace,2);
 assert.equal(board.entries.find(r=>r.name.endsWith(' a')).ageGroup,'45–49');
 assert.equal(board.entries.find(r=>r.name.endsWith(' b')).ageGroup,'35–39');
 assert.equal(board.entries.find(r=>r.name.endsWith(' c')).ageGroup,'35–39');
 assert.equal(board.entries.find(r=>r.name.endsWith(' a')).agePlace,1);
 assert.equal(board.entries.find(r=>r.name.endsWith(' d')).ageEstablished,true);
 assert.equal(board.entries.find(r=>r.name.endsWith(' d')).agePlace,1);
 assert.deepEqual(board.merges,[]);
 const single=raceBoard(event,[rr[0]],[s[0]]);
 const singleDivision=single.divisions.find(x=>x.id===d);
 assert.equal(single.minimumAgeGroupSize,1);
 assert.equal(singleDivision.categoryEstablished,true);
 assert.equal(singleDivision.entries[0].absolutePlace,1);
 assert.equal(singleDivision.entries[0].agePlace,1);
 assert.deepEqual(singleDivision.ageGroups,[{key:'5',label:'45–49',established:true,count:1}]);
 assert.equal(single.divisions.find(x=>x.id==='race26-ind-fpro').categoryEstablished,false);
});
test('PRO and standard divisions cannot mix; result requires accepted state',()=>{
 const rr=[reg('a','race26-ind-f','1980-01-01'),reg('b','race26-ind-fpro','1980-01-01')];
 const s=[sc('a','race26-ind-f',300),{...sc('b','race26-ind-fpro',200),state:'pending'}];
 const r=raceBoard(event,rr,s);
 assert.equal(r.divisions.find(x=>x.id==='race26-ind-f').entries[0].seconds,300);
 assert.equal(r.divisions.find(x=>x.id==='race26-ind-fpro').entries[0].seconds,null);
});
test('cancellation removes an unstarted athlete and preserves an accepted finish',()=>{
 const d='race26-ind-f';
 const regs=[reg('finish',d,'1980-01-01',{status:'cancelled'}),reg('withdraw',d,'1986-01-01',{status:'cancelled'})];
 const board=raceBoard(event,regs,[sc('finish',d,420)]).divisions.find(x=>x.id===d);
 assert.deepEqual(board.entries.map(e=>[e.publicId[0],e.seconds]),[['Pfinish',420]]);
});
test('pair age is average; incomplete pair is not ranked or counted in quorum',()=>{
 const d='race26-pair-m';
 const rr=[reg('a',d,'1986-01-01',{team:'A'}),reg('b',d,'1996-01-01',{team:'A'}),reg('c',d,'1980-01-01',{team:'B'})];
 const board=raceBoard(event,rr,[sc('a',d,1000)]).divisions.find(x=>x.id===d);
 const a=board.entries.find(x=>x.name==='A'),b=board.entries.find(x=>x.name==='B');
 assert.equal(a.age,35);
 assert.equal(a.complete,true);
 assert.equal(a.seconds,1000);
 assert.equal(b.complete,false);
 assert.equal(b.absolutePlace,null);
 assert.equal(board.categoryEstablished,true);
 assert.equal(a.agePlace,1);
 assert.equal(raceBoard(event,[rr[2]],[]).divisions.find(x=>x.id===d).categoryEstablished,false);
});
test('relay has only under 40 and 40+ categories',()=>{
 const d='race26-relay-m';
 const rr=[21,40,38,58].map((age,i)=>reg('r'+i,d,String(2026-age)+'-01-01',{team:'R'}));
 const r=raceBoard(event,rr,[]).divisions.find(x=>x.id===d);
 assert.equal(r.entries[0].ageGroup,'до 40');
 assert.equal(r.categoryEstablished,true);
 assert.equal(r.ageGroups[0].established,true);
 assert.equal(r.entries[0].agePlace,null);
 const scored=raceBoard(event,rr,[sc('r0',d,1000)]).divisions.find(x=>x.id===d);
 assert.equal(scored.entries[0].agePlace,1);
});

test('public roster age labels match standings on the division date',()=>{
 const pair=event.divisions.find(d=>d.id==='race26-pair-m');
 const relay=event.divisions.find(d=>d.id==='race26-relay-m');
 const individual=event.divisions.find(d=>d.id==='race26-ind-f');
 const first=event.divisions.find(d=>d.id==='race26-first-f');
 const kids={id:'race26-k8-m',type:'ind'};
 const membership=[reg('a',pair.id,'2001-12-13',{team:'A'}),reg('b',pair.id,'2001-01-01',{team:'A'})];
 assert.equal(raceAgeGroup(event,pair,membership),'25–29');
 assert.equal(raceBoard(event,membership,[]).divisions.find(d=>d.id===pair.id).entries[0].ageGroup,'25–29');
 assert.equal(raceAgeGroup(event,pair,membership.slice(0,1)),null);
 assert.equal(raceAgeGroup(event,relay,[38,39,40,43].map(age=>reg('r'+age,relay.id,(2026-age)+'-01-01'))),'40+');
 assert.equal(raceAgeGroup(event,individual,[reg('i',individual.id,'2001-12-13')]),'16–24');
 assert.equal(raceAgeGroup(event,kids,[reg('k',kids.id,'2017-12-12')]),'8–9');
 assert.equal(raceAgeGroup(event,first,[reg('f',first.id,'1990-01-01')]),null);
});
