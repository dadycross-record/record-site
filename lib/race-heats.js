'use strict';
// RECORD RACE heats are separate from the CrossFit leaderboard and score engine.
const EVENT_ID='evmvwkp907';
const ACTIVE=new Set(['new','paid']);
const ALL_PAYMENTS={paid:true,unpaid:true};
const paymentMatches=(entry,payment)=>entry.paid?payment.paid:payment.unpaid;
function included(entry,cfg,day){
 if(!cfg.published[day])return paymentMatches(entry,cfg.payment);
 // A payment status change never takes an assigned place away.
 return cfg.assignments[entry.key]?.day===day||paymentMatches(entry,cfg.publishedPayment[day]||ALL_PAYMENTS);
}
function validPayment(payment){
 return typeof payment?.paid==='boolean'&&typeof payment?.unpaid==='boolean'&&(payment.paid||payment.unpaid);
}
const DEFAULT_ORDER=[
 'race26-k8-f','race26-k8-m','race26-k10-f','race26-k10-m',
 'race26-k12-f','race26-k12-m','race26-k14-f','race26-k14-m',
 'race26-first-f','race26-first-m','race26-ind-f','race26-ind-m',
 'race26-ind-fpro','race26-ind-mpro',
 'race26-pair-f','race26-pair-mix','race26-pair-m',
 'race26-pair-fpro','race26-pair-mpro','race26-forces',
 'race26-relay-f','race26-relay-mix','race26-relay-m'
];
const dayOf=(ev,d)=>{
 const days=[ev.date,ev.dateEnd||ev.date];
 if(Array.isArray(d.days)&&d.days.length) return d.days[0];
 // Day one: children, individual and first start. Day two: pairs and relays.
 return (d.type==='team'?days[1]:days[0]);
};
const fmtTime=(minutes)=>String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
function parseTime(v){if(typeof v!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(v))return null;const [h,m]=v.split(':').map(Number);return h*60+m;}
const DEFAULT_RULES={interval:10,individual:6,team:3,rests:{}};
const between=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
const waveDivisions=value=>Array.isArray(value)?value:[value];
const validRules=(rules,ids)=>!!rules&&between(rules.interval,1,120)&&between(rules.individual,1,99)&&between(rules.team,1,99)&&
 !!rules.rests&&typeof rules.rests==='object'&&!Array.isArray(rules.rests)&&
 Object.entries(rules.rests).every(([id,n])=>ids.has(id)&&between(n,0,180));
const cleanRules=(rules,ids)=>validRules(rules,ids)?{interval:rules.interval,individual:rules.individual,team:rules.team,
 rests:Object.fromEntries(Object.entries(rules.rests).filter(([,n])=>n>0))}:DEFAULT_RULES;
