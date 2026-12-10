'use strict';

const financeStates = {
  inactive: 'Закрыта / вне состава', paid: 'Оплачена', unpaid: 'Ожидает оплаты', part_paid: 'Частично оплачена',
  waiver: 'Бесплатный допуск', review: 'Ожидает решения о возврате', no_refund: 'Без возврата',
  part_refund: 'Частичный возврат', full_refund: 'Полный возврат', check: 'Требуется ручная сверка'
};
const financeKinds = {
  opening: 'Начальный остаток', payment: 'Получение оплаты', supplement: 'Доплата', refund_full: 'Полный возврат',
  refund_partial: 'Частичный возврат', no_refund: 'Без возврата', waiver: 'Бесплатный допуск',
  correction: 'Корректировка', transfer: 'Перенос оплаты'
};
const financeMethods = { cash:'Наличные', transfer:'Перевод', card:'Карта', other:'Другой' };
const financeFilters = [
  ['','Все'],['paid','Оплаченные'],['unpaid','Неоплаченные'],['part_paid','Частично оплаченные'],
  ['waiver','Бесплатный допуск'],['cancelledPaid','Отменённые оплаченные'],['review','Ожидают решения'],
  ['no_refund','Без возврата'],['part_refund','Частичный возврат'],['full_refund','Полный возврат'],['check','На сверку']
];
const financeMetrics = [
  ['assessed','Начислено действующим'],['received','Фактически получено'],['waiverTotal','Бесплатные допуски'],
  ['debt','Задолженность действующих'],['cancelledPaid','Оплаченные отменённые'],['review','Ожидает решения'],
  ['refunded','Фактически возвращено'],['retained','Отменённые без возврата'],['revenue','Итоговая выручка']
];
const financeActions = {
  receive:'Принять оплату', defer:'Принять решение позже', no_refund:'Без возврата средств',
  full:'Полный возврат остатка', partial:'Частичный возврат', correct:'Корректировка', reconcile:'Завершить сверку'
};
const financeHeaders = ['ФИО','Команда','Категория','Регистрация','Финансовый статус','Начислено','Льгота','Получено','Возвращено','Остаток','Долг','Последняя операция'];
const financeDate = at => at ? new Date(at).toLocaleString('ru-RU',{timeZone:'Asia/Irkutsk',dateStyle:'short',timeStyle:'short'}) : '—';
const financeDiv = (ev,row) => ev.divisions.find(d=>d.id===row.div)?.name || row.div;
const financeRowValues = (ev,r) => [r.name,r.team,financeDiv(ev,r),REG_ST[r.status]||r.status,financeStates[r.state],
  r.assessment,r.benefit,r.paid,r.refunded,r.balance,r.debt,r.last ? financeKinds[r.last.kind]+' · '+financeDate(r.last.created_at) : '—'];

function financeState(ev) {
  if(adm.finance?.event!==ev.id)adm.finance={event:ev.id,data:null,error:'',loading:false,filter:'',query:'',open:'',cancel:false,busy:false};
  return adm.finance;
}

async function loadFinance(ev) {
  const state=financeState(ev);
  if(state.loading)return;
  state.loading=true;state.error='';
  try { state.data=await api('GET','/api/admin/finance/'+encodeURIComponent(ev.id)); }
  catch(error) { state.error=error.message; }
  finally {
    state.loading=false;
    if(S.route==='adminPeople'&&adm.ptab==='finance'&&curEv()?.id===ev.id)render();
  }
}

