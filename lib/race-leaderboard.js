'use strict';
// RECORD RACE only. This module never changes the CrossFit points leaderboard.
// Age bands are virtual standings, not registration divisions.
const ADULT_BANDS = [
  [16,24],[25,29],[30,34],[35,39],[40,44],[45,49],
  [50,54],[55,59],[60,64],[65,69],[70,74],[75,79],[80,84],[85,89]
];
const ACTIVE = new Set(['new','paid']);
const AGE_DIVS = new Set([
  'race26-ind-f','race26-ind-m','race26-ind-fpro','race26-ind-mpro',
  'race26-pair-f','race26-pair-m','race26-pair-mix','race26-pair-fpro','race26-pair-mpro'
]);
const KIND = {
  'race26-ind-f':['individual','standard','F'], 'race26-ind-m':['individual','standard','M'],
  'race26-ind-fpro':['individual','pro','F'], 'race26-ind-mpro':['individual','pro','M'],
  'race26-first-f':['first','standard','F'],'race26-first-m':['first','standard','M'],
  'race26-pair-f':['pair','standard','F'],'race26-pair-m':['pair','standard','M'],
  'race26-pair-mix':['pair','standard','X'],'race26-pair-fpro':['pair','pro','F'],
  'race26-pair-mpro':['pair','pro','M'],
  'race26-forces':['forces','pro','M'],
  'race26-relay-f':['relay','standard','F'],'race26-relay-m':['relay','standard','M'],
  'race26-relay-mix':['relay','standard','X']
};
for (const n of [8,10,12,14]) for (const g of ['f','m']) KIND['race26-k'+n+'-'+g]=['kids','standard',g==='f'?'F':'M'];

