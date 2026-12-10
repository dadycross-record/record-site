'use strict';

const statements = [
  `ALTER TABLE registrations ADD COLUMN IF NOT EXISTS finance_check boolean NOT NULL DEFAULT false`,
  `ALTER TABLE registrations ADD COLUMN IF NOT EXISTS archived_at timestamptz`,
  `CREATE TABLE IF NOT EXISTS finance_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS financial_operations (
    id text PRIMARY KEY, event_id text NOT NULL, reg_id text NOT NULL REFERENCES registrations(id) ON DELETE RESTRICT,
    athlete text NOT NULL, category text NOT NULL, team text,
    kind text NOT NULL CHECK (kind IN ('opening','payment','supplement','refund_full','refund_partial','no_refund','waiver','correction','transfer')),
    amount integer NOT NULL CHECK (amount >= 0), delta integer NOT NULL,
    method text, created_at timestamptz NOT NULL DEFAULT now(), actor_id text, actor_name text NOT NULL,
    comment text NOT NULL, source_id text REFERENCES financial_operations(id) DEFERRABLE INITIALLY DEFERRED,
    peer_reg_id text REFERENCES registrations(id) ON DELETE RESTRICT,
    request_hash text,
    CHECK (abs(delta::bigint) <= amount),
    CHECK ((kind IN ('payment','supplement','opening') AND delta = amount)
      OR (kind IN ('refund_full','refund_partial') AND amount > 0 AND delta = -amount)
      OR (kind IN ('waiver','no_refund') AND delta = 0)
      OR (kind = 'correction' AND abs(delta::bigint) = amount)
      OR (kind = 'transfer' AND amount > 0 AND abs(delta::bigint) = amount)),
    CHECK (kind <> 'transfer' OR (peer_reg_id IS NOT NULL AND source_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS financial_operations_event ON financial_operations(event_id,created_at,id)`,
  `CREATE INDEX IF NOT EXISTS financial_operations_registration ON financial_operations(reg_id)`,
  `CREATE OR REPLACE FUNCTION reject_financial_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Финансовая история доступна только для добавления операций' USING ERRCODE='23514'; END
  $$`,
  `DROP TRIGGER IF EXISTS financial_history_immutable ON financial_operations`,
  `CREATE TRIGGER financial_history_immutable BEFORE UPDATE OR DELETE ON financial_operations
    FOR EACH ROW EXECUTE FUNCTION reject_financial_history_change()`,
  `CREATE OR REPLACE FUNCTION check_registration_balance() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('app.restoring',true)='true' THEN RETURN NEW; END IF;
      IF TG_OP='UPDATE' AND NEW.paid=OLD.paid THEN RETURN NEW; END IF;
      IF NEW.paid<0 OR NEW.paid<>(SELECT coalesce(sum(delta),0) FROM financial_operations WHERE reg_id=NEW.id) THEN
        RAISE EXCEPTION 'Остаток оплаты должен совпадать с финансовым журналом' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END
  $$`,
  `DROP TRIGGER IF EXISTS registration_balance_matches_ledger ON registrations`,
  `CREATE TRIGGER registration_balance_matches_ledger BEFORE INSERT OR UPDATE OF paid ON registrations
    FOR EACH ROW EXECUTE FUNCTION check_registration_balance()`
];

async function migrateFinance(q) {
  await q("select pg_advisory_xact_lock(hashtext('record:finance:v1'))");
  for (const sql of statements) await q(sql);
  const migration = await q("insert into finance_migrations(name) values ('opening-v1') on conflict do nothing returning name");
  if (!migration.rows.length) return;
  await q('lock table registrations in share row exclusive mode');
  const categories = `left join content c on c.id=1
    left join lateral (select d->>'name' AS name from jsonb_array_elements(coalesce(c.data->'EVENTS','[]'::jsonb)) e
      cross join lateral jsonb_array_elements(coalesce(e->'divisions','[]'::jsonb)) d
      where e->>'id'=r.event_id and d->>'id'=r.div_id limit 1) category on true`;
  await q(`insert into financial_operations(id,event_id,reg_id,athlete,category,team,kind,amount,delta,actor_name,comment)
    select 'opening:'||r.id,r.event_id,r.id,trim(concat_ws(' ',r.person->>'last',r.person->>'first')),
      coalesce(category.name,r.div_id),r.team,'opening',r.paid,r.paid,'Миграция',
      'Начальный остаток. Дата и способ исходной оплаты неизвестны.'
    from registrations r ${categories} where r.paid>0 on conflict (id) do nothing`);
  await q(`insert into financial_operations(id,event_id,reg_id,athlete,category,team,kind,amount,delta,actor_name,comment)
    select 'waiver:'||r.id,r.event_id,r.id,trim(concat_ws(' ',r.person->>'last',r.person->>'first')),
      coalesce(category.name,r.div_id),r.team,'waiver',greatest(r.due-r.paid,0),0,
      'Миграция',r.waiver||'. Дата и ответственный за льготу неизвестны.'
    from registrations r ${categories} where nullif(r.waiver,'') is not null on conflict (id) do nothing`);
  const mismatches=await q(`select r.id from registrations r
    left join (select reg_id,sum(delta) as balance from financial_operations group by reg_id) f on f.reg_id=r.id
    where r.paid<>coalesce(f.balance,0) limit 1`);
  if(mismatches.rows.length)throw new Error('Миграция финансов остановлена: остатки не совпадают');
  // Only an audit trail starting at creation can establish that a zero balance was never paid.
  const audit=(await q("select to_regclass('audit_log') as table_name")).rows[0].table_name;
  const verifiedUnpaid=audit?`and not exists (
    select 1 from audit_log a where a.entity='registrations' and a.entity_id=r.id
    group by a.entity_id having bool_or(a.action='INSERT') and not bool_or(
      coalesce(a.details->'before'->>'paid','0')<>'0' or coalesce(a.details->'after'->>'paid','0')<>'0')
  )`:'';
  await q(`update registrations r set finance_check=true
    where status='refunded' or (status='cancelled' and paid=0 ${verifiedUnpaid})`);
  await q("update registrations set status='cancelled',team_role=null where status='refund_requested'");
  await q(`update teams t set captain_reg=(select r.id from registrations r
    where r.event_id=t.event_id and r.div_id=t.div_id and r.team=t.name and r.status in ('new','paid')
    order by r.created_at,r.id limit 1)
    where exists (select 1 from registrations r where r.id=t.captain_reg and r.status='cancelled')`);
}

module.exports = { migrateFinance };
