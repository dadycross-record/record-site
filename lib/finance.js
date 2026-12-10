'use strict';

const { randomUUID, createHash } = require('node:crypto');
const ACTIVE = new Set(['new', 'paid']);
const CASH_IN = new Set(['opening', 'payment', 'supplement']);
const REFUNDS = new Set(['refund_full', 'refund_partial']);
const METHODS = new Set(['cash', 'transfer', 'card', 'other']);
const name = r => [r.person?.last, r.person?.first].filter(Boolean).join(' ');
const amount = r => Number(r.paid || 0);

class FinanceError extends Error {
  constructor(message) { super(message); this.status=400; }
}
const validation = message => new FinanceError(message);

async function append(q, reg, kind, sum, signed, actor, options = {}) {
  const { id = randomUUID(), method = null, comment = '', source = null, peer = null, hash = null } = options;
  const { rows } = await q(`insert into financial_operations
    (id,event_id,reg_id,athlete,category,team,kind,amount,delta,method,actor_id,actor_name,comment,source_id,peer_reg_id,request_hash)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning *`,
  [id, reg.event_id, reg.id, name(reg), reg.category || reg.div_id, reg.team, kind, sum, signed, method,
    actor?.id == null ? null : String(actor.id), name({ person: actor?.profile }) || actor?.staffName || actor?.email || 'Система',
    comment, source, peer, hash]);
  return rows[0];
}

async function lockRegistration(q, id) {
  return (await q(`select r.*, coalesce((select d->>'name' from content c
    cross join lateral jsonb_array_elements(c.data->'EVENTS') e
    cross join lateral jsonb_array_elements(e->'divisions') d
    where c.id=1 and e->>'id'=r.event_id and d->>'id'=r.div_id limit 1),r.div_id) as category
    from registrations r where r.id=$1 for update of r`, [id])).rows[0];
}

async function setBalance(q, reg, balance) {
  const status = ACTIVE.has(reg.status) ? (reg.waiver || balance >= reg.due ? 'paid' : 'new') : reg.status;
  return (await q('update registrations set paid=$2,status=$3 where id=$1 returning *', [reg.id, balance, status])).rows[0];
}

async function sourceFor(q, reg) {
  return (await q(`select id from financial_operations
    where reg_id=$1 and delta>0 order by created_at desc,id desc limit 1`, [reg.id])).rows[0]?.id || null;
}

async function receive(q, reg, sum, actor, options) {
  if (!ACTIVE.has(reg.status) || reg.waiver) throw validation('Оплату можно принять только по действующей заявке без бесплатного допуска');
  if (!Number.isInteger(sum) || sum < 1 || sum > Math.max(0, reg.due - amount(reg))) throw validation('Введите сумму в пределах задолженности');
  await append(q, reg, amount(reg) ? 'supplement' : 'payment', sum, sum, actor, options);
  return setBalance(q, reg, amount(reg) + sum);
}

async function transfer(q, from, to, actor) {
  const sum = amount(from);
  if (!sum) return;
  if (from.event_id !== to.event_id || from.waiver || to.waiver || from.finance_check || to.finance_check) throw validation('Перенос оплаты недоступен. Обратитесь к организатору');
  const source = await sourceFor(q, from);
  if (!source) throw validation('Не найдена исходная оплата');
  const out = await append(q, from, 'transfer', sum, -sum, actor, { source, peer: to.id, comment: 'Замена участника команды' });
  await append(q, to, 'transfer', sum, sum, actor, { source: out.id, peer: from.id, comment: 'Замена участника команды' });
  await setBalance(q, from, 0);
  await setBalance(q, to, amount(to) + sum);
}

function financialRow(reg, ops) {
  const refunded = ops.filter(o => REFUNDS.has(o.kind)).reduce((sum, o) => sum + o.amount, 0);
  const received = ops.filter(o => CASH_IN.has(o.kind)).reduce((sum, o) => sum + o.delta, 0);
  const adjusted = ops.filter(o => o.kind === 'correction').reduce((sum, o) => sum + o.delta, 0);
  const transferred = ops.filter(o => o.kind === 'transfer').reduce((sum, o) => sum + o.delta, 0);
  const balance = received + adjusted + transferred - refunded;
  const active = ACTIVE.has(reg.status);
  const cancelled = ['cancelled', 'refunded', 'blocked'].includes(reg.status);
  const assessment = Number(reg.due || 0);
  const waiverAmount = reg.waiver ? (ops.find(op=>op.kind==='waiver')?.amount ?? 0) : 0;
  const benefit = Math.max(0, Number(reg.price || 0) - assessment) + waiverAmount;
  const debt = active && !reg.waiver ? Math.max(0, assessment - balance) : 0;
  const decision = ops.find(o => REFUNDS.has(o.kind) || o.kind === 'no_refund');
  let state = 'inactive';
  if (active) state = reg.waiver ? 'waiver' : !debt ? 'paid' : balance ? 'part_paid' : 'unpaid';
  if (cancelled) state = reg.finance_check ? 'check' : decision?.kind === 'no_refund' ? 'no_refund' :
    refunded ? (balance ? 'part_refund' : 'full_refund') : balance ? 'review' : 'inactive';
  return {
    id: reg.id, event: reg.event_id, div: reg.div_id, name: name(reg), team: reg.team || '', status: reg.status, state,
    active, cancelled, assessment, benefit, waiver: reg.waiver || '', waiverAmount, paid: received, refunded, balance, debt,
    adjusted, transferred, check: reg.finance_check, last: ops[0] || null
  };
}

