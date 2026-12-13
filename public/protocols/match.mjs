const words = name => String(name || '').toLocaleLowerCase('ru').replace(/ё/g, 'е')
  .match(/[\p{L}\d]+/gu)?.sort() || [];
const number = value => String(value || '').trim().toUpperCase().replace(/^\u2116\s*/, '');

function distance(a, b) {
  const cells = Array.from({length:a.length+1}, (_, i) => [i]);
  cells[0] = Array.from({length:b.length+1}, (_, i) => i);
  for (let i=1;i<=a.length;i++) for (let j=1;j<=b.length;j++) {
    cells[i][j] = Math.min(cells[i-1][j]+1,cells[i][j-1]+1,cells[i-1][j-1]+Number(a[i-1]!==b[j-1]));
    if(i>1&&j>1&&a[i-1]===b[j-2]&&a[i-2]===b[j-1])
      cells[i][j]=Math.min(cells[i][j],cells[i-2][j-2]+1);
  }
  return cells[a.length][b.length];
}

function nameDistance(a,b) {
  const left=words(a),right=words(b);
  if(left.length!==right.length||left.length<2)return Infinity;
  return Math.min(distance(left.join(' '),right.join(' ')),distance(left.join(' '),[...right].reverse().join(' ')));
}

export function suggestMatches(protocol, candidates) {
  if(!protocol)return [];
  const bib=number(protocol.number);
  return candidates.map(candidate=>{
    if(candidate.members){
      const sameNumber=teamNumber(protocol,candidate);
      const nameMatches=!!norm(candidate.name)&&norm(protocol.name)===norm(candidate.name);
      const rank=nameMatches&&sameNumber?0:nameMatches?1:sameNumber?2:Infinity;
      return {candidate,sameNumber,nameMatches,rank,difference:0};
    }
    const sameNumber=!!bib&&bib===number(candidate.number);
    const difference=nameDistance(protocol.name,candidate.name);
    const nameMatches=difference===0;
    const possibleTypo=difference>0&&difference<=(String(protocol.name).length>=13?2:1);
    const rank=sameNumber&&nameMatches?0:nameMatches?1:sameNumber?2:possibleTypo?3:Infinity;
    return {candidate,sameNumber,nameMatches,possibleTypo,rank,difference};
  }).filter(match=>Number.isFinite(match.rank))
    .sort((a,b)=>a.rank-b.rank||a.difference-b.difference||a.candidate.name.localeCompare(b.candidate.name,'ru'));
}

const norm=s=>String(s||'').trim().toLowerCase().replace(/ё/g,'е').replace(/\s+/g,' ');
function category(s){
  return norm(s).replace(/[()–—,]/g,' ').split(/\s+/).filter(Boolean)
    .map(t=>({двойки:'пары',профессионалы:'pro',про:'pro',смешанные:'микст',опен:'open'})[t]||t)
    .filter((t,i,a)=>!(t==='микст'&&a.indexOf(t)!==i)&&!(t==='open'&&!a.includes('pro')))
    .sort().join(' ');
}
function teamNumber(p,c){
  const bib=number(p.number), assigned=number(c.number);
  if(!assigned||!bib)return false;
  if(bib===assigned)return true;
  const suffix=/^R\d{4}-(\d{3})$/.exec(assigned)?.[1];
  if(!suffix)return false;
  // Timing sheets encode the scheduled HHMM before the three-digit bib.
  return bib===suffix || (c.start && bib===c.start.replace(':','')+suffix) || false;
}
export function teamMatch(p,candidates,saved){
  const teams=candidates.filter(c=>c.members);
  const named=teams.filter(c=>norm(c.name)===norm(p.name)&&norm(c.name));
  const numbered=teams.filter(c=>teamNumber(p,c));
  if(!named.length)return {reason:numbered.length?'Проверьте название команды':'Команда не найдена'};
  const matches=named.filter(c=>numbered.includes(c));
  if(matches.length!==1||numbered.length!==1)return {reason:matches.length?'Неоднозначный номер':'Проверьте номер команды'};
  const candidate=matches[0];
  const issue=reason=>({candidate,reason});
  if(!category(p.category)||category(p.category)!==category(candidate.category))return issue('Проверьте категорию');
  if(candidate.members.length!==candidate.size)return issue('Проверьте состав');
  if(saved.some(row=>candidate.members.includes(row.reg_id)||number(row.protocol.number)===number(p.number)))return issue('Уже есть привязка');
  if(p.stages.length!==8||!p.total||p.stages.some(s=>!s.station||s.stationTime==null||s.run==null))return issue('Неполный протокол');
  const sum=p.stages.reduce((n,s)=>n+s.run+s.stationTime,0);
  const penalties=p.penalties.reduce((n,s)=>n+s.time,0);
  if(sum+(p.penaltyTotal??penalties)!==p.total||(p.penalties.length&&p.penaltyTotal!=null&&p.penaltyTotal!==penalties))return issue('Проверьте итог и штрафы');
  return {candidate};
}

export function planBatch(records,candidates,saved){
  const plans=records.map(r=>teamMatch(r.protocol,candidates,saved));
  return plans.map((m,i)=>{
    const r=records[i];
    if(r.confirmed)return {reason:'Привязан'};
    if(r.error||r.manual||r.edits)return {reason:r.error||'Ручная проверка'};
    if(m.reason)return m;
    if(plans.some((other,j)=>i!==j&&(other.candidate===m.candidate||teamNumber(records[j].protocol,m.candidate))))
      return {reason:'Несколько протоколов на один номер'};
    return m;
  });
}