function financeEntry(ev,state,r) {
  const cancel=state.cancel&&!r.cancelled;
  let actions=[];
  if(cancel)actions=r.balance>0&&!r.check?['defer','no_refund','full','partial']:['defer'];
  else if(r.check)actions=['reconcile'];
  else{
    if(r.debt>0)actions.push('receive');
    if(r.cancelled&&r.balance>0)actions.push('full','partial','no_refund');
    actions.push('correct');
  }
  const history=state.data.operations.filter(op=>op.reg_id===r.id);
  return `<section class="card stack" id="financeEntry">
    <div class="row wrap"><b class="sp">${cancel?'Отмена регистрации':'Финансовая карточка'} · ${esc(r.name)}</b><button class="btn sm ghost" data-finance-close>Закрыть</button></div>
    <div class="muted small">${esc(ev.name)} · ${esc(financeDiv(ev,r))}${r.team?' · '+esc(r.team):''}</div>
    <dl class="kv small"><dt>Взнос</dt><dd>${fmtRub(r.assessment)}</dd><dt>Фактически получено</dt><dd>${fmtRub(r.paid)}</dd>
    <dt>Возвращено</dt><dd>${fmtRub(r.refunded)}</dd><dt>Остаток</dt><dd>${fmtRub(r.balance)}</dd>
    ${r.transferred?`<dt>Переносы</dt><dd>${fmtRub(r.transferred)}</dd>`:''}
    ${r.waiver?`<dt>Бесплатный допуск</dt><dd>${esc(r.waiver)}</dd>`:''}</dl>
    ${cancel||!state.viewOnly?`<div class="panel stack" style="margin:0">
      <label class="f">Действие<select class="inp" id="financeAction">${actions.map(a=>`<option value="${a}">${financeActions[a]}</option>`).join('')}</select></label>
      <label class="f" id="financeAmountLabel" hidden>Сумма, ₽<input class="inp mono" id="financeAmount" type="number" step="1" inputmode="numeric"></label>
      <label class="f" id="financeMethodLabel" hidden>Способ<select class="inp" id="financeMethod">${Object.entries(financeMethods).map(([m,title])=>`<option value="${m}">${title}</option>`).join('')}</select></label>
      <label class="f" id="financeCommentLabel">Комментарий организатора<textarea class="inp" id="financeComment" rows="2" maxlength="1000"></textarea></label>
      <label class="check" id="financeDeliveredLabel" hidden><input type="checkbox" id="financeDelivered"><span>Деньги фактически выданы</span></label>
      <div class="muted small" id="financePreview" role="status"></div>
      <div class="row wrap"><button class="btn sm" data-finance-save>${cancel?'Подтвердить отмену':'Записать операцию'}</button></div>
    </div>`:`<div class="row wrap"><button class="btn sm" data-finance-operation="${esc(r.id)}">Финансовая операция</button></div>`}
    <b>Журнал операций</b>
    ${history.length ? history.map(op=>`<div class="arow"><div class="sp"><b>${esc(financeKinds[op.kind])}</b><div class="muted tiny">${esc(financeDate(op.created_at))} · ${esc(op.actor_name)}${op.method?' · '+esc(financeMethods[op.method]||op.method):''}</div>
      ${op.comment?`<div class="small">${esc(op.comment)}</div>`:''}
      ${op.peer_reg_id?`<div class="muted tiny">Связанная заявка · ${esc(op.peer_reg_id)}</div>`:''}</div><span class="mono small">${fmtRub(op.delta||op.amount)}</span></div>`).join(''):'<div class="muted small">Записей пока нет.</div>'}</section>`;
}

