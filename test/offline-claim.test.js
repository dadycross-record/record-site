'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { Pool } = require('../lib/pg');

const base = process.env.TEST_ACCESS_URL;
const database = process.env.TEST_ACCESS_DATABASE_URL;

test('only an exact offline registration can be claimed, once', { skip: !base || !database }, async () => {
  assert.equal(new URL(base).hostname, '127.0.0.1');
  assert.equal(new URL(database).hostname, '127.0.0.1');
  assert.match(new URL(database).pathname, /_security_test$/);
  const db = new Pool(database, 1);
  const token = randomUUID();
  const event = token.slice(0, 10);
  const profile = { first: 'Иван Иванович', last: 'Иванов', dob: '1990-01-02' };
  const headers = { Cookie: 'sid=' + token, 'Content-Type': 'application/json' };
  const session = () => fetch(base + '/api/session', { headers }).then(r => r.json());
  const claim = reg => fetch(base + '/api/regs/claim', { method:'POST', headers, body:JSON.stringify({reg}) });
  let uid;
  try {
    uid = (await db.query('insert into users(email,profile) values($1,$2) returning id', [token+'@example.test',profile])).rows[0].id;
    await db.query("insert into sessions(token_hash,user_id,expires_at) values($1,$2,now()+interval '1 hour')",
      [createHash('sha256').update(token).digest('hex'), uid]);
    for (const [i,changes] of [{first:'иван   иванович'}, {first:'Иван'}, {last:'Петров'}, {dob:'1990-01-03'}].entries()) {
      await db.query(`insert into registrations(id,pub,event_id,div_id,who,person,status)
        values($1,$1,$2,'m','offline',$3,'paid')`, [event+i,event,{...profile,...changes}]);
    }
    const matches = async () => (await session()).claimable.filter(o => o.event === event);
    assert.deepEqual(await matches(), [{id:event+'0',event,div:'m'}]);
    for (const i of [1,2,3]) assert.equal((await claim(event+i)).status,400);
    const results = await Promise.all([claim(event+'0'),claim(event+'0')]);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,400]);
    assert.deepEqual(await matches(),[]);
    assert.ok((await session()).orders.some(o=>o.id===event+'0' && o.who==='me'));
  } finally {
    await db.query('delete from registrations where event_id=$1',[event]);
    if (uid) await db.query('delete from users where id=$1',[uid]);
    for (const connection of db.idle) connection.sock.end();
  }
});