const entryName=r=>[r.person?.last,r.person?.first].filter(Boolean).join(' ').trim()||'Участник';
const hasPaymentOrWaiver=r=>r.due==null?r.status==='paid':!!r.waiver||r.paid>=r.due;
function participants(ev,regs){
 const divs=new Map(ev.divisions.map(d=>[d.id,d]));const individuals=[],teams=new Map();
 for(const r of regs){
  if(!ACTIVE.has(r.status)||r.event_id!==ev.id||!divs.has(r.div_id))continue;
  const d=divs.get(r.div_id),day=dayOf(ev,d);
  if(d.type==='team'){
   if(!r.team)continue;
   const key=r.div_id+'|'+r.team.trim().toLocaleLowerCase('ru');
   if(!teams.has(key))teams.set(key,{key:'team:'+key,divId:d.id,day,name:r.team,persons:[],created:r.created_at,team:true,size:Number(d.size)||2});
   teams.get(key).persons.push(r);
  }else individuals.push({key:'reg:'+r.id,divId:d.id,day,name:entryName(r),ids:[r.id],size:1,created:r.created_at,team:false,paid:hasPaymentOrWaiver(r)});
 }
 const valid=[...individuals];
 for(const t of teams.values()){
  if(t.persons.length!==t.size)continue;
  t.paid=t.persons.every(hasPaymentOrWaiver);
  t.ids=t.persons.map(r=>r.id);t.created=t.persons.map(r=>r.created_at).sort()[0];valid.push(t);
 }
 return valid.sort((a,b)=>String(a.created||'').localeCompare(String(b.created||''))||a.key.localeCompare(b.key));
}
const settingsFor=(ev,data)=>{
 const days=[...new Set([ev.date,ev.dateEnd||ev.date])];
 const cfg=data&&typeof data==='object'?data:{};
 const start=Object.fromEntries(days.map(day=>[day,parseTime(cfg.start?.[day])===null?'09:00':cfg.start[day]]));
 const customOrder=Array.isArray(cfg.order)?cfg.order:[];
 const order=[...new Set([...customOrder,...DEFAULT_ORDER,...ev.divisions.map(d=>d.id)])].filter(id=>ev.divisions.some(d=>d.id===id));
 const idsByDay=Object.fromEntries(days.map(day=>[day,new Set(ev.divisions.filter(d=>dayOf(ev,d)===day).map(d=>d.id))]));
 return {start,
  order,
  published:cfg.published&&typeof cfg.published==='object'?cfg.published:{},
  publishedStart:Object.fromEntries(days.filter(day=>cfg.published?.[day]).map(day=>[day,
   parseTime(cfg.publishedStart?.[day])===null?start[day]:cfg.publishedStart[day]])),
  publishedOrder:Object.fromEntries(days.filter(day=>cfg.published?.[day]).map(day=>[day,
   (Array.isArray(cfg.publishedOrder?.[day])?cfg.publishedOrder[day]:order).filter(id=>idsByDay[day].has(id))])),
  recalculated:Object.fromEntries(days.filter(day=>cfg.recalculated?.[day]===true).map(day=>[day,true])),
  payment:validPayment(cfg.payment)?cfg.payment:ALL_PAYMENTS,
  publishedPayment:Object.fromEntries(days.filter(day=>validPayment(cfg.publishedPayment?.[day])).map(day=>[day,cfg.publishedPayment[day]])),
  rules:Object.fromEntries(days.map(day=>[day,cleanRules(cfg.rules?.[day],idsByDay[day])])),
  publishedRules:Object.fromEntries(days.filter(day=>cfg.published?.[day]).map(day=>[day,cleanRules(cfg.publishedRules?.[day],idsByDay[day])])),
  publishedWaves:Object.fromEntries(days.map(day=>[day, Object.fromEntries(Object.entries(cfg.publishedWaves?.[day]||{})
   .filter(([wave,value])=>between(Number(wave),1,1440)&&waveDivisions(value).length&&
    waveDivisions(value).every(id=>idsByDay[day].has(id))))])),
  assignments:cfg.assignments&&typeof cfg.assignments==='object'?cfg.assignments:{},
  pendingMoves:cfg.pendingMoves&&typeof cfg.pendingMoves==='object'?cfg.pendingMoves:{},
  revision:Number(cfg.revision)||0};
};
// Capacity is measured in starting units: one athlete or one complete team.
// Three four-person relay teams mean three starting lanes, not twelve lanes.
const scheduleStart=(cfg,day,draft=false)=>draft?cfg.start[day]:cfg.publishedStart[day]||cfg.start[day];
const scheduleRules=(cfg,day,draft=false)=>draft?cfg.rules[day]:cfg.publishedRules[day]||cfg.rules[day];
const laneCapacity=(e,rules)=>e.team?rules.team:rules.individual;
const maxWaveFor=(cfg,day,draft=false)=>Math.floor((1439-parseTime(scheduleStart(cfg,day,draft)))/scheduleRules(cfg,day,draft).interval)+1;
const assignment=row=>({day:row.day,wave:row.wave,lane:row.lane,number:row.number});
function keepSlotsForTimeChange(cfg,day,order){
 if(!cfg.published[day]||cfg.start[day]===cfg.publishedStart[day])return false;
 const before=cfg.publishedRules[day],after=cfg.rules[day],payment=cfg.publishedPayment[day]||ALL_PAYMENTS;
 return before.interval===after.interval&&before.individual===after.individual&&before.team===after.team&&
  Object.keys(before.rests).length===Object.keys(after.rests).length&&Object.entries(before.rests).every(([id,n])=>after.rests[id]===n)&&
  payment.paid===cfg.payment.paid&&payment.unpaid===cfg.payment.unpaid&&
  order.length===cfg.publishedOrder[day].length&&order.every((id,i)=>id===cfg.publishedOrder[day][i]);
}
function timeline(start,rules,waves){
 const breaks=[],times=new Map();
 let previous=null,extra=0;
 for(const [wave,divisions] of [...waves.entries()].sort(([a],[b])=>a-b)){
  if(previous){
   let afterDiv,rest=0;
   // Rest periods run concurrently when several categories leave a mixed heat.
   for(const id of previous.divisions){
    if(!divisions.has(id)&&(rules.rests[id]||0)>rest){
     afterDiv=id;
     rest=rules.rests[id];
    }
   }
   if(rest){
    const from=start+rules.interval*previous.wave+extra;
    breaks.push({afterDiv,beforeWave:wave,minutes:rest,start:fmtTime(from),end:fmtTime(from+rest)});
    extra+=rest;
   }
  }
  times.set(wave,start+rules.interval*(wave-1)+extra);
  previous={wave,divisions};
 }
 return {times,breaks};
}
function balanceSingletonHeats(slots){
 const byWave=new Map(),byDivision=new Map();
 for(const row of slots){
  if(!byWave.has(row.wave))byWave.set(row.wave,[]);
  byWave.get(row.wave).push(row);
 }
 for(const [wave,rows] of byWave){
  const {divId}=rows[0];
  if(rows.some(row=>row.locked||row.divId!==divId))continue;
  if(!byDivision.has(divId))byDivision.set(divId,[]);
  byDivision.get(divId).push({wave,rows});
 }
 for(const heats of byDivision.values()){
  heats.sort((a,b)=>a.wave-b.wave);
  if(heats.length<2||heats.at(-1).rows.length!==1)continue;
  const entries=heats.flatMap(heat=>heat.rows);
  const base=Math.floor(entries.length/heats.length),extra=entries.length%heats.length;
  let offset=0;
  for(const [index,{wave}] of heats.entries()){
   const count=base+(index<extra?1:0);
   for(let lane=1;lane<=count;lane++)Object.assign(entries[offset++],{wave,lane});
  }
 }
}
function build(ev,regs,data,preview=false){
 const cfg=settingsFor(ev,data), participantsList=participants(ev,regs), days=[...new Set([ev.date,ev.dateEnd||ev.date])];
 const byDay={},pending=[],breaksByDay={},wavesByDay={},unplacedByDay={},maxWaveByDay={};
 const divisionsByDay=Object.fromEntries(days.map(day=>[day,cfg.order.filter(id=>dayOf(ev,ev.divisions.find(d=>d.id===id))===day)]));
 const sorted=participantsList.slice().sort((a,b)=>cfg.order.indexOf(a.divId)-cfg.order.indexOf(b.divId)||String(a.created||'').localeCompare(String(b.created||''))||a.key.localeCompare(b.key));
 for(const day of days){
  const draft=preview&&cfg.recalculated[day]===true;
  const repack=draft&&!keepSlotsForTimeChange(cfg,day,divisionsByDay[day]);
  const part=sorted.filter(x=>x.day===day&&(repack?paymentMatches(x,cfg.payment):included(x,cfg,day)));
  const pinned=repack?cfg.pendingMoves:preview?{...cfg.assignments,...cfg.pendingMoves}:cfg.assignments;
  const rules=scheduleRules(cfg,day,draft),restEnabled=Object.keys(rules.rests).length>0;
  const rearranged=preview&&Object.values(cfg.pendingMoves).some(a=>a.day===day);
  const official=!repack&&cfg.published[day]&&restEnabled&&!rearranged?cfg.publishedWaves[day]:{};
  const waves=new Map(Object.entries(official).map(([wave,value])=>[Number(wave),new Set(waveDivisions(value))]));
  const lastOfficial=Math.max(0,...waves.keys());
  const slots=[],assigned=new Set();
  const unplaced=[];
  const dayStart=parseTime(scheduleStart(cfg,day,draft));
  const maxWave=maxWaveFor(cfg,day,draft);
  maxWaveByDay[day]=maxWave;
  // Official times are retained after publication; one team occupies ONE team lane.
  for(const e of part){
   const a=pinned[e.key],cap=laneCapacity(e,rules);
   if(!a||a.day!==day||!Number.isInteger(a.wave)||a.wave<1||a.wave>maxWave||!Number.isInteger(a.lane)||a.lane<1||a.lane>cap)continue;
   if(slots.some(v=>v.wave===a.wave&&v.lane===a.lane))continue;
   if(!waves.has(a.wave))waves.set(a.wave,new Set());
   waves.get(a.wave).add(e.divId);
   slots.push({...e,wave:a.wave,lane:a.lane,number:a.number||(draft?cfg.assignments[e.key]?.number:null)||null,locked:true});
   assigned.add(e.key);
  }
  for(const e of part){
   if(assigned.has(e.key))continue;
   const cap=laneCapacity(e,rules);
   let placed=false;
   for(let wave=1;wave<=maxWave;wave++){
    const divisions=waves.get(wave);
    if(divisions?(divisions.size!==1||!divisions.has(e.divId)):wave<lastOfficial)continue;
    const existing=slots.filter(x=>x.wave===wave);
    const occupied=new Set(existing.map(x=>x.lane));
    for(let lane=1;lane<=cap;lane++){
     if(occupied.has(lane))continue;
     if(!divisions)waves.set(wave,new Set([e.divId]));
     slots.push({...e,wave,lane,number:draft?cfg.assignments[e.key]?.number||null:null,locked:false});
     placed=true;break;
    }
    if(placed)break;
   }
   if(!placed)unplaced.push(e.key);
  }
  if(!cfg.published[day]||repack)balanceSingletonHeats(slots);
  slots.sort((a,b)=>a.wave-b.wave||a.lane-b.lane||a.key.localeCompare(b.key));
  const reserved=new Set(Object.values(draft?{...cfg.assignments,...pinned}:pinned).filter(a=>a.day===day&&a.number).map(a=>a.number));
  const used=new Set(),bib=n=>'R'+day.replace(/-/g,'').slice(4)+'-'+String(n).padStart(3,'0');
  const stride=Math.max(6,rules.individual,rules.team);
  let extra=(slots.at(-1)?.wave||0)*stride+1;
  const plan=timeline(dayStart,rules,waves);
  const activeSlots=slots.filter(e=>{
   if(plan.times.get(e.wave)<1440)return true;
   unplaced.push(e.key);
   return false;
  });
  pending.push(...unplaced);
  unplacedByDay[day]=unplaced.length;
  breaksByDay[day]=plan.breaks.filter(pause=>plan.times.get(pause.beforeWave)<1440);
  wavesByDay[day]=Object.fromEntries([...waves].filter(([wave])=>plan.times.get(wave)<1440)
   .map(([wave,divisions])=>[wave,divisions.size===1?[...divisions][0]:[...divisions]]));
  byDay[day]=activeSlots.map(e=>{
   let number=e.number;
   if(!number||used.has(number)){
    number=bib((e.wave-1)*stride+e.lane);
    while(reserved.has(number)||used.has(number))number=bib(extra++);
   }
   used.add(number);
   return {...e,number,start:fmtTime(plan.times.get(e.wave)),laneCapacity:laneCapacity(e,rules)};
  });
 }
 return {eventId:ev.id,days:byDay,start:cfg.start,order:cfg.order,published:cfg.published,payment:cfg.payment,publishedPayment:cfg.publishedPayment,
  revision:cfg.revision,pending,unplacedByDay,breaks:breaksByDay,waves:wavesByDay,rules:cfg.rules,publishedRules:cfg.publishedRules,
  maxWave:maxWaveByDay,publishedStart:cfg.publishedStart,recalculatedDays:preview?Object.keys(cfg.recalculated):[],
  divisionsByDay,
  capacity:{individual:6,pair:3,relay:3},interval:10};
}
function configureRules(ev,cfg,day,rules){
 if(!Object.hasOwn(cfg.start,day))throw Error('Неверная дата старта');
 const ids=new Set(ev.divisions.filter(d=>dayOf(ev,d)===day).map(d=>d.id));
 if(!validRules(rules,ids))throw Error('Проверьте вместимость, интервал и длительность пауз для этого дня');
 cfg.rules[day]=cleanRules(rules,ids);
 return cfg;
}
function recalculate(ev,regs,data,day,time){
 const cfg=settingsFor(ev,data);
 if(!Object.hasOwn(cfg.start,day)||!cfg.published[day])throw Error('Выберите опубликованный день');
 if(parseTime(time)===null)throw Error('Укажите время первого захода');
 cfg.start[day]=time;
 cfg.recalculated[day]=true;
 if(build(ev,regs,cfg,true).unplacedByDay[day])throw Error('Заходы не помещаются до полуночи. Проверьте начало, интервалы и паузы');
 cfg.revision++;
 return cfg;
}
function publish(ev,regs,data,day,full=false){
 const cfg=settingsFor(ev,data);
 if(!Object.prototype.hasOwnProperty.call(cfg.start,day))throw Error('Неверная дата старта');
 if(cfg.published[day]&&!full)throw Error('Для повторного выпуска выберите полный пересчёт');
 if(full)cfg.recalculated[day]=true;
 const board=build(ev,regs,cfg,true);
 if(board.unplacedByDay[day])throw Error('Для этого дня не хватило времени. Увеличьте вместимость или сократите интервалы и паузы');
 cfg.assignments=Object.fromEntries(Object.entries(cfg.assignments).filter(([,a])=>a.day!==day));
 for(const e of board.days[day])cfg.assignments[e.key]=assignment(e);
 cfg.pendingMoves=Object.fromEntries(Object.entries(cfg.pendingMoves).filter(([,a])=>a.day!==day));
 delete cfg.recalculated[day];
 cfg.published[day]=true;cfg.revision++;
 cfg.publishedPayment[day]=cfg.payment;
 cfg.publishedStart[day]=cfg.start[day];
 cfg.publishedOrder[day]=board.divisionsByDay[day];
 cfg.publishedRules[day]=cfg.rules[day];
 cfg.publishedWaves[day]=board.waves[day];
 return cfg;
}
function stageRows(ev,regs,cfg,day,rows,expected){
 const placements=Object.fromEntries(rows.map(row=>[row.key,assignment(row)]));
 if(cfg.published[day])cfg.pendingMoves={...cfg.pendingMoves,...placements};
 else cfg.assignments={...cfg.assignments,...placements};
 const preview=build(ev,regs,cfg,true);
 const pending=new Set(preview.pending);
 if(preview.unplacedByDay[day]>expected||rows.some(row=>pending.has(row.key)))throw Error('После переноса не хватит времени для всех заходов');
 cfg.revision++;
 return cfg;
}
function move(ev,regs,data,key,day,wave,lane,swapKey){
 const cfg=settingsFor(ev,data),draft=cfg.recalculated[day];
 const board=build(ev,regs,cfg,true);
 const repack=draft&&!keepSlotsForTimeChange(cfg,day,board.divisionsByDay[day]);
 const target=participants(ev,regs).find(x=>x.key===key&&x.day===day&&(repack?paymentMatches(x,cfg.payment):included(x,cfg,day)));
 if(!target)throw Error('Участник или команда не найдены в этом дне');
 const rules=scheduleRules(cfg,day,draft),cap=laneCapacity(target,rules),maxWave=maxWaveFor(cfg,day,draft);
 if(!Number.isInteger(wave)||wave<1||wave>maxWave||!Number.isInteger(lane)||lane<1||lane>cap)
  throw Error('Неверный заход или дорожка');
 const rows=board.days[day],others=rows.filter(x=>x.key!==key&&x.wave===wave);
 const prev=rows.find(x=>x.key===key);
 const occupant=others.find(x=>x.lane===lane);
 if(swapKey&&(!prev||occupant?.key!==swapKey))throw Error('Состав захода изменился. Обновите список');
 if(occupant&&!swapKey)throw Error('Конфликт дорожек: этот слот занят');
 if(occupant&&prev.lane>laneCapacity(occupant,rules))throw Error('При обмене дорожка выйдет за пределы вместимости захода');
 const next=rows.map(row=>{
  if(row.key===key)return {...row,wave,lane};
  if(row.key===occupant?.key)return {...row,wave:prev.wave,lane:prev.lane};
  return row;
 });
 if(!prev)next.push({...target,wave,lane,number:null});
 return stageRows(ev,regs,cfg,day,next,board.unplacedByDay[day]);
}
function moveDivision(ev,regs,data,day,divId,wave){
 const cfg=settingsFor(ev,data);
 if(!Object.hasOwn(cfg.start,day))throw Error('Неверная дата старта');
 const maxWave=maxWaveFor(cfg,day,cfg.recalculated[day]);
 if(!Number.isInteger(wave)||wave<1||wave>maxWave)throw Error('Неверный номер первого захода');
 const board=build(ev,regs,cfg,true),rows=board.days[day];
 const categoryWaves=[...new Set(rows.filter(row=>row.divId===divId).map(row=>row.wave))];
 if(!categoryWaves.length)throw Error('В этой категории нет заходов на выбранный день');
 const categorySlots=new Map(categoryWaves.map((old,index)=>[old,wave+index]));
 const otherSlots=new Map();
 let next=wave+categoryWaves.length;
 for(const row of rows){
  if(row.divId===divId||otherSlots.has(row.wave))continue;
  const moved=row.wave<wave?row.wave:Math.max(row.wave,next);
  otherSlots.set(row.wave,moved);
  if(moved>=wave)next=moved+1;
 }
 const last=Math.max(...categorySlots.values(),...otherSlots.values());
 if(last>maxWave)throw Error('После переноса не хватит времени для всех заходов');
 return stageRows(ev,regs,cfg,day,rows.map(row=>({...row,wave:(row.divId===divId?categorySlots:otherSlots).get(row.wave)})),board.unplacedByDay[day]);
}
function publishChanges(ev,regs,data,day){
 const cfg=settingsFor(ev,data);
 if(cfg.published[day]&&cfg.recalculated[day])return publish(ev,regs,cfg,day,true);
 if(!cfg.published[day]||!Object.values(cfg.pendingMoves).some(a=>a.day===day))throw Error('Для этого дня нет подготовленных перестановок');
 const board=build(ev,regs,cfg,true),rows=board.days[day];
 if(board.unplacedByDay[day])throw Error('Для этого дня не хватило времени на все заходы');
 cfg.assignments={...cfg.assignments,...Object.fromEntries(rows.map(row=>[row.key,assignment(row)]))};
 cfg.pendingMoves=Object.fromEntries(Object.entries(cfg.pendingMoves).filter(([,a])=>a.day!==day));
 cfg.publishedWaves[day]=board.waves[day];
 cfg.revision++;
 return cfg;
}
function publishReady(ev,regs,data,days){
 let cfg=settingsFor(ev,data);
 if(!Array.isArray(days)||!days.length||new Set(days).size!==days.length||days.some(day=>typeof day!=='string'||!Object.hasOwn(cfg.start,day))){
  throw Error('Выберите дни для публикации');
 }
 for(const day of days){
  cfg=cfg.published[day]?publishChanges(ev,regs,cfg,day):publish(ev,regs,cfg,day);
 }
 return cfg;
}
module.exports={EVENT_ID,DEFAULT_ORDER,dayOf,participants,settingsFor,configureRules,build,recalculate,publish,publishChanges,publishReady,move,moveDivision,parseTime,fmtTime,validPayment};
