'use strict';
const { migrateFinance } = require('./finance-schema');
const TABLES = ['content', 'users', 'staff', 'leads', 'teams', 'registrations', 'scores', 'consents', 'crew', 'crew_rates', 'tg_chats', 'notify_emails', 'kids', 'kid_guardians'];
const EXTRA_TABLES=['score_judges','audit_log','team_messages','race_heat_plans','race_protocols','financial_operations'];
const SERIAL = ['users', 'leads', 'teams', 'scores', 'consents', 'crew', 'team_messages'];
const TRANSIENT = ['sessions', 'login_codes', 'tg_links', 'kid_invites'];

async function snapshot(db) {
  const tables = {};
  await db.tx(async q => {
    await q('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const table of TABLES) tables[table] = (await q(`SELECT * FROM ${table}`)).rows;
    for(const table of EXTRA_TABLES) if((await q('select to_regclass($1) ready',['public.'+table])).rows[0].ready) tables[table]=(await q(`SELECT * FROM ${table}`)).rows;
  });
  return { app: 'record-site', version: tables.financial_operations ? 4 : tables.team_messages ? 3 : tables.audit_log ? 2 : 1, created: new Date().toISOString(), tables };
}

function validate(dump) {
  if (!dump || dump.app !== 'record-site' || ![1,2,3,4].includes(dump.version) || !dump.tables) throw new Error('Неизвестный формат копии');
  // Historical v1/v2 backups remain valid even though team messaging was added later.
  if (dump.version >= 2) for (const table of ['score_judges','audit_log']) {
    if (!Array.isArray(dump.tables[table])) throw new Error('В копии нет таблицы '+table);
  }
  if (dump.version >= 3 && !Array.isArray(dump.tables.team_messages)) {
    throw new Error('В копии нет таблицы team_messages');
  }
  if (dump.version === 4 && !Array.isArray(dump.tables.financial_operations)) throw new Error('В копии нет финансового журнала');
  for (const table of [...TABLES,...EXTRA_TABLES.filter(t=>dump.tables[t]!==undefined)]) {
    if (!Array.isArray(dump.tables[table])) throw new Error(`В копии нет таблицы ${table}; восстановление отменено`);
    for (const row of dump.tables[table]) {
      if (!row || Array.isArray(row) || typeof row !== 'object' || !Object.keys(row).length || Object.keys(row).some(c => !/^[a-z_][a-z0-9_]*$/.test(c))) throw new Error(`Повреждённая строка в ${table}`);
    }
  }
  return dump;
}

async function restore(db, dump) {
  validate(dump);
  await db.tx(async q => {
    await q("select set_config('app.restoring','true',true)");
    const oldFinance = dump.tables.financial_operations === undefined && (await q("select to_regclass('financial_operations') as ready")).rows[0]?.ready;
    if (oldFinance) {
      if ((await q('select 1 from financial_operations limit 1')).rows.length) throw new Error('Старая копия не содержит действующий финансовый журнал');
      await q("delete from finance_migrations where name='opening-v1'");
    }
    const restoreTables=[...TABLES,...EXTRA_TABLES.filter(t=>dump.tables[t]!==undefined)];
    await q(`truncate ${[...TRANSIENT, ...restoreTables].reverse().join(', ')} restart identity cascade`);
    for (const table of restoreTables) {
      for (const row of dump.tables[table]) {
        const cols = Object.keys(row);
        await q(`insert into ${table} (${cols.map(c => `"${c}"`).join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map(c => row[c]));
      }
      if (SERIAL.includes(table)||table==='audit_log') await q(`select setval(pg_get_serial_sequence('${table}', 'id'), greatest(coalesce((select max(id) from ${table}), 0), 1), exists(select 1 from ${table}))`);
    }
    if(oldFinance)await migrateFinance(q);
  });
}
module.exports = { TABLES, validate, restore, snapshot };