function report(regs, operations) {
  const byReg = new Map();
  for (const op of operations) {
    if (!byReg.has(op.reg_id)) byReg.set(op.reg_id, []);
    byReg.get(op.reg_id).push(op);
  }
  const rows = regs.map(reg => financialRow(reg, byReg.get(reg.id) || []));
  const totals = { assessed: 0, received: 0, waiverCount: 0, waiverTotal: 0, debt: 0,
    cancelledPaid: 0, review: 0, refunded: 0, retained: 0, revenue: 0 };
  for (const r of rows) {
    if (r.active) totals.assessed += r.assessment;
    if (r.waiver) { totals.waiverCount++; totals.waiverTotal += r.waiverAmount; }
    if (r.cancelled && (r.paid > 0 || r.balance + r.refunded > 0)) totals.cancelledPaid++;
    if (r.state === 'review') totals.review += r.balance;
    if (r.state === 'no_refund') totals.retained += r.balance;
    totals.received += r.paid;
    totals.debt += r.debt;
    totals.refunded += r.refunded;
    totals.revenue += r.paid - r.refunded + r.adjusted;
  }
  return { rows, totals, operations };
}

async function applyDecision(q, reg, body, actor) {
  const { action } = body;
  const comment = typeof body.comment === 'string' ? body.comment.trim().slice(0, 1000) : '';
  const method = ['receive','full','partial'].includes(action)&&METHODS.has(body.method) ? body.method : null;
  const value = (typeof body.amount==='number'||typeof body.amount==='string'&&/^-?\d+$/.test(body.amount))?Number(body.amount):NaN;
  const balance = amount(reg);
  if (!['receive','defer','no_refund','full','partial','correct','reconcile'].includes(action)) throw validation('Неизвестная операция');
  if (!/^[-\da-f]{36}$/i.test(body.requestId || '')) throw validation('Обновите карточку и повторите операцию');
  const id = 'request:' + body.requestId;
  const hash = createHash('sha256').update(JSON.stringify([reg.id, actor.id, action, body.amount, method, comment, body.cancel === true, body.delivered === true,body.expectedBalance])).digest('hex');
  const prior = (await q('select request_hash from financial_operations where id=$1', [id])).rows[0];
  if (prior) {
    if (prior.request_hash !== hash) throw validation('Запрос уже использован для другой операции');
    return reg;
  }
  const options = { id, hash, comment, method };
  if (action === 'receive') {
    if (!method || reg.finance_check) throw validation('Выберите способ оплаты и завершите сверку при необходимости');
    return receive(q, reg, value, actor, options);
  }
  if (action === 'defer') {
    if (body.cancel !== true) throw validation('Отложить решение можно при отмене заявки');
    return reg;
  }
  if (!Number.isInteger(body.expectedBalance)||body.expectedBalance!==balance) throw validation('Остаток изменился. Обновите карточку и проверьте сумму');
  if (!comment) throw validation('Добавьте комментарий организатора');
  if (action === 'reconcile') {
    if (!reg.finance_check) throw validation('Заявка уже сверена');
    const difference = value - balance;
    if (!Number.isInteger(value) || value < 0 || value > 1e7) throw validation('Укажите подтверждённый остаток в рублях');
    if (difference) {
      await append(q, reg, 'correction', Math.abs(difference), difference, actor, { ...options, source: await sourceFor(q, reg) });
      await setBalance(q, reg, value);
    }
    // Keep an audit record for a confirmed zero-change reconciliation.
    else await append(q, reg, 'correction', 0, 0, actor, options);
    return (await q('update registrations set finance_check=false where id=$1 returning *', [reg.id])).rows[0];
  }
  if (reg.finance_check) throw validation('Сначала сверьте историю оплаты этой заявки');
  if (action === 'correct') {
    if (!Number.isInteger(value) || !value || Math.abs(value) > 1e7 || balance + value < 0 || balance + value > 1e7) throw validation('Некорректная сумма корректировки');
    await append(q, reg, 'correction', Math.abs(value), value, actor, { ...options, source: await sourceFor(q, reg) });
    return setBalance(q, reg, balance + value);
  }
  if (!['cancelled','refunded','blocked'].includes(reg.status) || !balance) throw validation('Возврат доступен только для отменённой заявки с остатком');
  const source = await sourceFor(q, reg);
  if (action === 'no_refund') {
    await append(q, reg, 'no_refund', balance, 0, actor, { ...options, source });
    return reg;
  }
  if (!source || !method || body.delivered !== true) throw validation('Подтвердите фактическую выдачу денег и выберите способ возврата');
  const sum = action === 'full' ? balance : value;
  if (!Number.isInteger(sum) || sum < 1 || sum > balance || (action === 'partial' && sum === balance)) throw validation('Сумма частичного возврата должна быть меньше остатка');
  await append(q, reg, action === 'full' ? 'refund_full' : 'refund_partial', sum, -sum, actor, { ...options, source });
  return setBalance(q, reg, balance - sum);
}

module.exports = { append, lockRegistration, receive, transfer, applyDecision, report, financialRow, FinanceError };
