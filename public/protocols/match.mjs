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

export function suggestMatches(protocol, candidates, filename='') {
  if(!protocol)return [];
  const bib=number(protocol.number);
  return candidates.map(candidate=>{
    if(candidate.members){
      const sameNumber=teamNumber(fileNumber(filename)||bib,candidate);
      const sameWave=sameNumber&&teamNumber(bib,candidate)&&waveTime(protocol,candidate);
      return {candidate,sameNumber,sameWave,rank:sameWave?0:sameNumber?2:Infinity,difference:0};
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
const categoryWords=new Map(Object.entries({
  двойки:'пары',профессионалы:'pro',про:'pro',смешанные:'микст',микс:'микст',опен:'open',
  девушки:'женщины',женские:'женщины',мужские:'мужчины'
}));
function category(s){
  const label=norm(s);
  if(label==='силовые ведомства'||label==='силовые ведомства, ветераны боевых действий, участники сво')return 'силовые ведомства';
  const key=label.replace(/[()–—,-]/g,' ').split(/\s+/).filter(Boolean)
    .map(t=>categoryWords.get(t)||t)
    .filter((t,i,a)=>!(t==='микст'&&a.indexOf(t)!==i)&&!(t==='open'&&!a.includes('pro')))
    .sort().join(' ');
  return key==='микст'?'микст пары':key;
}
// Only the leading race number counts. Ignore team text and copy indices like "(34)".
export function fileNumber(filename=''){
  return number(filename.match(/^\s*(?:№\s*)?(R\d{4}-\d{3}|\d{7}|\d{3})(?=$|[\s._(-])/iu)?.[1]);
}
function teamNumber(value,c){
  const bib=number(value), assigned=number(c.number);
  if(!assigned||!bib)return false;
  if(bib===assigned)return true;
  const suffix=/^R\d{4}-(\d{3})$/.exec(assigned)?.[1];
  if(!suffix)return false;
  // Timing sheets encode the scheduled HHMM before the three-digit bib.
  return bib===suffix || (c.start && bib===c.start.replace(':','')+suffix) || false;
}
function waveTime(p,c){
  if(!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(p.start)||!c.start)return false;
  const [h,m,s]=p.start.split(':').map(Number);
  const [hour,minute]=c.start.split(':').map(Number);
  // Actual starts on these sheets can precede or follow the scheduled wave.
  return Math.abs((h-hour)*3600+(m-minute)*60+s)<=90;
}
export function teamMatch(p,candidates,saved,filename=''){
  const bib=fileNumber(filename)||number(p.number);
  const numbered=candidates.filter(c=>c.members&&teamNumber(bib,c));
  if(numbered.length!==1)return {reason:numbered.length?'Неоднозначный номер':'Команда по номеру не найдена'};
  const candidate=numbered[0];
  const issue=reason=>({candidate,reason});
  if(!teamNumber(p.number,candidate))return issue('Номер файла отличается от номера в PDF');
  if(!waveTime(p,candidate))return issue('Проверьте время старта захода');
  // Different days may share the same HHMM and bib, including individual heats.
  if(p.category&&category(p.category)!==category(candidate.category))return issue('Проверьте категорию');
  if(!p.category&&candidates.some(c=>!c.members&&teamNumber(bib,c)))return issue('Номер встречается в разные дни');
  if(candidate.members.length!==candidate.size)return issue('Проверьте состав');
  if(saved.some(row=>candidate.members.includes(row.reg_id)||number(row.protocol.number)===number(p.number)))return issue('Уже есть привязка');
  if(p.stages.length!==8||!p.total||p.stages.some(s=>!s.station||s.stationTime==null||s.run==null))return issue('Неполный протокол');
  const sum=p.stages.reduce((n,s)=>n+s.run+s.stationTime,0);
  const penalties=p.penalties.reduce((n,s)=>n+s.time,0);
  if(p.penalties.length&&p.penaltyTotal!=null&&p.penaltyTotal!==penalties)return issue('Проверьте сумму штрафов');
  // The timer prints whole seconds for each run and station separately.
  // With 16 truncated splits the total can be up to 15 seconds higher.
  const roundingGap=p.total-(sum+(p.penaltyTotal??penalties));
  if(!Number.isInteger(roundingGap)||roundingGap<0||roundingGap>=2*p.stages.length)return issue('Проверьте итог и этапы');
  return {candidate,roundingGap};
}

export function planBatch(records,candidates,saved){
  const plans=records.map(r=>teamMatch(r.protocol,candidates,saved,r.files?.[0]?.name));
  return plans.map((m,i)=>{
    const r=records[i];
    if(r.confirmed)return {reason:'Привязан'};
    if(r.error||r.manual||r.edits)return {reason:r.error||'Ручная проверка'};
    if(m.reason)return m;
    if(plans.some((other,j)=>i!==j&&(other.candidate===m.candidate||teamNumber(records[j].protocol.number,m.candidate))))
      return {reason:'Несколько протоколов на один номер'};
    return m;
  });
}
