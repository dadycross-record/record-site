import * as pdf from './pdf.min.mjs';
import {suggestMatches,planBatch,fileNumber} from './match.mjs';
pdf.GlobalWorkerOptions.workerSrc=new URL('./pdf.worker.min.mjs',import.meta.url).href;
const styles=new URL('./style.css',import.meta.url).href;
const template=`<main><p class="muted" id="event-title">Загрузка заявок…</p>
<div class="layout"><aside class="panel side"><h2>Загрузка PDF</h2><div class="drop" id="drop"><button id="choose" class="primary" disabled>Выбрать PDF</button><input id="files" class="sr" type="file" accept=".pdf,application/pdf" multiple aria-label="Выбрать PDF" disabled><p class="muted"><small>Несколько PDF или один PDF с протоколом на каждой странице</small></p></div><p class="queue muted" id="queue-status" role="status"></p><div id="batch" hidden><button type="button" class="primary" id="bind-all"></button><p><small>Сверяем номер и время захода. Название команды не учитываем. Официальное время не изменится.</small></p><p id="batch-status" role="status"></p></div><div id="queue"></div><div class="saved-list" id="saved"></div></aside>
<section class="panel detail" id="detail" aria-label="Проверка протокола"><p class="muted">Загрузка заявок…</p></section></div></main>
<dialog id="pdf-dialog"><div class="head"><h2 id="pdf-name">Протокол PDF</h2><form method="dialog"><button>Закрыть</button></form></div><p id="pdf-status" class="muted" role="status"></p><div id="pdf-pages"></div></dialog>`;