function financeScreen(ev) {
  const state=financeState(ev);
  if(state.error)return `<div class="card stack"><div>${esc(state.error)}</div><button class="btn sm" data-finance-reload>Повторить</button></div>`;
  if(!state.data)return '<div class="card muted" role="status">Загружаем финансы…</div>';
  const {rows,totals}=state.data, selected=rows.find(r=>r.id===state.open);
  const cells=financeHeaders.map(h=>`<th scope="col">${h}</th>`).join('');
  return `<div class="stack">
    <div class="finance-metrics">${financeMetrics.map(([key,title])=>`<div class="card"><div class="muted small">${title}</div><b class="mono">${key==='waiverTotal'?totals.waiverCount+' · ':''}${key==='cancelledPaid'?totals[key]:fmtRub(totals[key])}</b></div>`).join('')}</div>
    ${selected?financeEntry(ev,state,selected):''}
    <div class="card stack">
      <div class="row wrap"><b class="sp">Финансы участников</b><button class="btn sm ghost" data-finance-export>Скачать Excel</button></div>
      <div class="finance-tools"><input class="inp" type="search" id="financeSearch" aria-label="Поиск по ФИО, команде и категории" placeholder="Поиск по ФИО, команде и категории" value="${esc(state.query)}">
      <select class="inp" id="financeFilter" aria-label="Финансовый статус">${financeFilters.map(([k,title])=>`<option value="${k}" ${k===state.filter?'selected':''}>${title}</option>`).join('')}</select></div>
      <div class="muted small" id="financeCount" role="status"></div>
      <div class="finance-table"><table><thead><tr>${cells}<th scope="col">Действия</th></tr></thead><tbody>${rows.map(r=>{
        const values=financeRowValues(ev,r), hay=[r.name,r.team,financeDiv(ev,r),r.id].join(' ').toLocaleLowerCase('ru').replace(/ё/g,'е');
        return `<tr data-finance-row data-search="${esc(hay)}" data-state="${r.state}" data-cancelled-paid="${r.cancelled&&(r.paid>0||r.balance+r.refunded>0)}" data-waiver="${!!r.waiver}">
          ${values.map((v,i)=>`<td data-label="${financeHeaders[i]}">${i>=5&&i<=10?fmtRub(v):esc(v)}</td>`).join('')}
          <td class="finance-row-actions"><button class="btn sm ghost" data-finance-open="${esc(r.id)}">История</button>
          ${!r.cancelled?`<button class="btn sm ghost" data-finance-cancel="${esc(r.id)}">Отменить заявку</button>`:''}</td></tr>`;
      }).join('')}</tbody></table></div></div></div>`;
}

function filterFinance() {
  const search=document.getElementById('financeSearch'), filter=document.getElementById('financeFilter');
  if(!search||!filter)return;
  const state=financeState(curEv());
  state.query=search.value;state.filter=filter.value;
  const terms=state.query.toLocaleLowerCase('ru').replace(/ё/g,'е').trim().split(/\s+/);
  let count=0;
  for(const row of document.querySelectorAll('[data-finance-row]')){
    const d=row.dataset, kind=state.filter;
    const matches=!kind||(kind==='cancelledPaid'?d.cancelledPaid==='true':kind==='waiver'?d.waiver==='true':d.state===kind);
    row.hidden=!matches||!terms.every(term=>d.search.includes(term));
    if(!row.hidden)count++;
  }
  document.getElementById('financeCount').textContent=count?'Найдено: '+count:'Заявок по фильтру нет';
}

function previewFinanceOperation() {
  const control=document.getElementById('financeAction');
  if(!control)return;
  const state=financeState(curEv()), r=state.data?.rows.find(row=>row.id===state.open);
  if(!r)return;
  const action=control.value, amountField=document.getElementById('financeAmount');
  const refund=['full','partial'].includes(action);
  document.getElementById('financeAmountLabel').hidden=!['receive','partial','correct','reconcile'].includes(action);
  document.getElementById('financeMethodLabel').hidden=!(refund||action==='receive');
  document.getElementById('financeCommentLabel').hidden=action==='defer';
  document.getElementById('financeDeliveredLabel').hidden=!refund;
  amountField.min=action==='correct'?-r.balance:action==='reconcile'?0:1;
  amountField.max=action==='receive'?r.debt:action==='partial'?r.balance-1:10000000;
  const entered=Number(amountField.value||0), returned=action==='full'?r.balance:action==='partial'?entered:0;
  const rest=action==='reconcile'?entered:action==='receive'||action==='correct'?r.balance+entered:r.balance-returned;
  document.getElementById('financePreview').textContent=(refund?'К возврату '+fmtRub(returned)+' · ':'')+'Остаток после операции '+fmtRub(rest);
}