function ageOn(dob, day) {
  if (typeof dob !== 'string' || typeof day !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(dob) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [y,m,d]=dob.split('-').map(Number), [cy,cm,cd]=day.split('-').map(Number);
  if (m<1||m>12||d<1||d>31 || new Date(Date.UTC(y,m-1,d)).toISOString().slice(0,10)!==dob) return null;
  const age=cy-y-((cm<m||(cm===m&&cd<d))?1:0);
  return age>=0&&age<120 ? age : null;
}
const ageBand = age => ADULT_BANDS.findIndex(([from,to])=>age>=from&&age<to+1);
const bandName = idx => idx>=0&&idx<ADULT_BANDS.length ? ADULT_BANDS[idx].join('–') : null;
const normalizedName = r => [r.person?.last,r.person?.first].filter(Boolean).join(' ').trim() || ('Участник '+String(r.pub||'').slice(0,6));
const scoreSeconds = value => {
  const n=typeof value==='number'?value:typeof value==='string'&&value.trim()?Number(value):NaN;
  return Number.isFinite(n)&&n>0 ? n : null;
};
const statusFor = s => s===null ? 'Ожидает результата' : 'Финишировал';
const round2=n=>Math.round(n*100)/100;
const divisionCode = id => String(id).replace(/^race\d{2,4}-/, 'race26-');
const ageDivision = id => AGE_DIVS.has(divisionCode(id));
const displayName = r => [r.person?.first,r.person?.last].filter(Boolean).join(' ').trim() || normalizedName(r);
const raceDivisionDay = (event, id) =>
  (event.workouts || []).find(w=>!w.divs?.length||w.divs.includes(id))?.day || event.date;

function teamAge(registrations, day, required) {
  if(registrations.length!==required)return null;
  const ages=registrations.map(r=>ageOn(r.person?.dob,day));
  return ages.every(age=>age!==null)?ages.reduce((a,b)=>a+b,0)/required:null;
}

function raceRosterAge(event, division, registrations) {
  const id=division?.id, kind=KIND[divisionCode(id)]?.[0];
  if(!kind)return null;
  const day=raceDivisionDay(event,id);
  return division.type==='team'?teamAge(registrations,day,kind==='relay'?4:2):ageOn(registrations[0]?.person?.dob,day);
}
function raceAgeGroup(event, division, registrations, age=raceRosterAge(event,division,registrations)) {
  const id=division?.id, kind=KIND[divisionCode(id)]?.[0];
  if(age===null)return null;
  if(kind==='relay')return age>=40?'40+':'до 40';
  if(kind==='kids'){
    const from=Math.floor(age/2)*2;
    return from+'–'+(from+1);
  }
  return ageDivision(id)?bandName(ageBand(age)):null;
}

function raceBoard(event, registrations, scores) {
  if(!event || !Array.isArray(event.divisions)) throw new Error('Неизвестный старт');
  const divs=event.divisions.flatMap(d=>{
    const kind=KIND[divisionCode(d.id)];
    return kind?[{...d,kind:kind[0],level:kind[1],gender:kind[2]}]:[];
  });
  const divById=new Map(divs.map(d=>[d.id,d]));
  const workByDiv=new Map(divs.map(d=>[d.id,(event.workouts||[]).filter(w=>!w.divs?.length||w.divs.includes(d.id))]));
  const regs=registrations.filter(r=>r.event_id===event.id&&divById.has(r.div_id));
  const regsById=new Map(regs.map(r=>[r.id,r]));
  const results=new Map();
  for(const s of scores) {
    if(s.state!=='accepted')continue;
    const r=regsById.get(s.reg_id);
    if(!r)continue;
    const workouts=workByDiv.get(r.div_id)||[];
    if(workouts.length!==1 || workouts[0].id!==s.workout_id)continue;
    const seconds=scoreSeconds(s.value);
    if(seconds!==null)results.set(r.id,Math.min(results.get(r.id)??Infinity,seconds));
  }
  const grouped=new Map(divs.map(d=>[d.id,[]]));
  for(const d of divs){
    const rr=regs.filter(r=>r.div_id===d.id&&(ACTIVE.has(r.status)||results.has(r.id)));
    const day=raceDivisionDay(event,d.id);
    if(d.type==='team'){
      const teams=new Map();
      for(const r of rr) if(r.team){const key=r.team.trim().toLocaleLowerCase('ru');if(!teams.has(key))teams.set(key,[]);teams.get(key).push(r)}
      for(const [key, members] of teams) {
        const required=d.kind==='relay'?4:2;
        const deduped=[...new Map(members.map(r=>[r.id,r])).values()];
        const finishers=deduped.filter(r=>results.has(r.id));
        const unique=deduped.length>required&&finishers.length===required?finishers:deduped;
        const age=teamAge(unique,day,required);
        const complete=age!==null;
        const candidateResults=unique.map(r=>results.get(r.id)).filter(Number.isFinite);
        // For a pair or relay the official time is the last finisher, not the fastest teammate.
        const seconds=complete&&candidateResults.length?Math.max(...candidateResults):null;
        const actual=complete && (d.kind==='pair'?ageBand(age):null);
        const relayGroup=complete && d.kind==='relay'?(age>=40?'40+':'до 40'):null;
        grouped.get(d.id).push({id:d.id+':'+key,divId:d.id,name:unique[0]?.team||key,
          members:unique.map(normalizedName),displayMembers:unique.map(displayName),age:age===null?null:round2(age),
          ageBand:actual,relayGroup,complete,required,memberCount:unique.length,
          seconds,publicId:unique.map(r=>r.pub),status:!complete?'Неполный состав':statusFor(seconds)});
      }
    } else {
      const byPerson=new Map();
      for(const r of rr){
        const age=ageOn(r.person?.dob,day);
        const ident=(r.athlete_user||(r.user_id&&r.who==='me'))?('user:'+String(r.athlete_user||r.user_id)) :
          [r.person?.last,r.person?.first,r.person?.dob].map(x=>String(x||'').toLocaleLowerCase('ru')).join('|');
        const key=ident||r.id;
        const seconds=results.get(r.id)??null;
        const old=byPerson.get(key);
        if(old && (old.seconds!==null&&(seconds===null||seconds>=old.seconds)))continue;
        byPerson.set(key,{id:r.id,divId:d.id,name:normalizedName(r),displayName:displayName(r),age,
          ageBand:ageDivision(d.id)?ageBand(age):null,relayGroup:null,complete:true,required:1,
          memberCount:1,members:[],seconds,publicId:[r.pub],status:statusFor(seconds)});
      }
      grouped.set(d.id,[...byPerson.values()]);
    }
  }
  const standings=[];
  for(const d of divs) {
    const entries=grouped.get(d.id);
    const eligible=entries.filter(r=>r.complete);
    const compare=(a,b)=>(a.seconds??Infinity)-(b.seconds??Infinity)||a.name.localeCompare(b.name,'ru');
    eligible.sort(compare);
    let previousTime=null,previousPlace=0;
    for(let i=0;i<eligible.length;i++){
      const r=eligible[i];
      if(r.seconds===null){r.absolutePlace=null;continue}
      r.absolutePlace=r.seconds===previousTime?previousPlace:i+1;
      previousTime=r.seconds;previousPlace=r.absolutePlace;
    }
    // Separately calculate age places among finishers, including absolute medalists.
    const ageGroups=new Map();
    for(const r of eligible) {
      const key=d.kind==='relay'?r.relayGroup:ageDivision(d.id)?r.ageBand:d.kind==='kids'?(r.age===null?null:Math.floor(r.age/2)*2):null;
      if(key===null||key===undefined||key===-1) continue;
      const label=d.kind==='relay'?key:d.kind==='kids'? (key+'–'+(key+1)) : bandName(key);
      const signature=String(key);
      if(!ageGroups.has(signature))ageGroups.set(signature,{key:signature,label,rows:[]});
      ageGroups.get(signature).rows.push(r);
    }
    for(const group of ageGroups.values()){
      const rows=group.rows.sort(compare);
      let prev=null,prevPlace=0;
      for(let i=0;i<rows.length;i++){
        const r=rows[i];
        r.ageGroup=group.label;
        if(r.seconds===null){r.agePlace=null;continue}
        r.agePlace=r.seconds===prev?prevPlace:i+1;
        prev=r.seconds;prevPlace=r.agePlace;
      }
    }
    standings.push({id:d.id,name:d.name,kind:d.kind,level:d.level,gender:d.gender,
      registrations:entries.length,categoryEstablished:eligible.length>=1,
      finishers:eligible.filter(r=>r.seconds!==null).length,
      singleResult:(workByDiv.get(d.id)||[]).length===1,
      ageGroups:[...ageGroups.values()].map(g=>({key:g.key,label:g.label,
        established:true,count:g.rows.length})),merges:[],
      entries:entries.sort(compare).map(r=>({id:r.id,name:r.name,members:r.members,displayName:r.displayName,displayMembers:r.displayMembers,age:r.age,
        ageGroup:r.ageGroup||r.relayGroup||null,ageEstablished:true,
        absolutePlace:r.absolutePlace??null,agePlace:r.agePlace??null,
        seconds:r.seconds,status:r.status,complete:r.complete,memberCount:r.memberCount,
        required:r.required,publicId:r.publicId}))});
  }
  return {eventId:event.id,eventName:event.name,eventDate:event.date,eventEnd:event.dateEnd,
    calculation:'single-finish-time',minimumAgeGroupSize:1,divisions:standings};
}
module.exports={raceBoard,raceAgeGroup,raceRosterAge,ageOn,ageBand,bandName,ADULT_BANDS,AGE_DIVS,KIND,divisionCode};