export async function mountProtocolImport(host,eventId,onScore){
const root=host.attachShadow({mode:'open'});
root.innerHTML='<link rel="stylesheet" href="'+styles+'">'+template;
const $=id=>root.getElementById(id);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const secs=s=>s==null?null:s.split(':').reduce((n,k)=>n*60+Number(k),0);
const duration=s=>s==null?'—':Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
const records=[], failed=[];
let count=0, selected=null, busy=false, event=null, candidates=[], saved=[];
let previewSequence=0;
$('pdf-dialog').addEventListener('close',()=>{previewSequence++;$('pdf-pages').replaceChildren();});
async function preview(file){
 const request=++previewSequence;
 $('pdf-name').textContent=file.name;
 $('pdf-pages').replaceChildren();
 $('pdf-status').textContent='Открываю PDF…';
 $('pdf-dialog').showModal();
 let doc;
 try{
  doc=await pdf.getDocument({data:new Uint8Array(await file.arrayBuffer()),isEvalSupported:false}).promise;
  for(let n=1;n<=doc.numPages&&request===previewSequence;n++){
   const page=await doc.getPage(n);
   if(request!==previewSequence)return;
   const width=page.getViewport({scale:1}).width;
   const viewport=page.getViewport({scale:Math.min(3,1200/width)});
   const canvas=document.createElement('canvas');
   canvas.width=Math.ceil(viewport.width);
   canvas.height=Math.ceil(viewport.height);
   canvas.setAttribute('aria-label','Страница '+n);
   $('pdf-pages').append(canvas);
   await page.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
   if(request===previewSequence)$('pdf-status').textContent='';
  }
 }catch(e){if(request===previewSequence)$('pdf-status').textContent='Не удалось открыть PDF: '+e.message;}
 finally{if(doc)await doc.destroy();}
}
function parseLines(lines){
 if(lines.filter(line=>/^№\s*[\p{L}\d-]*\d/iu.test(line)).length>1)throw Error('На странице должно быть не больше одного протокола. Разделите файл на отдельные протоколы.');
 const id=lines.findIndex(line=>/^№\s*[\p{L}\d-]*\d/iu.test(line));
 const ident=lines[id]?.match(/^№\s*([\p{L}\d-]+)(?:\s*·\s*(.*))?$/iu);
 const start=lines.findIndex(line=>/^Старт\s+\d/u.test(line));
 if(!ident||start<=id)throw Error('Не удалось прочитать стартовый номер или время старта.');
 const name=lines.slice(id+1,start).join(' ')||'№'+ident[1];
 const stages=[],penalties=[];
 let total=null,penaltyTotal=null,journal='',section='stages';
 for(const line of lines.slice(start+1)){
  if(/^Журнал/u.test(line)){journal=line.replace(/^Журнал\s*/u,'');continue;}
  const entry=line.match(/^(.*?)\s+(\d{1,3}:[0-5]\d(?::[0-5]\d)?)$/u);
  if(!entry)continue;
  const [,label,time]=entry;
  if(/^ОБЩЕЕ ВРЕМЯ$/iu.test(label)){total=secs(time);section='done';continue;}
  if(/^Штраф$/iu.test(label)){penaltyTotal=secs(time);section='penalties';continue;}
  if(section==='penalties'){penalties.push({label,time:secs(time)});continue;}
  if(section==='done')continue;
  if(/^Бег\s+(?:(?:1|0[,.]5)\s*км|(?:500|1000)\s*м)(?:$|[\s(.,·])/iu.test(label))stages.push({run:secs(time),station:'',stationTime:null});
  else if(stages.length&&!stages.at(-1).station)Object.assign(stages.at(-1),{station:label,stationTime:secs(time)});
 }
 return {number:ident[1],category:ident[2]||'',name,start:lines[start].replace(/^Старт\s*/u,''),stages,penalties,total,penaltyTotal,journal};
}
async function extract(file){
 const doc=await pdf.getDocument({data:new Uint8Array(await file.arrayBuffer()),isEvalSupported:false}).promise;
 try{
  const pages=[];
  for(let n=1;n<=doc.numPages;n++){
   const text=await (await doc.getPage(n)).getTextContent();
   const rows=[];
   for(const node of text.items){
    if(!node.str?.trim())continue;
    const [, , , ,x,y]=node.transform;
    let row=rows.find(r=>Math.abs(r.y-y)<2);
    if(!row){row={y,parts:[]};rows.push(row);}
    row.parts.push({x,text:node.str.trim()});
   }
   pages.push(rows.sort((a,b)=>b.y-a.y).map(r=>r.parts.sort((a,b)=>a.x-b.x).map(p=>p.text).join(' ').replace(/\s+/g,' ')));
  }
  if(pages.length===1)return [{file,lines:pages[0]}];
  // Keep a single sheet with continuation pages intact.
  if(pages.filter(lines=>lines.some(l=>/^(№|Старт\s+\d)/u.test(l))).length===1 &&
     pages.slice(1).every(lines=>lines.some(l=>/^(Бег |Штраф |ОБЩЕЕ ВРЕМЯ |Журнал)/u.test(l))))
    return [{file,lines:pages.flat()}];
  const {PDFDocument}=await import('./pdf-lib-1.17.1.mjs');
  const source=await PDFDocument.load(await file.arrayBuffer());
  const parts=[];
  for(const [i,lines] of pages.entries()){
   // The original filename belongs to the whole bundle, not any one team.
   const name='protocol-page-'+(i+1)+'.pdf';
   try{
    const part=await PDFDocument.create();
    const [page]=await part.copyPages(source,[i]);
    part.addPage(page);
    parts.push({file:new File([await part.save()],name,{type:'application/pdf'}),lines});
   }catch(e){failed.push(name+' — '+e.message);}
  }
  return parts;
 }finally{await doc.destroy();}
}
const apiUrl='/api/admin/race-protocols/'+encodeURIComponent(eventId);
const fileUrl=regId=>'/api/admin/race-protocol-file/'+encodeURIComponent(eventId)+'/'+encodeURIComponent(regId);
let error='';
let saving=false;

async function request(method,body,url=apiUrl){
 const response=await fetch(url,{method,headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined});
 const data=await response.json();
 if(!response.ok)throw Error(data.error||'Не удалось выполнить запрос');
 return data;
}
const participantLabel=c=>[c.number&&('№'+c.number),c.name,c.category,c.names?.join(', ')||c.team].filter(Boolean).join(' · ');
const labelOf=m=>m.candidate.members?(m.sameWave?"Номер и время захода совпали":"Проверьте номер и время захода"):m.sameNumber&&m.nameMatches?'Номер и ФИО совпали':m.sameNumber&&m.possibleTypo?'Номер совпал · возможна опечатка':m.sameNumber?'Номер совпал · проверьте ФИО':m.nameMatches?'ФИО совпали · номер отличается или ещё не выдан':'Возможна опечатка в ФИО';

let progress='';
function batchPlan(){
 const plans=planBatch(records,candidates,saved);
 for(const [i,r] of records.entries()){
  const m=plans[i];
  r.ready=!m.reason;
  if(!r.confirmed)r.roundingGap=m.roundingGap;
  r.team=r.confirmed?candidates.find(c=>c.members?.includes(r.regId))?.name:m.candidate?.name;
  const personal=candidates.some(c=>!c.members&&c.id===r.regId);
  r.reason=personal&&!r.error?'Индивидуально · проверить':m.reason;
  if(r.ready)r.regId=m.candidate.id;
  else if(!r.manual&&!r.confirmed&&!r.edits&&!r.error&&candidates.some(c=>c.members&&c.id===r.regId))r.regId='';
 }
 return records.filter(r=>r.ready);
}
function queueLabel(r){
 const label=r.confirmed?'Привязан':r.ready?'Готов к привязке':r.reason;
 return r.roundingGap?label+' · Итог PDF выше суммы на '+r.roundingGap+' сек.':label;
}
function renderQueue(){
 const ready=batchPlan();
 $('choose').disabled=!event||busy||saving;
 $('batch').hidden=!records.length||!candidates.some(c=>c.members);
 $('bind-all').disabled=busy||saving||!ready.length;
 $('bind-all').textContent=ready.length?'Привязать все ('+ready.length+')':'Привязать все';
 $('bind-all').hidden=!ready.length&&!saving;
 const review=records.filter(r=>!r.confirmed&&!r.ready).length+failed.length;
 const hint=!ready.length&&review?' Причины указаны под названиями.':'';
 $('batch-status').textContent=progress||('Привязано: '+records.filter(r=>r.confirmed).length+' · Проверить: '+review+hint);
 $('detail').inert=saving||busy;
 $('queue-status').textContent=busy?'Читаю PDF…':count?('Файлов: '+count+' · Протоколов: '+records.length):'Очередь пуста';
 $('queue').innerHTML=records.map((r,i)=>'<button type="button" class="file" data-i="'+i+'" aria-current="'+(r===selected)+'"><b>№'+esc(fileNumber(r.files[0]?.name)||r.protocol.number)+' · '+esc(r.team||r.protocol.name)+'</b><small>'+esc(queueLabel(r))+'</small></button>').join('')+failed.map(f=>'<p class="error"><small>'+esc(f)+'</small></p>').join('');
 $('saved').innerHTML='<label for="saved-protocol"><b>Привязанные протоколы</b></label><select id="saved-protocol" '+(!saved.length||saving?'disabled':'')+'><option value="">'+(saved.length?'Выберите протокол':'Пока нет')+'</option>'+saved.map((row,i)=>{
  const candidate=candidates.find(c=>c.id===row.reg_id||c.members?.includes(row.reg_id));
  const active=selected?.confirmed&&selected.regId===row.reg_id;
  return '<option value="'+i+'"'+(active?' selected':'')+'>'+esc((i+1)+'. №'+row.protocol.number+' · '+(candidate?.name||row.protocol.name))+'</option>';
 }).join('')+'</select>';
}
function showCandidates(r,matches){
 const holder=$('candidate-list');
 if(!holder)return;
 const q=$('candidate-query').value.toLocaleLowerCase('ru').replace(/ё/g,'е').trim();
 const items=q?candidates.filter(c=>(participantLabel(c)+" "+c.id).toLocaleLowerCase('ru').replace(/ё/g,'е').includes(q)).slice(0,30):matches.slice(0,10).map(m=>m.candidate);
 const current=candidates.find(c=>c.id===r.regId);
 if(current&&!items.some(c=>c.id===current.id))items.unshift(current);
 holder.innerHTML=items.map(c=>{
  const match=matches.find(m=>m.candidate.id===c.id);
  return '<label class="choice"><input type="radio" name="candidate" value="'+esc(c.id)+'" '+(r.regId===c.id?'checked ':'')+(saving?'disabled ':'')+'> <b>'+esc(participantLabel(c))+'</b>'+(match?' <small>'+esc(labelOf(match))+'</small>':'')+'</label>';
 }).join('')||(q?'<p class="muted">По запросу заявки не найдены.</p>':'');
}
function stageTime(text){
 const value=text.trim();
 if(!value)return null;
 if(!/^(?:\d{1,4}:[0-5]\d|\d{1,2}:[0-5]\d:[0-5]\d)$/.test(value)||secs(value)>86400)return NaN;
 return secs(value);
}
function editedStages(r){
 return Array.from({length:8},(_,index)=>{
  const stage=r.protocol.stages[index];
  const edit=r.edits?.[index]||{};
  return {
   run:edit.run===undefined?stage?.run??null:stageTime(edit.run),
   station:(edit.station??stage?.station??'').trim(),
   stationTime:edit.stationTime===undefined?stage?.stationTime??null:stageTime(edit.stationTime)
  };
 });
}
function stageEditor(r,candidate){
 const input=(i,key,label,value,max)=>`<label>${label}<input type="text" data-stage="${i}" data-field="${key}" value="${esc(value)}" maxlength="${max}" ${key==='station'?'':'placeholder="мм:сс"'} ${saving?'disabled':''}></label>`;
 return `<section class="stage-editor"><h3>Редактирование этапов</h3>
  <p class="muted" id="run-distance">${runDistance(candidate)}</p>
  <p class="muted">Укажите время в формате 3:59 или 1:02:30. Пустое поле оставляет этап без времени.</p>
  ${Array.from({length:8},(_,i)=>{
   const stage=r.protocol.stages[i], edit=r.edits?.[i]||{};
   const time=key=>edit[key]??(stage?.[key]==null?'':duration(stage[key]));
   return `<fieldset><legend>Этап ${i+1}</legend>
    ${input(i,'run','Время бега',time('run'),8)}
    ${input(i,'station','Название станции',edit.station??stage?.station??'',120)}
    ${input(i,'stationTime','Время станции',time('stationTime'),8)}</fieldset>`;
  }).join('')}</section>`;
}
function runDistance(candidate){
 if(!candidate)return 'Дистанция определяется после выбора заявки.';
 return candidate.runMeters===500?'First Start · бег по 500 м на этап':'Бег по 1 км на этап';
}
function stageSummary(p,stages){
 const completed=stages.filter(s=>Number.isFinite(s.run)&&Number.isFinite(s.stationTime)).length;
 const elapsed=stages.reduce((n,s)=>n+(s.run||0)+(s.stationTime||0),0);
 const calc=elapsed+(p.penaltyTotal??p.penalties.reduce((n,x)=>n+(x.time??0),0));
 return {completed,calc};
}
function render(){
 renderQueue();
 if(!selected){
  $('detail').innerHTML='<p class="muted">'+esc(error||(event?'Выберите PDF для проверки.':'Загрузка заявок…'))+'</p>';
  return;
 }
 const r=selected,p=r.protocol, matches=suggestMatches(p,candidates,r.files[0]?.name);
 const stages=r.confirmed?p.stages:editedStages(r);
 const {completed,calc}=stageSummary(p,stages);
 const duplicate=records.some(other=>other!==r&&other.protocol.number===p.number);
 const agreed=matches.length&&!matches[0].candidate.members&&matches[0].rank===0&&matches.filter(m=>m.rank===0).length===1;
 const candidate=candidates.find(c=>c.id===r.regId||c.members?.includes(r.regId));
 const canSaveTime=candidate?.paid&&p.total>0&&p.total<86400;
 const status=r.confirmed?(r.timeSaved?'Протокол и время сохранены':'Привязан'):r.ready?'Номер и заход совпали':matches.some(m=>m.candidate.members)?'Проверить вручную':agreed?'Номер и ФИО совпали':matches.length?'Проверьте варианты':'Совпадений не найдено';
 $('detail').innerHTML='<div class="head"><div><h2>№'+esc(fileNumber(r.files[0]?.name)||p.number)+' · '+esc(r.team||p.name)+'</h2><small>'+esc([p.category,p.journal&&('Журнал '+p.journal)].filter(Boolean).join(' · '))+'</small></div><span class="tag '+(r.confirmed?'ok':'')+'">'+status+'</span></div>'+
 '<div class="match"><h3>Привязка к заявке</h3><span class="muted">В PDF:</span> №'+esc(p.number)+' · '+esc(p.name)+
 (r.confirmed?'<p><span class="muted">На сайте:</span> '+esc(candidate?participantLabel(candidate):'Сохранённая заявка')+'</p>':
 '<p class="muted">'+(r.ready?'Команда найдена по номеру и времени захода.':matches.length?'Проверьте номер и время старта или найдите заявку вручную.':'Совпадений не найдено. Проверьте номер и ФИО или найдите заявку вручную.')+'</p>'+
 '<label for="candidate-query" class="sr">Найти заявку</label><input id="candidate-query" type="search" placeholder="Команда, ФИО или номер"><div id="candidate-list"></div>')+'</div>'+
 '<div class="stats"><div><small>Старт</small><b>'+esc(p.start)+'</b></div><div><small>Итог из PDF</small><b>'+duration(p.total)+'</b></div><div><small>Сумма со штрафом</small><b id="stage-sum">'+duration(calc)+'</b></div><div><small>Заполнено этапов</small><b id="stage-completed">'+completed+' из 8</b></div></div>'+
 '<div class="notice" id="stage-notice" hidden></div>'+
 (r.confirmed?'<table class="table"><thead><tr><th>Этап</th><th>Бег</th><th>Станция</th><th>Время</th></tr></thead><tbody>'+Array.from({length:8},(_,i)=>{
 const stage=p.stages[i];return '<tr><td>'+(i+1)+'</td><td class="num">'+duration(stage?.run)+'</td><td>'+esc(stage?.station||'—')+'</td><td class="num">'+duration(stage?.stationTime)+'</td></tr>';
 }).join('')+'</tbody></table>':stageEditor(r,candidate))+
 '<div class="penalty"><h3>Штрафы</h3><p class="muted">'+(p.penalties.length?p.penalties.map(x=>esc(x.label)+' · +'+duration(x.time)).join('<br>'):p.penaltyTotal?'Общий штраф: +'+duration(p.penaltyTotal):'В файле не указаны')+'</p></div>'+
 (!r.confirmed?'<label class="choice"><input type="checkbox" id="save-official-time" '+(!canSaveTime||saving?'disabled ':'')+(canSaveTime&&r.saveTime?'checked':'')+'> Сохранить итог из PDF как официальный результат</label><p class="muted tiny">Нужны оплаченная заявка и заполненное итоговое время. Публикация заходов не требуется.</p>':'')+
 '<div class="actions"><div>'+(r.files.length?r.files.map((file,i)=>'<button type="button" data-pdf="'+i+'">PDF'+(r.files.length>1?' '+(i+1):'')+'</button>').join(''):'<a class="button" href="'+fileUrl(r.regId)+'">Скачать PDF</a>')+'</div>'+
 (r.confirmed?'<button type="button" id="delete-protocol" '+(saving?'disabled':'')+'>Удалить протокол</button>':'<button class="primary" id="confirm" '+(!r.regId||saving?'disabled':'')+'>'+(saving?'Сохраняю…':'Подтвердить привязку')+'</button>')+
 '</div><p class="muted"><small>Время также можно внести вручную в разделе «Результаты».</small></p><p class="error" id="record-error" role="status">'+esc(r.error||'')+'</p>';
 const updateSummary=stages=>{
  const {completed,calc}=stageSummary(p,stages);
  const mismatch=p.total!==null&&p.total!==calc;
  $('stage-sum').textContent=duration(calc);
  $('stage-completed').textContent=completed+' из 8';
  const notice=$('stage-notice');
  notice.textContent=(r.roundingGap&&!r.edits?'Итог PDF выше суммы этапов со штрафами на '+r.roundingGap+' сек. Это допустимо при округлении. Время из PDF сохранится без изменений. ':mismatch?'Разница с итогом PDF: '+Math.abs(p.total-calc)+' сек. ':'')+
    (completed!==8?'Протокол неполный. ':'')+(duplicate?'В очереди есть другой протокол на этот номер.':'');
  notice.hidden=!notice.textContent;
 };
 updateSummary(stages);
 if(!r.confirmed){
  $('detail').querySelector('.stage-editor').oninput=e=>{
   const {stage,field}=e.target.dataset;
   if(stage===undefined)return;
   const edits=r.edits??={};
   (edits[stage]??={})[field]=e.target.value;
   e.target.removeAttribute('aria-invalid');
   updateSummary(editedStages(r));renderQueue();
  };
  showCandidates(r,matches);
  $('candidate-query').oninput=()=>showCandidates(r,matches);
  $('candidate-list').onchange=e=>{
   r.manual=true;r.regId=e.target.value;renderQueue();
   r.saveTime=false;
   $('run-distance').textContent=runDistance(candidates.find(c=>c.id===r.regId));
   const checkbox=$('save-official-time');
   checkbox.checked=false;
   checkbox.disabled=saving||!candidates.find(c=>c.id===r.regId)?.paid||!(p.total>0&&p.total<86400);
   $('confirm').disabled=saving||!r.regId;
  };
  $('save-official-time').onchange=e=>{r.manual=true;r.saveTime=e.target.checked;renderQueue();};
  $('confirm').onclick=()=>confirmRecord(r);
 }
 if(r.confirmed)$('delete-protocol').onclick=()=>deleteRecord(r);
 $('detail').querySelectorAll('[data-pdf]').forEach(button=>button.onclick=()=>preview(r.files[Number(button.dataset.pdf)]));
}
function readPdf(file){
 return new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>resolve(String(reader.result).split(',')[1]);
  reader.onerror=()=>reject(Error('Не удалось прочитать файл'));
  reader.readAsDataURL(file);
 });
}
async function confirmRecord(r){
 if(saving||r.confirmed||!r.regId)return;
 const stages=editedStages(r);
 const invalid=stages.findIndex(stage=>Number.isNaN(stage.run)||Number.isNaN(stage.stationTime));
 if(invalid!==-1){
  const field=Number.isNaN(stages[invalid].run)?'run':'stationTime';
  const input=$('detail').querySelector(`[data-stage="${invalid}"][data-field="${field}"]`);
  $('record-error').textContent=`Проверьте время в этапе ${invalid+1}. Формат — 3:59 или 1:02:30.`;
  input.setAttribute('aria-invalid','true');
  input.focus();
  return;
 }
 const protocol=r.edits?{...r.protocol,stages}:r.protocol;
 saving=true;r.error='';render();
 try{await saveRecord(r,protocol,false);}
 catch(e){r.error=e.message;}
 finally{saving=false;render();}
}
async function saveRecord(r,protocol,batch){
 const file=r.files[0];
 const result=await request('POST',{regId:r.regId,protocol,filename:file.name,pdf:await readPdf(file),saveTime:!batch&&!!r.saveTime,batch});
 if(!saved.some(row=>row.reg_id===r.regId))saved.push(result.saved);
 r.protocol=result.saved.protocol;
 r.confirmed=true;
 r.timeSaved=!!result.score;
 if(result.score)onScore?.(result.score);
}
$('bind-all').onclick=async()=>{
 if(saving||busy)return;
 const ready=batchPlan();
 if(!ready.length)return;
 saving=true;
 try{
  render();
  for(const [i,r] of ready.entries()){
   progress='Привязываю '+(i+1)+' из '+ready.length+'…';
   $('batch-status').textContent=progress;
   try{await saveRecord(r,r.protocol,true);}
   catch(e){r.error=e.message;}
  }
  selected=records.find(r=>!r.confirmed)||ready[0];
 }finally{progress='';saving=false;render();}
};
async function deleteRecord(r){
 const row=saved.find(item=>item.reg_id===r.regId);
 if(saving||!row||!window.confirm('Удалить протокол №'+row.protocol.number+' и его PDF? Итоговое время сохранится.'))return;
 saving=true;r.error='';render();
 try{
  await request('DELETE',undefined,apiUrl+'/'+encodeURIComponent(row.reg_id)+'?'+new URLSearchParams({revision:row.revision}));
  saved=saved.filter(item=>item!==row);
  const index=records.findIndex(item=>item.confirmed&&item.regId===r.regId);
  if(index!==-1)records.splice(index,1);
  if(selected===r)selected=null;
 }catch(e){r.error=e.message;}
 finally{saving=false;render();}
}
async function importFiles(files){
 if(!event||busy||saving)return;
 busy=true;render();
 for(const source of files){
  count++;
  try{
   if(source.size>32*1024*1024)throw Error('Файл больше 32 МБ.');
   for(const {file,lines} of await extract(source)){
    try{
     if(file.size>512*1024)throw Error('Файл больше 512 КБ.');
     const protocol=parseLines(lines);
     if(protocol.stages.length>8)throw Error('В протоколе больше восьми этапов.');
     const matches=suggestMatches(protocol,candidates,file.name);
     const teamSheet=matches.some(m=>m.candidate.members&&m.sameWave);
     const key=JSON.stringify([fileNumber(file.name)||protocol.number,teamSheet?{...protocol,name:''}:protocol]);
     const existing=records.find(item=>item.key===key);
     if(existing){existing.files.push(file);selected=existing;continue;}
     const exact=matches.filter(m=>m.rank===0);
     selected={protocol,key,files:[file],confirmed:false,regId:exact.length===1&&!exact[0].candidate.members?exact[0].candidate.id:''};
     records.push(selected);
    }catch(e){failed.push(file.name+' — '+e.message);}
   }
  }catch(e){failed.push(source.name+' — '+e.message);}
 }
 busy=false;render();
}
$('choose').onclick=()=>$('files').click();
$('files').onchange=e=>{importFiles([...e.target.files]);e.target.value='';};
$('queue').onclick=e=>{const b=e.target.closest('[data-i]');if(b){selected=records[Number(b.dataset.i)];render();}};
$('saved').onchange=e=>{
 const row=e.target.value===''?null:saved[Number(e.target.value)];
 selected=row?{protocol:row.protocol,files:[],confirmed:true,regId:row.reg_id}:null;
 render();
 $('saved-protocol').focus();
};
for(const name of ['dragenter','dragover'])$('drop').addEventListener(name,e=>{e.preventDefault();$('drop').classList.add('over');});
for(const name of ['dragleave','drop'])$('drop').addEventListener(name,e=>{e.preventDefault();$('drop').classList.remove('over');});
$('drop').addEventListener('drop',e=>importFiles([...e.dataTransfer.files]));
try{
 if(!/^[A-Za-z0-9_-]{1,100}$/.test(eventId))throw Error('Откройте импорт из раздела «Результаты» нужного старта.');
 const data=await request('GET');
 event=data.event;candidates=data.candidates;saved=data.saved;
 $('event-title').textContent=event;
 $('choose').disabled=false;$('files').disabled=false;
}catch(e){error=e.message;$('event-title').textContent='Раздел организатора';}
render();
}

const standalone=document.querySelector('[data-protocol-standalone]');
if(standalone)mountProtocolImport(standalone,new URL(location.href).searchParams.get('event')||'');
