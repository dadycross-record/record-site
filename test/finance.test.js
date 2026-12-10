'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('../lib/pg');
const finance = require('../lib/finance');
const { migrateFinance } = require('../lib/finance-schema');

const actor = { id: 8, profile: { first: 'Организатор', last: 'Тест' } };
const dbUrl = process.env.RECORD_FINANCE_TEST_DATABASE_URL;
const operation = (action, opts = {}) => ({ action, requestId: randomUUID(), comment: 'Касса сверена', method: 'cash', ...opts });

test('finance metrics exclude waivers from cash and debt, and transfers from revenue', () => {
  const regs = [
    { id: 'a', status: 'cancelled', price: 5000, due: 5000 },
    { id: 'b', status: 'paid', price: 4000, due: 4000 },
    { id: 'c', status: 'paid', price: 3500, due: 3500, waiver: 'Рекорд Талант' },
    { id: 'd', status: 'cancelled', price: 2000, due: 2000 }
  ];
  const ops = [
    { reg_id:'a',kind:'no_refund',amount:500,delta:0 },
    { reg_id:'a',kind:'refund_partial',amount:500,delta:-500 },
    { reg_id:'b',kind:'transfer',amount:4000,delta:4000 },
    { reg_id:'a',kind:'transfer',amount:4000,delta:-4000 },
    { reg_id:'a',kind:'opening',amount:5000,delta:5000 },
    { reg_id:'c',kind:'waiver',amount:3500,delta:0 }
  ];
  const { rows, totals } = finance.report(regs, ops);
  assert.deepEqual(rows.map(r => [r.state,r.balance]), [['no_refund',500],['paid',4000],['waiver',0],['inactive',0]]);
  assert.deepEqual(totals, { assessed:7500,received:5000,waiverCount:1,waiverTotal:3500,debt:0,
    cancelledPaid:1,review:0,refunded:500,retained:500,revenue:4500 });
});

test('PostgreSQL finance migration, append-only settlement and transfer', { skip: !dbUrl }, async () => {
  const db = new Pool(dbUrl, 1);
  const schema = 'finance_test_' + randomUUID().replace(/-/g,'');
  await db.query('create schema ' + schema);
  await db.query('set search_path to ' + schema);
  try {
    await db.query(`create table registrations (id text primary key, event_id text, div_id text, person jsonb, team text,
      team_role text, status text, price int default 5000, due int default 5000, paid int default 0,
      waiver text, created_at timestamptz default now())`);
    await db.query('create table teams (event_id text, div_id text, name text, captain_reg text)');
    await db.query('create table content (id int, data jsonb)');
    await db.query('create table audit_log (entity text, entity_id text, action text, details jsonb)');
    await db.query(`insert into content values(1,'{"EVENTS":[{"id":"race","divisions":[{"id":"d","name":"Категория"}]}]}')`);
    await db.query(`insert into registrations(id,event_id,div_id,person,team,team_role,status,paid,waiver) values
      ('legacy','race','d','{"first":"Тест"}',null,null,'refund_requested',5000,null),
      ('free','race','d','{}',null,null,'paid',0,'Рекорд Талант'),
      ('unknown','race','d','{}',null,null,'cancelled',0,null),
      ('known','race','d','{}',null,null,'cancelled',0,null),
      ('target','race','d','{}','Команда','reserve','reserve',0,null),
      ('main','race','d','{}','Команда','main','paid',5000,null),
      ('partial','race','d','{}',null,null,'new',0,null),
      ('retained','race','d','{}',null,null,'cancelled',5000,null)`);
    await db.query(`insert into audit_log values ('registrations','known','INSERT','{"after":{"paid":0}}')`);
    await db.tx(migrateFinance);
    await db.tx(migrateFinance);
    assert.equal((await db.query('select count(*)::int as n from financial_operations')).rows[0].n,4);
    const read = async id => (await db.query('select * from registrations where id=$1',[id])).rows[0];
    assert.equal((await read('known')).finance_check,false);
    assert.equal((await read('unknown')).finance_check,true);
    assert.equal((await read('legacy')).status,'cancelled');
    assert.equal((await read('free')).waiver,'Рекорд Талант');
    const run = (id,body) => db.tx(async q => {
      const current=await finance.lockRegistration(q,id);
      return finance.applyDecision(q,current,{expectedBalance:current.paid,...body},actor);
    });
    await run('partial',operation('receive',{amount:2000}));
    assert.equal((await read('partial')).status,'new');
    await run('partial',operation('receive',{amount:3000}));
    assert.equal((await read('partial')).status,'paid');
    await assert.rejects(run('partial',operation('receive',{amount:1})),/задолженности/);
    await assert.rejects(run('legacy',operation('partial',{amount:9000,delivered:true})),/сумма|Сумма/);
    await assert.rejects(run('legacy',operation('partial',{amount:500})),/выдачу/);
    const request = operation('partial',{amount:2000,delivered:true,expectedBalance:5000});
    await run('legacy',request);
    await run('legacy',request);
    assert.equal((await read('legacy')).paid,3000);
    await assert.rejects(run('legacy',operation('full',{expectedBalance:5000,delivered:true})),/Остаток изменился/);
    await run('legacy',operation('partial',{amount:500,delivered:true}));
    await run('legacy',operation('full',{delivered:true}));
    assert.equal((await read('legacy')).paid,0);
    await assert.rejects(run('legacy',operation('full',{delivered:true})),/остатком/);
    await assert.rejects(run('retained',operation('no_refund',{comment:''})),/комментарий/);
    await run('retained',operation('no_refund'));
    await run('unknown',operation('reconcile',{amount:0}));
    assert.equal((await read('unknown')).finance_check,false);
    await db.tx(async q => finance.transfer(q,await finance.lockRegistration(q,'main'),await finance.lockRegistration(q,'target'),actor));
    assert.equal((await read('main')).paid,0);
    assert.equal((await read('target')).paid,5000);
    const regs=(await db.query('select * from registrations')).rows;
    const ops=(await db.query('select * from financial_operations order by created_at desc,id desc')).rows;
    const { rows, totals }=finance.report(regs,ops);
    assert.deepEqual(rows.filter(r=>['legacy','retained'].includes(r.id)).map(r=>r.state).sort(),['full_refund','no_refund']);
    assert.equal(totals.received,20000);
    assert.equal(totals.refunded,5000);
    assert.equal(totals.revenue,15000);
    assert.equal(totals.waiverTotal,5000);
    await assert.rejects(db.query("delete from registrations where id='legacy'"), /foreign key/);
    await assert.rejects(db.query("delete from financial_operations where reg_id='legacy'"), /только для добавления/);
    await assert.rejects(db.query("update registrations set paid=0 where id='target'"), /совпадать с финансовым журналом/);
  } finally {
    await db.query('set search_path to public');
    await db.query('drop schema ' + schema + ' cascade');
    db.idle.forEach(c=>c.sock.destroy());
  }
});
