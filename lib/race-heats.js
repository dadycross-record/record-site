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
function parseTime(v){if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v||'')))return null;const [h,m]=v.split(':').map(Number);return h*60+m;}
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
 const start=cfg.start&&typeof cfg.start==='object'?cfg.start:{};
 const order=Array.isArray(cfg.order)?cfg.order.filter(id=>ev.divisions.some(d=>d.id===id)):[];
 return {start:Object.fromEntries(days.map((d,i)=>[d,parseTime(start[d])===null?(i===0?'09:00':'09:00'):start[d]])),
  order:[...new Set([...order,...DEFAULT_ORDER,...ev.divisions.map(d=>d.id)])].filter(id=>ev.divisions.some(d=>d.id===id)),
  published:cfg.published&&typeof cfg.published==='object'?cfg.published:{},
  payment:validPayment(cfg.payment)?cfg.payment:ALL_PAYMENTS,
  publishedPayment:Object.fromEntries(days.filter(day=>validPayment(cfg.publishedPayment?.[day])).map(day=>[day,cfg.publishedPayment[day]])),
  assignments:cfg.assignments&&typeof cfg.assignments==='object'?cfg.assignments:{},
  pendingMoves:cfg.pendingMoves&&typeof cfg.pendingMoves==='object'?cfg.pendingMoves:{},
  revision:Number(cfg.revision)||0};
};
// Capacity is measured in starting units: one athlete or one complete team.
// Three four-person relay teams mean three starting lanes, not twelve lanes.
const laneCapacity=e=>e.team?3:6;
const sameWaveDivision=(a,b)=>a.divId===b.divId && a.team===b.team && (!a.team || a.size===b.size);
function build(ev,regs,data,preview=false){
 const cfg=settingsFor(ev,data), participantsList=participants(ev,regs), days=[...new Set([ev.date,ev.dateEnd||ev.date])];
 const byDay=Object.fromEntries(days.map(d=>[d,[]])), pending=[];
 const sorted=participantsList.slice().sort((a,b)=>cfg.order.indexOf(a.divId)-cfg.order.indexOf(b.divId)||String(a.created||'').localeCompare(String(b.created||''))||a.key.localeCompare(b.key));
 for(const day of days){
  const part=sorted.filter(x=>x.day===day&&included(x,cfg,day));
  const pinned=preview?{...cfg.assignments,...cfg.pendingMoves}:cfg.assignments;
  const slots=[],assigned=new Set();
  const dayStart=parseTime(cfg.start[day]);
  const maxWave=Math.floor((1439-dayStart)/10)+1;
  // Official times are retained after publication; one team occupies ONE team lane.
  for(const e of part){
   const a=pinned[e.key],cap=laneCapacity(e);
   if(!a||a.day!==day||!Number.isInteger(a.wave)||a.wave<1||a.wave>maxWave||!Number.isInteger(a.lane)||a.lane<1||a.lane>cap)continue;
   if(slots.some(v=>v.wave===a.wave&&(v.lane===a.lane||!sameWaveDivision(v,e))))continue;
   slots.push({...e,wave:a.wave,lane:a.lane,start:fmtTime(dayStart+10*(a.wave-1)),number:a.number||null,locked:true});
   assigned.add(e.key);
  }
  for(const e of part){
   if(assigned.has(e.key))continue;
   const cap=laneCapacity(e);
   let placed=false;
   for(let wave=1;wave<=maxWave;wave++){
    const existing=slots.filter(x=>x.wave===wave);
    // Never mix divisions or two-person and four-person teams in one wave.
    if(existing.some(x=>!sameWaveDivision(x,e)))continue;
    const occupied=new Set(existing.map(x=>x.lane));
    for(let lane=1;lane<=cap;lane++){
     if(occupied.has(lane))continue;
     slots.push({...e,wave,lane,start:fmtTime(dayStart+10*(wave-1)),number:null,locked:false});
     placed=true;break;
    }
    if(placed)break;
   }
   if(!placed)pending.push(e.key);
  }
  slots.sort((a,b)=>a.wave-b.wave||a.lane-b.lane||a.key.localeCompare(b.key));
  byDay[day]=slots.map(e=>({...e,number:e.number||('R'+day.replace(/-/g,'').slice(4)+'-'+String((e.wave-1)*6+e.lane).padStart(3,'0'))}));
 }
 return {eventId:ev.id,days:byDay,start:cfg.start,order:cfg.order,published:cfg.published,payment:cfg.payment,publishedPayment:cfg.publishedPayment,
  revision:cfg.revision,pending,capacity:{individual:6,pair:3,relay:3},interval:10};
}
function publish(ev,regs,data,day,full=false){
 const cfg=settingsFor(ev,data);
 if(!Object.prototype.hasOwnProperty.call(cfg.start,day))throw Error('Неверная дата старта');
 if(cfg.published[day]&&!full)throw Error('Для повторного выпуска выберите полный пересчёт');
 const fresh={...cfg,published:{...cfg.published,[day]:false},assignments:{...cfg.assignments}};
 if(full){for(const [key,a] of Object.entries(fresh.assignments))if(a.day===day)delete fresh.assignments[key];}
 const eligible=new Set(participants(ev,regs).filter(entry=>entry.day===day&&paymentMatches(entry,cfg.payment)).map(entry=>entry.key));
 for(const [key,a] of Object.entries(cfg.pendingMoves))if(a.day===day&&eligible.has(key))fresh.assignments[key]=a;
 const board=build(ev,regs,fresh);
 for(const e of board.days[day])fresh.assignments[e.key]={day,wave:e.wave,lane:e.lane,number:e.number};
 fresh.pendingMoves={...cfg.pendingMoves};for(const [key,a] of Object.entries(fresh.pendingMoves))if(a.day===day)delete fresh.pendingMoves[key];
 fresh.published[day]=true;fresh.revision++;
 fresh.publishedPayment[day]=cfg.payment;
 return fresh;
}
function move(ev,regs,data,key,day,wave,lane){
 const cfg=settingsFor(ev,data),target=participants(ev,regs).find(x=>x.key===key&&x.day===day&&included(x,cfg,day));
 if(!target)throw Error('Участник или команда не найдены в этом дне');
 const cap=laneCapacity(target),start=parseTime(cfg.start[day]),maxWave=Math.floor((1439-start)/10)+1;
 if(!Number.isInteger(wave)||wave<1||wave>maxWave||!Number.isInteger(lane)||lane<1||lane>cap)
  throw Error('Неверный заход или дорожка');
 const rows=build(ev,regs,cfg,true).days[day],others=rows.filter(x=>x.key!==key&&x.wave===wave);
 if(others.some(x=>!sameWaveDivision(x,target)))throw Error('В этом заходе уже другой дивизион');
 if(others.some(x=>x.lane===lane))throw Error('Конфликт дорожек: этот слот занят');
 const prev=rows.find(x=>x.key===key);
 if(cfg.published[day])cfg.pendingMoves={...cfg.pendingMoves,[key]:{day,wave,lane,number:prev?.number||null}};
 else cfg.assignments={...cfg.assignments,[key]:{day,wave,lane,number:prev?.number||null}};
 cfg.revision++;
 return cfg;
}
module.exports={EVENT_ID,DEFAULT_ORDER,participants,settingsFor,build,publish,move,parseTime,fmtTime,validPayment};