function openFinanceEntry(id,{cancel=false,viewOnly=false}={}) {
  const ev=curEv();
  if(!ev)return;
  const state=financeState(ev);
  state.open=id;state.cancel=cancel;state.viewOnly=viewOnly;state.requestId=crypto.randomUUID();
  adm.ptab='finance';render();
  requestAnimationFrame(()=>document.getElementById('financeEntry')?.scrollIntoView({block:'start'}));
}

async function saveFinance(ev,button) {
  const state=financeState(ev);
  if(state.busy)return;
  const action=document.getElementById('financeAction').value;
  const amount=document.getElementById('financeAmount').value;
  const comment=document.getElementById('financeComment').value.trim();
  const delivered=document.getElementById('financeDelivered').checked;
  const expectedBalance=state.data.rows.find(row=>row.id===state.open).balance;
  if(!['receive','defer'].includes(action)&&!comment)return toast('Добавьте комментарий организатора');
  if(['receive','partial','correct','reconcile'].includes(action)&&amount==='')return toast('Укажите сумму в рублях');
  if(['full','partial'].includes(action)&&!delivered)return toast('Подтвердите фактическую выдачу денег');
  state.busy=true;button.disabled=true;
  try{
    const {order}=await api('POST','/api/admin/finance/'+encodeURIComponent(ev.id)+'/'+encodeURIComponent(state.open),
      {action,amount,comment,method:document.getElementById('financeMethod').value,delivered,cancel:state.cancel,requestId:state.requestId,expectedBalance});
    const i=ADM.REGS.findIndex(reg=>reg.id===order.id);
    if(i>=0)ADM.REGS[i]={...ADM.REGS[i],...order};
    state.cancel=false;state.viewOnly=true;state.requestId=crypto.randomUUID();
    await loadFinance(ev);
    toast('Изменения сохранены');
  }catch(error){ toast(error.message); }
  finally { state.busy=false;button.disabled=false; }
}

function financeClick(button,ds) {
  if(ds.financeOpen){openFinanceEntry(ds.financeOpen,{viewOnly:true});return true;}
  if(ds.financeOperation){openFinanceEntry(ds.financeOperation);return true;}
  if(ds.financeCancel){openFinanceEntry(ds.financeCancel,{cancel:true});return true;}
  if(ds.financeClose!==undefined){ financeState(curEv()).open='';render();return true; }
  if(ds.financeReload!==undefined){loadFinance(curEv());return true;}
  if(ds.financeSave!==undefined){saveFinance(curEv(),button);return true;}
  if(ds.financeExport!==undefined){
    const ev=curEv(),data=financeState(ev).data;
    const regs=[['Заявка',...financeHeaders],...data.rows.map(r=>[r.id,...financeRowValues(ev,r)])];
    const ops=[['Операция','Заявка','ФИО','Категория','Команда','Тип','Сумма','Движение','Способ','Дата (Иркутск)','Ответственный','ID ответственного','Комментарий','Исходная операция','Связанная заявка'],
      ...data.operations.map(o=>[o.id,o.reg_id,o.athlete,o.category,o.team||'',financeKinds[o.kind],o.amount,o.delta,financeMethods[o.method]||'',financeDate(o.created_at),o.actor_name,o.actor_id||'',o.comment,o.source_id||'',o.peer_reg_id||''])];
    const totals=[['Показатель','Значение'],...financeMetrics.map(([k,title])=>[title,data.totals[k]]),['Количество бесплатных допусков',data.totals.waiverCount]];
    downloadXlsx('finance-'+ev.id+'.xlsx',[{name:'Итоги',rows:totals},{name:'Заявки',rows:regs},{name:'Журнал',rows:ops}]);
    return true;
  }
  return false;
}

document.addEventListener('input',e=>{
  if(e.target.id==='financeSearch')filterFinance();
  if(e.target.id==='financeAmount')previewFinanceOperation();
});
document.addEventListener('change',e=>{
  if(e.target.id==='financeFilter')filterFinance();
  if(e.target.id==='financeAction')previewFinanceOperation();
});
