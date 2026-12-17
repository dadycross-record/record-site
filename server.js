'use strict';
/* Центр спорта «Рекорд» — сайт и сервер соревнований. Без внешних зависимостей. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const zlib = require('zlib');
const { Pool } = require('./lib/pg');
const { raceBoard, raceAgeGroup, raceRosterAge, divisionCode } = require('./lib/race-leaderboard');
const { raceStageResults, racePenalties } = require('./lib/race-stage-results');
const { isRace, raceHistory } = require('./lib/race-history');
const raceHeats = require('./lib/race-heats');
const { cleanProtocol, cleanPdf } = require('./lib/race-protocol');
const finance = require('./lib/finance');
const manualFinish = require('./public/js/manual-finish');
const { migrateFinance } = require('./lib/finance-schema');
const recordCup = require('./data/record-cup-teams-2026.json');
const archiveHistory = require('./lib/archive-history');
const mail = require('./lib/mail');
const tg = require('./lib/tg');

const PORT = +process.env.PORT || 3000;
/* the owner is matched by a SHA-256 of the email, so the address is not written in this public repository */
const OWNER_HASH = (process.env.OWNER_EMAIL_SHA256 || '6956dbd9292ae3e583a197ee0fed5cad6864272e2d15401c8bddf9bedba5eb61').trim().toLowerCase();
const isOwner = e => !!e && require('crypto').createHash('sha256').update(String(e).trim().toLowerCase()).digest('hex') === OWNER_HASH;
const DEV_LOG_CODES = process.env.MAIL_DEV_LOG === '1';
const PUBLIC = path.join(__dirname, 'public');
const DOC_VERSION = process.env.DOC_VERSION || '2026-10-17';
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }
const db = new Pool(process.env.DATABASE_URL, +process.env.DB_POOL || 10);

/* ---------- helpers ---------- */
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // Иркутск, UTC+8
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rnd = (n, alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') => Array.from(crypto.randomBytes(n), b => alphabet[b % alphabet.length]).join('');
const str = (v, max = 200) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim().slice(0, max);
const isEmail = e => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);
const digits = s => String(s || '').replace(/\D/g, '');

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = m => new HttpError(400, m);

const wantsGzip = req => /\bgzip\b/.test(req.headers['accept-encoding'] || '');
function send(res, status, body, headers = {}) {
  let data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding', ...headers };
  if (res.req && wantsGzip(res.req) && Buffer.byteLength(data) > 1024) { data = zlib.gzipSync(data); h['Content-Encoding'] = 'gzip'; }
  res.writeHead(status, h);
  res.end(data);
}

function readRawBody(req, maxBytes = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, 'Архив слишком большой (максимум 128 МБ)'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new HttpError(413, 'Слишком большой запрос')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { reject(bad('Неверный формат запроса')); }
    });
    req.on('error', reject);
  });
}

function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
const secureCookie = req => (req.headers['x-forwarded-proto'] || '').includes('https');

const hits = new Map();
function limit(key, max, windowMs) {
  const now = Date.now(); const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) throw new HttpError(429, 'Слишком много попыток. Попробуйте чуть позже');
  arr.push(now); hits.set(key, arr);
}
const unlimit = (...keys) => { for (const k of keys) { const a = hits.get(k); if (a && a.length) a.pop(); } };
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();
const isPrivateIp = a => /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:|::ffff:(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))\.)/i.test(a);
const ipOf = req => {
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i--) if (!isPrivateIp(chain[i])) return chain[i];
  return chain[0] || req.socket.remoteAddress || '';
};
let xffSeen = 0;
/* per-visitor limit when the real address is known; the hosting proxy currently hides it,
   so without a public address only a site-wide ceiling applies (per-email limits still hold) */
function ipLimit(req, name, perIp, siteWide, windowMs = 3600e3) {
  const ip = ipOf(req);
  if (ip && !isPrivateIp(ip)) limit(name + ':' + ip, perIp, windowMs);
  limit(name + ':all', siteWide, windowMs);
}
/* ---------- bot protection, invisible to people: proof-of-work + minimum fill time + honeypot ---------- */
const POW_KEY = crypto.randomBytes(32), POW_BITS = 16, POW_MIN_MS = 2000, POW_TTL = 30 * 60e3;
const powSig = (t, n) => crypto.createHmac('sha256', POW_KEY).update(`${t}.${n}`).digest('hex');
const powUsed = new Map();
setInterval(() => { const now = Date.now(); for (const [k, v] of powUsed) if (v < now) powUsed.delete(k); }, 600e3).unref();
class QuietOk extends Error {}
const botLog = new Map();
function botSeen(what, why) {
  const k = `${what}:${why}`, n = (botLog.get(k) || 0) + 1; botLog.set(k, n);
  if (n === 1 || n % 50 === 0) console.log(`bot check: ${what} rejected (${why}) x${n}`);
}
function zeroBits(buf) { let n = 0; for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; }
function checkHuman(body, what) {
  if (str(body.hp_field, 200)) { botSeen(what, 'honeypot'); throw new QuietOk(); }
  const p = body.pow || {}, t = Number(p.t), n = str(p.n, 40), x = str(p.x, 40);
  if (!t || !n || !x || p.sig !== powSig(t, n)) { botSeen(what, 'no-pow'); throw bad('Обновите страницу и попробуйте ещё раз'); }
  const age = Date.now() - t;
  if (age > POW_TTL) throw bad('Страница открыта слишком давно — обновите её и попробуйте ещё раз');
  if (age < POW_MIN_MS) { botSeen(what, 'fast'); throw bad('Слишком быстро — попробуйте ещё раз через пару секунд'); }
  if (zeroBits(crypto.createHash('sha256').update(`${n}:${x}`).digest()) < POW_BITS) { botSeen(what, 'bad-pow'); throw bad('Обновите страницу и попробуйте ещё раз'); }
  if (powUsed.has(n)) { botSeen(what, 'reuse'); throw bad('Обновите страницу и попробуйте ещё раз'); }
  powUsed.set(n, Date.now() + POW_TTL);
}
/* a site-wide ceiling that trips tells the organizers once an hour */
const tripAt = new Map();
function siteCap(name, max, what) {
  try { limit(name + ':all', max, 3600e3); }
  catch (e) {
    if (Date.now() - (tripAt.get(name) || 0) > 3600e3) { tripAt.set(name, Date.now()); try { notify(`⚠️ <b>Похоже на атаку ботов</b>\n${what}: больше ${max} за час. Новые запросы временно отклоняются.`, null); } catch (_) {} }
    throw e;
  }
}
function logClientIpShape(req) {
  if (xffSeen >= 3) return; xffSeen++;
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  const kind = a => isPrivateIp(a) ? 'private' : 'public';
  console.log('client header names: ' + Object.keys(req.headers).join(','));
  console.log(`client ip check: xff=${chain.length} [${chain.map(kind).join(', ')}] x-real-ip=${req.headers['x-real-ip'] ? kind(req.headers['x-real-ip']) : 'none'} socket=${kind(req.socket.remoteAddress || '')} -> using ${kind(ipOf(req))}`);
}

/* ---------- database ---------- */
const SCHEMA = `
create table if not exists content (id int primary key, data jsonb not null, updated_at timestamptz not null default now(), updated_by text);
create table if not exists race_heat_plans (event_id text primary key, plan jsonb not null default '{}'::jsonb, updated_at timestamptz not null default now(), updated_by text);
create table if not exists users (id bigserial primary key, email text unique not null, created_at timestamptz not null default now(), profile jsonb not null default '{}', kids jsonb not null default '[]');
create table if not exists team_finder_ads (id text primary key,event_id text not null,user_id bigint not null references users(id) on delete cascade,div_id text not null,who text not null,team_id bigint,name text not null,created_at timestamptz not null default now());
create table if not exists login_codes (email text primary key, code_hash text not null, expires_at timestamptz not null, attempts int not null default 0, sent_at timestamptz not null default now());
create table if not exists sessions (token_hash text primary key, user_id bigint not null references users(id) on delete cascade, created_at timestamptz not null default now(), expires_at timestamptz not null);
create table if not exists staff (email text primary key, name text not null, role text not null, created_at timestamptz not null default now());
create table if not exists leads (id bigserial primary key, created_at timestamptz not null default now(), name text, phone text, dir text, who text, age text, pref_time text, status text not null default 'new');
create table if not exists teams (id bigserial primary key, event_id text not null, div_id text not null, name text not null, code_hash text not null, created_at timestamptz not null default now(), unique(event_id, div_id, name));
create table if not exists registrations (id text primary key, pub text unique not null, created_at timestamptz not null default now(), user_id bigint references users(id) on delete set null,
  event_id text not null, div_id text not null, who text not null, person jsonb not null, team text, size text, promo text, price int not null default 0, due int not null default 0, paid int not null default 0,
  status text not null, publish boolean not null default false, photo boolean not null default false);
create index if not exists registrations_ev on registrations(event_id, div_id);
create table if not exists race_protocols (event_id text not null, reg_id text not null references registrations(id) on delete cascade,
  fingerprint text not null, protocol jsonb not null, filename text not null, pdf text not null, created_by text not null,
  created_at timestamptz not null default now(), primary key(event_id,reg_id), unique(event_id,fingerprint));
alter table registrations add column if not exists note text;
alter table registrations add column if not exists race_comments jsonb;
alter table registrations add column if not exists updated_by text;
create table if not exists crew (id bigserial primary key, event_id text not null, name text not null, phone text, contact text, role text not null, status text not null default 'request',
  rate int, work jsonb not null default '{}', note text, created_at timestamptz not null default now(), updated_by text);
create index if not exists crew_ev on crew(event_id);
alter table crew add column if not exists user_id bigint references users(id) on delete set null;
alter table crew add column if not exists avail jsonb not null default '[]';
alter table crew add column if not exists source text not null default 'manual';
alter table crew add column if not exists info jsonb not null default '{}';
alter table users add column if not exists avatar text;
alter table registrations add column if not exists waiver text;
alter table teams add column if not exists invite text;
alter table teams add column if not exists captain_reg text;
alter table registrations add column if not exists team_role text;
update registrations set team_role='main' where team is not null and team_role is null;
update teams t set captain_reg = (select r.id from registrations r where r.event_id=t.event_id and r.div_id=t.div_id and r.team=t.name order by r.created_at limit 1) where captain_reg is null;
update teams set invite = substr(md5(random()::text || id::text), 1, 16) where invite is null;
update users set profile = jsonb_set(profile, '{affiliate}', '"RECORD"') where profile->>'affiliate' ilike 'record пивовариха';
update registrations set person = jsonb_set(person, '{affiliate}', '"RECORD"') where person->>'affiliate' ilike 'record пивовариха';
create unique index if not exists crew_user_ev on crew(event_id, user_id) where user_id is not null;
create table if not exists team_messages (
  id bigserial primary key, team_id bigint not null references teams(id) on delete cascade,
  sender_id bigint not null references users(id) on delete cascade,
  receiver_id bigint not null references users(id) on delete cascade,
  body text not null, created_at timestamptz not null default now()
);
create index if not exists team_messages_pair on team_messages(team_id, created_at, id);
create table if not exists notify_emails (email text primary key, added_by text, created_at timestamptz not null default now());
create table if not exists tg_chats (chat_id text primary key, email text, name text, created_at timestamptz not null default now());
create table if not exists tg_links (code text primary key, email text not null, expires_at timestamptz not null);
create table if not exists crew_rates (event_id text primary key, rates jsonb not null default '{}', shift_hours numeric not null default 8, updated_by text);
create index if not exists registrations_user on registrations(user_id);
create table if not exists kids (id text primary key, first text not null, last text not null, gender text not null default 'M', dob text not null default '', affiliate text not null default '', print text,
  match_key text, created_by bigint, owner_user bigint references users(id) on delete set null, created_at timestamptz not null default now());
create index if not exists kids_key on kids(match_key);
create table if not exists kid_guardians (kid_id text not null references kids(id) on delete cascade, user_id bigint not null references users(id) on delete cascade, created_at timestamptz not null default now(), primary key(kid_id, user_id));
create index if not exists kid_guardians_user on kid_guardians(user_id);
create table if not exists kid_invites (token_hash text primary key, kid_id text not null references kids(id) on delete cascade, from_user bigint, kind text not null, email text, expires_at timestamptz not null, created_at timestamptz not null default now());
alter table registrations add column if not exists penalty text;
alter table kids add column if not exists size text;
alter table registrations add column if not exists athlete_user bigint references users(id) on delete set null;
insert into kids (id, first, last, gender, dob, affiliate, print, created_by, created_at)
  select k->>'id', coalesce(k->>'first',''), coalesce(k->>'last',''), coalesce(k->>'gender','M'), coalesce(k->>'dob',''), coalesce(k->>'affiliate',''), k->>'print', u.id, u.created_at
  from users u, jsonb_array_elements(u.kids) k where jsonb_typeof(u.kids)='array' and coalesce(k->>'id','') <> '' on conflict (id) do nothing;
insert into kid_guardians (kid_id, user_id) select k->>'id', u.id from users u, jsonb_array_elements(u.kids) k
  where jsonb_typeof(u.kids)='array' and k->>'id' in (select id from kids) on conflict do nothing;
update users set kids='[]'::jsonb where kids <> '[]'::jsonb;
update kids set match_key = regexp_replace(translate(lower(trim(last)),'ё','е'),'\\s+',' ','g') || '|' || regexp_replace(translate(lower(trim(first)),'ё','е'),'\\s+',' ','g') || '|' || dob where match_key is null;
create table if not exists scores (id bigserial primary key, reg_id text not null references registrations(id) on delete cascade, workout_id text not null, value jsonb not null, video text,
  state text not null default 'pending', created_at timestamptz not null default now(), reviewed_by text, unique(reg_id, workout_id));
create table if not exists backups (id bigserial primary key, created_at timestamptz not null default now(), kind text not null, size int not null, rows int not null, data bytea not null);
create table if not exists consents (id bigserial primary key, created_at timestamptz not null default now(), subject text not null, kind text not null, version text not null, ip text, ua text, ref text);
`;
const ACTIVE = `('new','paid')`;
const INTEAM = `('new','paid','pending','reserve')`;
const TEAM_NAME_RE = /^[A-Za-zА-Яа-яЁё0-9][A-Za-zА-Яа-яЁё0-9 ._+\-]{1,29}$/u;
const TEAM_BAD_ROOTS = ['хуй','хуе','хуё','пизд','еба','ебл','бля','бляд','сук','шлюх','мраз','говн','мудак','дебил','fuck','shit','bitch','dick','piss','cunt','whore','asshole','motherfuck'];
const badTeamName = v => TEAM_BAD_ROOTS.some(x=>String(v||'').toLocaleLowerCase('ru').replace(/ё/g,'е').includes(x.replace(/ё/g,'е')));


async function init() {
  for (let i = 0; ; i++) {
    try { await db.query('select 1'); break; } catch (e) { if (i > 20) throw e; console.log('waiting for database:', e.message); await new Promise(r => setTimeout(r, 3000)); }
  }
  for (const stmt of SCHEMA.split(';').map(s => s.trim()).filter(Boolean)) await db.query(stmt);
  const { rows } = await db.query('select 1 from content where id=1');
  if (!rows.length) {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
    await db.query('insert into content(id, data, updated_by) values (1, $1, $2)', [seed, 'seed']);
    console.log('content seeded');
  }
  await db.query(
    `update content set data = jsonb_set(data, '{EVENTS}',
       coalesce(data->'EVENTS', '[]'::jsonb) || jsonb_build_array($1::jsonb))
     where id = 1 and not exists (
       select 1 from jsonb_array_elements(coalesce(data->'EVENTS', '[]'::jsonb)) as event
       where event->>'id' = $2
     )`,
    [recordCup.event, recordCup.event.id]
  );
  await db.query('delete from sessions where expires_at < now()');
  await db.query('delete from login_codes where expires_at < now()');
  await db.tx(migrateFinance);
}

/* ---------- content, teams and live results ---------- */
let cache = null; // {json, etag}
const dirty = () => { cache = null; };

async function rawContent() { return (await db.query('select data from content where id=1')).rows[0].data; }

// the leaderboard always shows the athlete's name: publication of results is a condition of participation
const displayName = r => `${r.person.first || ''} ${r.person.last || ''}`.trim() || `Участник ${r.pub.slice(0, 4)}`;

/* gyms: free text, suggestions = the most common spellings among athletes; typed variants are folded into them */
const BASE_GYMS = ['RECORD', 'CF BAZA'];
const GYM_ALIASES = { recordпивовариха: 'RECORD', рекорд: 'RECORD', рекордпивовариха: 'RECORD', центрспортарекорд: 'RECORD' };
const ClubNames=require('./public/js/clubs');
const gymKey=ClubNames.key;
let GYMS = BASE_GYMS.slice();
async function loadGyms() {
  const rows = (await db.query(`select trim(profile->>'affiliate') a from users where coalesce(trim(profile->>'affiliate'),'') <> ''
    union all select trim(person->>'affiliate') from registrations where coalesce(trim(person->>'affiliate'),'') <> ''
    union all select trim(affiliate) from kids where coalesce(trim(affiliate),'')<>''`)).rows;
  const groups = new Map();
  for (const { a } of rows) {
    const k = gymKey(GYM_ALIASES[gymKey(a)]||a); if (!k || k === 'другойзал') continue;
    const g = groups.get(k) || { n: 0, spell: new Map() }; g.n++; g.spell.set(a, (g.spell.get(a) || 0) + 1); groups.set(k, g);
  }
  const base = new Map(BASE_GYMS.map(b => [gymKey(b), b]));
  const list = [...groups.entries()].filter(([k, g]) => !base.has(k)).sort((x, y) => y[1].n - x[1].n).slice(0, 1000)
    .map(([, g]) => [...g.spell.entries()].sort((x, y) => y[1] - x[1])[0][0]).map(ClubNames.clean);
  GYMS = [...BASE_GYMS, ...list];
  return GYMS;
}
const canonGym=a=>ClubNames.canonical(a,GYMS);
function evDaysSrv(ev) {
  if (ev.format === 'online' || !ev.date || !ev.dateEnd || ev.dateEnd <= ev.date) return [ev.date].filter(Boolean);
  const out = []; for (let d = new Date(ev.date + 'T00:00:00Z'); out.length < 14; d.setUTCDate(d.getUTCDate() + 1)) { const s = d.toISOString().slice(0, 10); if (s > ev.dateEnd) break; out.push(s); }
  return out;
}
/* team composition by sex: div.g M/F = everyone that sex; div.mix = {m, f} = exact numbers in the main roster */
const sexOf = r => (r.person && r.person.gender) === 'F' ? 'f' : 'm';
function mixRoom(div, mainRows, sex, minus) {
  if (!div.mix) return true;
  const n = mainRows.filter(r => r.id !== minus && sexOf(r) === sex).length;
  return n < (+div.mix[sex] || 0);
}
const SEXW = { m: 'мужчин', f: 'женщин' };
function divDaySet(ev, d) { const days = evDaysSrv(ev); const own = ((d && d.days) || []).filter(x => days.includes(x)); return own.length ? own : days; }
let lastDraftResults = {};
const eventCoverPattern = /^data:(image\/(?:jpeg|png|webp|gif|avif));base64,([A-Za-z0-9+/=]+)$/i;

function contentVariant(payload) {
  const json = JSON.stringify(payload);
  return { json, gz: zlib.gzipSync(json), etag: '"' + sha(json).slice(0,20) + '"' };
}

async function publicContent() {
  if (cache&&Date.now()-cache.at<60000) return cache;
  const c = await rawContent();
  const EVENTS = (c.EVENTS || []).map(event=>({...event,
    photoAlbums:event.status!=='draft' && Array.isArray(c.eventPhotos?.[event.id]) ? c.eventPhotos[event.id] : []
  }));
  const counts = (await db.query(`select event_id, div_id, count(*)::int n, count(distinct team)::int t from registrations where status in ${ACTIVE} group by 1,2`)).rows;
  const teams = (await db.query(`select t.event_id, t.div_id, t.name, (select count(*)::int from registrations r where r.event_id=t.event_id and r.div_id=t.div_id and r.team=t.name and r.status in ${ACTIVE}) m from teams t order by t.created_at`)).rows;
  const TEAMS = {};
  teams.filter(t => t.m > 0).forEach(t => { (TEAMS[`${t.event_id}:${t.div_id}`] ||= []).push({ name: t.name, m: t.m }); });
  EVENTS.forEach(ev => (ev.divisions || []).forEach(d => {
    const k = counts.find(x => x.event_id === ev.id && x.div_id === d.id);
    d.taken = !k ? 0 : d.type === 'team' ? (TEAMS[`${ev.id}:${d.id}`] || []).length : k.n;
  }));
  await loadGyms();
  const ALLRES = await liveResults(EVENTS);
  const cupEvent = EVENTS.find(ev => ev.id === recordCup.event.id && ev.publishedArchive && ev.status === 'ended');
  // Refresh immutable archived competition descriptions from the versioned file;
  // the database event is inserted only once and must not freeze later protocol updates.
  if (cupEvent) {
    cupEvent.workouts = recordCup.event.workouts;
    cupEvent.sections = recordCup.event.sections;
  }
  for (const division of cupEvent?.divisions || []) {
    const rows = recordCup.results[division.id];
    if (!rows) continue;
    division.taken = rows.length;
    ALLRES[`${cupEvent.id}:${division.id}`] = rows;
  }
  const drafts = new Set(EVENTS.filter(e => e.status === 'draft').map(e => e.id));
  const RESULTS = Object.fromEntries(Object.entries(ALLRES).filter(([k]) => !drafts.has(k.split(/[:@]/)[0])));
  lastDraftResults = Object.fromEntries(Object.entries(ALLRES).filter(([k]) => drafts.has(k.split(/[:@]/)[0])));
  const payload = { EVENTS, SITE: c.SITE || {}, TEAMS, RESULTS, GYMS, today: today() };
  const compact = { ...payload, EVENTS: EVENTS.map(ev => {
    const {coverSource, ...event} = ev;
    if (Array.isArray(event.docs)) event.docs = event.docs.map(({data, ...doc}) => doc);
    return event;
  }) };
  const covers = new Map();
  const linked = { ...compact, EVENTS: compact.EVENTS.map(event => {
    const cover = typeof event.cover === 'string' && eventCoverPattern.exec(event.cover);
    if (!cover || event.status === 'draft') return event;
    const version = sha(event.cover);
    const url = '/event-covers/' + encodeURIComponent(event.id) + '/' + version;
    covers.set(url, { type: cover[1], encoded: cover[2], etag: '"' + version + '"' });
    return { ...event, cover: url };
  }) };
  cache = { at:Date.now(), payload, compact, covers, linked:contentVariant(linked), legacy:null, full:null };
  return cache;
}

const divWorkoutsSrv = (ev, divId) => (ev.workouts || []).filter(w => !w.divs || !w.divs.length || w.divs.includes(divId));
async function liveResults(EVENTS) {
  const { rows } = await db.query(`select s.workout_id, s.value, r.id reg, r.pub, r.event_id, r.div_id, r.team, r.person, r.publish
    from scores s join registrations r on r.id=s.reg_id where s.state='accepted' order by s.created_at`);
  const registrations = (await db.query(`select id, pub, event_id, div_id, team, person, publish from registrations where status in ${ACTIVE} order by created_at`)).rows;
  const members = registrations.filter(r=>r.team);
  const RES = {};
  // Published non-permanent starts display their registered athletes and teams
  // immediately, even before judges enter the first accepted result.
  for (const r of registrations) {
    const ev=EVENTS.find(e=>e.id===r.event_id);
    if (!ev || ev.status==="draft" || ev.permanent) continue;
    const div=(ev.divisions||[]).find(d=>d.id===r.div_id);
    if (!div) continue;
    const key=`${ev.id}:${div.id}`, map=RES[key] ||= new Map();
    const isTeam=div.type==="team" && r.team;
    const rk=isTeam?"T:"+r.team:"R:"+r.id;
    if (map.has(rk)) continue;
    const wl=divWorkoutsSrv(ev,div.id);
    if (isTeam) {
      const ms=members.filter(m=>m.event_id===r.event_id && m.div_id===r.div_id && m.team===r.team);
      map.set(rk,{n:r.team,a:canonGym(r.person.affiliate),team:ms.map(displayName),memberClubs:ms.map(m=>canonGym(m.person.affiliate)||"Без клуба"),k:ms.map(m=>m.pub),r:wl.map(()=>null)});
    } else {
      map.set(rk,{n:displayName(r),a:canonGym(r.person.affiliate),k:[r.pub],r:wl.map(()=>null)});
    }
  }
  for (const s of rows) {
    const ev = EVENTS.find(e => e.id === s.event_id); if (!ev) continue;
    const div = (ev.divisions || []).find(d => d.id === s.div_id); const w = (ev.workouts || []).find(x => x.id === s.workout_id);
    if (!div || !w) continue;
    const dw = divWorkoutsSrv(ev, div.id), wl = ev.permanent ? dw.filter(x => x.month === w.month) : dw;
    const idx = wl.findIndex(x => x.id === w.id); if (idx < 0) continue;
    const key = ev.permanent ? `${ev.id}@${w.month}:${div.id}` : `${ev.id}:${div.id}`;
    const map = RES[key] ||= new Map();
    const isTeam = div.type === 'team' && s.team;
    const rk = isTeam ? 'T:' + s.team : 'R:' + s.reg;
    if (!map.has(rk)) {
      if (isTeam) {
        const ms = members.filter(m => m.event_id === s.event_id && m.div_id === s.div_id && m.team === s.team);
        map.set(rk, { n: s.team, a: canonGym((ms[0] || s).person.affiliate), team: ms.map(displayName), memberClubs: ms.map(m=>canonGym(m.person.affiliate)||"Без клуба"), k: ms.map(m => m.pub), r: wl.map(() => null) });
      } else {
        map.set(rk, { n: displayName(s), a: canonGym(s.person.affiliate), k: [s.pub], r: wl.map(() => null) });
      }
    }
    map.get(rk).r[idx] = s.value;
  }
  const out = {};
  for (const k in RES) out[k] = [...RES[k].values()];
  return out;
}

/* ---------- auth ---------- */
async function sessionOf(req) {
  const sid = cookies(req).sid; if (!sid) return null;
  const { rows } = await db.query('select u.* from sessions s join users u on u.id=s.user_id where s.token_hash=$1 and s.expires_at>now()', [sha(sid)]);
  if (!rows.length) return null;
  const u = rows[0];
  u.kids = await kidsOf(u.id);
  const staff=(await db.query('select role,name from staff where email=$1',[u.email])).rows[0];
  u.role = isOwner(u.email) ? 'owner' : staff?.role || 'athlete';
  u.staffName = staff?.name;
  return u;
}
const need = (u, ...roles) => {
  if (!u) throw new HttpError(401, 'Войдите на сайт');
  if (roles.length && !roles.includes(u.role)) throw new HttpError(403, 'Нет доступа');
};

async function logConsent(req, subject, kind, ref) {
  await db.query('insert into consents(subject, kind, version, ip, ua, ref) values ($1,$2,$3,$4,$5,$6)',
    [subject, kind, DOC_VERSION, ipOf(req), str(req.headers['user-agent'], 300), ref || null]);
}

/* ---------- validation of stored person data ---------- */
const GENDERS = ['M', 'F'];
const nm = (v, max) => str(v, max).replace(/[<>"`\\]/g, '');
const ADULT_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'], KID_SIZES = ['104', '110', '116', '122', '128', '134', '140', '146', '152', '158', '164', 'XS', 'S', 'M'];
function cleanPerson(p, kid) {
  p = p || {};
  const o = {
    first: nm(p.first, 60), last: nm(p.last, 60), gender: GENDERS.includes(p.gender) ? p.gender : 'M',
    dob: /^\d{4}-\d{2}-\d{2}$/.test(p.dob || '') ? p.dob : '', affiliate: canonGym(nm(p.affiliate, 80)),
  };
  o.print = (nm(p.print, 60) || `${o.first} ${o.last}`).toUpperCase();
  o.size = (kid ? KID_SIZES : ADULT_SIZES).includes(p.size) ? p.size : '';
  if (!kid) Object.assign(o, { phone: str(p.phone, 30), tg: str(p.tg, 40), emName: nm(p.emName, 80), emPhone: str(p.emPhone, 30) });
  else o.id = /^kid[a-z0-9]{1,16}$/.test(p.id || '') ? p.id : 'kid' + rnd(8, 'abcdefghijklmnopqrstuvwxyz0123456789');
  return o;
}
/* ---------- children: one card per child, shared by up to 3 adults ---------- */
const normName = s => String(s || '').toLowerCase().replace(/ё/g, 'е').trim().replace(/\s+/g, ' ');
const kidKey = k => `${normName(k.last)}|${normName(k.first)}|${k.dob || ''}`;
const KID_GUARDIANS_MAX = 3;
async function kidsOf(uid, q = (...a) => db.query(...a)) {
  return (await q(`select k.*, (select count(*)::int from kid_guardians g2 where g2.kid_id=k.id) n from kids k join kid_guardians g on g.kid_id=k.id
    where g.user_id=$1 and k.owner_user is null order by g.created_at, k.created_at`, [uid])).rows
    .map(k => ({ id: k.id, first: k.first, last: k.last, gender: k.gender, dob: k.dob, affiliate: k.affiliate, size: k.size || '', print: k.print || `${k.first} ${k.last}`.toUpperCase(), shared: k.n - 1 }));
}
async function mergeKids(q, keep, drop) {
  if (keep === drop) return;
  await q('insert into kid_guardians (kid_id, user_id, created_at) select $1, user_id, created_at from kid_guardians where kid_id=$2 on conflict do nothing', [keep, drop]);
  await q('update registrations set who=$1 where who=$2', [keep, drop]);
  await q('delete from kids where id=$1', [drop]);
}
const kidDupMsg = k => `${k.first} ${k.last} (${k.dob.split('-').reverse().join('.')}) уже есть на сайте — ребёнка добавил другой взрослый. Попросите его прислать вам приглашение: Профиль → ребёнок → «Пригласить второго взрослого». Тогда ребёнок появится и у вас, без дубля.`;
function ageOn(dob, date) {
  const [y, m, d] = dob.split('-').map(Number); const [Y, M, D] = date.split('-').map(Number);
  return Y - y - ((M < m || (M === m && D < d)) ? 1 : 0);
}

function promoCheck(PROMOS, used, code, ev, price) {
  const c = str(code, 40).toUpperCase(); if (!c) return { err: 'Введите промокод' };
  const p = (PROMOS || []).find(x => x.code === c);
  if (!p) return { err: 'Такого промокода нет' };
  if (p.event !== 'all' && p.event !== ev.id) return { err: 'Промокод не действует на этот старт' };
  if (p.until && today() > p.until) return { err: 'Срок действия промокода истёк' };
  if (p.limit && (used[c] || 0) >= p.limit) return { err: 'Промокод уже использован максимальное число раз' };
  const off = p.kind === 'pct' ? Math.round(price * p.value / 100) : Math.min(price, p.value);
  return { code: c, off, label: p.kind === 'pct' ? `${p.value}%` : `${p.value} ₽` };
}
async function promoUsed(q = db.query.bind(db)) {
  const { rows } = await q(`select promo, count(*)::int n from registrations where promo is not null and promo<>'' and status in ${ACTIVE} group by 1`);
  return Object.fromEntries(rows.map(r => [r.promo, r.n]));
}

/* ---------- API ---------- */
const routes = [];
const route = (method, pattern, fn, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, opts });

route('GET', '/api/health', async () => ({ ok: true }));
/* Dedicated RECORD RACE standings. Each edition keeps its own accepted results. */
async function raceData(events) {
  const ids = JSON.stringify(events.map(event => event.id));
  const registrations = (await db.query(
    `select id, pub, event_id, div_id, who, user_id, athlete_user, person, team, status, team_role
    from registrations where event_id in (select jsonb_array_elements_text($1::jsonb))
    and (status in ${ACTIVE} or exists (select 1 from scores s where s.reg_id=registrations.id and s.state='accepted'))
    order by created_at`, [ids])).rows;
  const scores = (await db.query(
    `select s.reg_id, s.workout_id, s.value, s.state from scores s join registrations r on r.id=s.reg_id
    where r.event_id in (select jsonb_array_elements_text($1::jsonb)) and s.state='accepted' order by s.created_at`, [ids])).rows;
  return { registrations, scores };
}
const publishedRaces = events => events.filter(event => isRace(event) && event.status !== 'draft');
route('GET', '/api/race/leaderboard/:id', async (req, res, u, body, params) => {
  const events = (await rawContent()).EVENTS || [];
  const event = events.find(e => e.id === params.id);
  if (!isRace(event) || (event.status === 'draft' && !['owner','admin'].includes(u?.role))) {
    throw new HttpError(404, 'Лидерборд гонки не найден');
  }
  if (event.status === 'draft') {
    const { registrations, scores } = await raceData([event]);
    return raceBoard(event, registrations, scores);
  }
  const published = publishedRaces(events);
  const { registrations, scores } = await raceData(published);
  return raceHistory(published, registrations, scores).boards.get(event.id);
});

route('GET', '/api/race/history/:registration', async (req, res, u, body, params) => {
  need(u);
  const order = (await myOrders(u.id)).find(r => r.id === params.registration);
  return raceResultForOrder(order);
});
route('GET','/api/admin/race/history/:registration',async(req,res,u,body,params)=>{
  need(u,'owner','admin');
  const order=(await db.query('select id,pub,event_id as event,div_id as div from registrations where id=$1',[params.registration])).rows[0];
  return raceResultForOrder(order);
});
async function raceResultForOrder(order) {
  if (!order) throw new HttpError(404, 'Результат не найден');
  const events = publishedRaces((await rawContent()).EVENTS || []);
  const event = events.find(e => e.id === order.event);
  if (!event) throw new HttpError(404, 'Результат не найден');
  const { registrations, scores } = await raceData(events);
  const index = raceHistory(events, registrations, scores);
  const division = index.boards.get(event.id).divisions.find(d => d.id === order.div);
  const row = division?.entries.find(r => r.publicId.includes(order.pub));
  if (!row || row.seconds === null) throw new HttpError(404, 'Результат пока не опубликован');
  const categoryRegs = registrations.filter(reg => reg.event_id === event.id && reg.div_id === division.id);
  const ownPubs = new Set(row.publicId);
  const ownRegs = categoryRegs.filter(reg => ownPubs.has(reg.pub)).map(reg => reg.id);
  let splits = { stages: [], running: null, penalties: [], runPenalty: 0 };
  let comments = {};
  if (ownRegs.length) {
    comments = (await db.query(`select race_comments from registrations
      where id in (select jsonb_array_elements_text($1::jsonb)) and race_comments is not null
      order by id limit 1`, [JSON.stringify(ownRegs)])).rows[0]?.race_comments || {};
    const { rows } = await db.query(`select p.reg_id, p.created_at::text as version, p.protocol->'stages' as stages,
      p.protocol->'penalties' as penalties, p.protocol->'penaltyTotal' as "penaltyTotal"
      from race_protocols p join registrations r on r.id=p.reg_id
      where p.event_id=$1 and r.div_id=$2 and exists (
        select 1 from race_protocols own where own.event_id=p.event_id and own.reg_id in
          (select jsonb_array_elements_text($3::jsonb))
      ) order by p.created_at,p.reg_id`, [event.id, division.id, JSON.stringify(ownRegs)]);
    for (const protocol of rows) {
      if (ownRegs.includes(protocol.reg_id)) protocol.missedRuns=penaltyRuns(protocol,comments);
    }
    splits = raceStageResults(row, division.entries, categoryRegs, rows);
  }
  return {
    event: event.name, category: division.name, level: division.level, row,
    history: index.forRegistration(order.id),
    runMeters: division.kind === "first" ? 500 : 1000,
    ...splits, comments:stageComments(comments), extraLaps:comments.extraLaps || []
  };
}

/* RECORD RACE heat planner — separate from CrossFit results. */
const raceHeatEvent = async id => {
 const ev=((await rawContent()).EVENTS||[]).find(e=>e.id===id);
 if(!ev||ev.id!==raceHeats.EVENT_ID)throw new HttpError(404,'Заходы гонки не найдены');
 return ev;
};
const raceHeatRegistrations = async (ev,q=db.query.bind(db)) =>
 (await q(`select id, pub, event_id, div_id, person, team, status, paid, due, waiver, who, user_id, athlete_user, created_at from registrations where event_id=$1 and status in ${ACTIVE} order by created_at,id`,[ev.id])).rows;
const raceHeatAllowed = async (u,event)=>!!u&&(['owner','admin'].includes(u.role)||(await headJudgeEvents(u)).includes(event));
async function manualRaceStarts(ev){
 if(!manualFinish.enabled(ev))return {};
 const saved=(await db.query('select plan from race_heat_plans where event_id=$1',[ev.id])).rows[0]?.plan;
 if(!saved||!Object.values(saved.published||{}).some(Boolean))return {};
 const board=raceHeats.build(ev,await raceHeatRegistrations(ev),saved);
 return Object.fromEntries(Object.entries(board.days).filter(([day])=>board.published[day])
  .flatMap(([day,rows])=>rows.filter(row=>row.locked&&!row.team&&manualFinish.allows(ev,row.divId,{type:'time'}))
   .map(row=>[row.ids[0],{start:row.start,firstStart:board.publishedStart[day]}])));
}
// The published snapshot is incrementally extended for new registrants only. Existing
// wave/time/number allocations remain locked, even if a participant cancels.
async function raceHeatView(ev,u,{officialOnly=false,publishedOnly=false}={}){
 return db.tx(async q=>{
  await q('select pg_advisory_xact_lock(hashtext($1))',['race-heats:'+ev.id]);
  const prior=(await q('select plan from race_heat_plans where event_id=$1',[ev.id])).rows[0]?.plan||{};
  let cfg=raceHeats.settingsFor(ev,prior),regs=await raceHeatRegistrations(ev,q);
  const board=raceHeats.build(ev,regs,cfg);
  let dirtyPlan=false;
  for(const [day,rows] of Object.entries(board.days))if(cfg.published[day]){
   for(const row of rows)if(!cfg.assignments[row.key]){
    cfg.assignments[row.key]={day,wave:row.wave,lane:row.lane,number:row.number};
    cfg.publishedWaves[day]=board.waves[day];
    dirtyPlan=true;
   }
  }
  if(dirtyPlan){
   cfg.revision++;
   await q("insert into race_heat_plans(event_id,plan,updated_by) values($1,$2,$3) on conflict(event_id) do update set plan=excluded.plan,updated_at=now(),updated_by=excluded.updated_by",
     [ev.id,JSON.stringify(cfg),'auto-assignment']);
  }
  if(officialOnly)return board;
  const canManage=!publishedOnly&&await raceHeatAllowed(u,ev.id);
  const result=raceHeats.build(ev,regs,cfg,canManage);
  if(canManage){
    const people=new Map(regs.map(r=>[r.id,r.person]));
    result.pendingDays=[...new Set([...Object.values(cfg.pendingMoves).map(a=>a.day),...result.recalculatedDays])];
    result.hasUnpublishedChanges=result.pendingDays.length>0;
    for(const rows of Object.values(result.days)){
      for(const row of rows){
        if(row.team){
          row.persons=row.persons.map(({person})=>({person:{first:person?.first,last:person?.last}}));
        }else{
          const person=people.get(row.ids[0]);
          row.timingName=[person?.first,person?.last].filter(Boolean).join(' ').trim()||row.name;
        }
      }
    }
    result.vacancies=Object.fromEntries(Object.entries(board.days).filter(([day])=>cfg.published[day]).map(([day,rows])=>{
     const occupied=new Set(rows.map(row=>row.wave+'|'+row.lane));
     return [day,[...new Map(Object.values(cfg.assignments).filter(a=>a.day===day&&!occupied.has(a.wave+'|'+a.lane))
      .map(a=>[a.wave+'|'+a.lane,{wave:a.wave,lane:a.lane,number:a.number}])).values()]];
    }));
  }else{
   result.hasUnpublishedChanges=false;
   result.days=Object.fromEntries(Object.entries(result.days).filter(([day])=>cfg.published[day]));
   result.breaks=Object.fromEntries(Object.entries(result.breaks).filter(([day])=>cfg.published[day]));
   for(const key of ['order','start','pending','payment','publishedPayment','rules','publishedRules','publishedStart','recalculatedDays','maxWave','divisionsByDay','unplacedByDay'])delete result[key];
   const kids=new Set((u?.kids||[]).map(k=>k.id));
   const own=new Set(u?regs.filter(r=>String(r.user_id)===String(u.id)||String(r.athlete_user)===String(u.id)||kids.has(r.who)).map(r=>r.id):[]);
   result.days=Object.fromEntries(Object.entries(result.days).map(([day,rows])=>[day,rows.map(x=>({name:x.name,divId:x.divId,day:x.day,size:x.size,wave:x.wave,lane:x.lane,start:x.start,number:x.number,team:x.team,myIds:x.ids.filter(id=>own.has(id))}))]));
  }
  delete result.waves;
  return result;
 });
}
async function raceHeatsForOrders(regs){
 const ownRace=regs.filter(r=>r.event_id===raceHeats.EVENT_ID&&['new','paid'].includes(r.status));
 const personal=new Map();
 if(!ownRace.length)return personal;
 const {rows:[saved]}=await db.query('select plan from race_heat_plans where event_id=$1',[raceHeats.EVENT_ID]);
 if(!Object.values(saved?.plan?.published||{}).some(Boolean))return personal;
 const ev=((await rawContent()).EVENTS||[]).find(e=>e.id===raceHeats.EVENT_ID);
 if(!ev)return personal;
 const ids=new Set(ownRace.map(r=>r.id));
 for(const reg of ownRace){
  const division=ev.divisions.find(d=>d.id===reg.div_id);
  if(division&&saved.plan.published[raceHeats.dayOf(ev,division)])personal.set(reg.id,{state:'unassigned'});
 }
 let plan=raceHeats.build(ev,await raceHeatRegistrations(ev),saved.plan);
 // Normally the official allocation is already saved. Allocate late eligible orders under the existing lock.
 const publishedRows=board=>Object.entries(board.days).filter(([day])=>board.published[day]).flatMap(([,rows])=>rows);
 if(publishedRows(plan).some(row=>!row.locked&&row.ids.some(id=>ids.has(id)))){
  plan=await raceHeatView(ev,null,{officialOnly:true});
 }
 for(const row of publishedRows(plan)){
  const {day,start,wave,lane,number}=row;
  for(const id of row.ids)if(ids.has(id))personal.set(id,{state:'assigned',day,start,wave,lane,number});
 }
 return personal;
}
const raceProtocolEvent = async id => {
  const event=((await rawContent()).EVENTS||[]).find(e=>e.id===id);
  if(!isRace(event))throw new HttpError(404,'Гонка не найдена');
  return event;
};

// Keep notes separate from imported PDF data and private judging notes.
function penaltyRuns(protocol,comments) {
  const count=racePenalties(protocol).runPenalty/180;
  const saved=comments.missedRuns;
  if (saved && saved.reg===protocol.reg_id && saved.version===protocol.version && saved.runs.length===count) return saved.runs;
  return Array(count).fill(null);
}
function stageComments({extraLaps,missedRuns,...notes}) { return notes; }
async function raceComments(req,res,u,body,{id,reg}) {
  need(u,'owner','admin');
  const ev = await raceProtocolEvent(id);
  const target = (await db.query('select div_id,team from registrations where id=$1 and event_id=$2',[reg,id])).rows[0];
  if (!target) throw bad('Заявка не найдена');
  const team = ev.divisions.find(d=>d.id===target.div_id)?.type==='team' && target.team;
  const { rows } = await db.query(`select id,race_comments from registrations
    where event_id=$1 and div_id=$2 and (id=$3 or (lower(trim(team))=lower(trim($4)) and status in ${ACTIVE}))
    order by race_comments is null,id`, [id,target.div_id,reg,team || null]);
  const current = rows[0];
  if (!current) throw bad('Заявка не найдена');
  const comments = current.race_comments || {};
  const saved = (await db.query(`select reg_id,created_at::text as version,protocol->'stages' as stages,
      protocol->'penalties' as penalties,protocol->'penaltyTotal' as "penaltyTotal"
      from race_protocols where event_id=$1
      and reg_id in (select jsonb_array_elements_text($2::jsonb)) order by created_at,reg_id`,
      [id, JSON.stringify(rows.map(r=>r.id))])).rows;
  const protocol=saved.find(p=>p.stages?.some(s=>s.run>0||s.stationTime>0)) || saved[0];
  const missedRuns=protocol?penaltyRuns(protocol,comments):[];
  const revision=sha(JSON.stringify([current.id,comments,protocol?.reg_id,protocol?.version]));
  if (req.method==='GET') {
    return {comments:stageComments(comments),extraLaps:comments.extraLaps || [],revision,missedRuns,
      runMeters:/^race26-first-[fm]$/.test(divisionCode(target.div_id))?500:1000,
      stations:(protocol?.stages || []).map(s=>s.station)};
  }
  if (!body.comments || typeof body.comments!=='object' || Array.isArray(body.comments)) throw bad('Проверьте комментарии');
  const next = {};
  for (const [key,value] of Object.entries(body.comments)) {
    if (!/^[1-8]$/.test(key) || typeof value!=='string' || value.length>240) throw bad('Проверьте номер этапа и длину комментария');
    const text = value.replace(/\s+/g,' ').trim();
    if (text) next[key] = text;
  }
  const laps = body.extraLaps===undefined ? comments.extraLaps || [] : body.extraLaps;
  if (!Array.isArray(laps) || laps.length>8 || laps.some(n=>!Number.isInteger(n)||n<1||n>8))
    throw bad('Проверьте участки с лишним кругом');
  if (laps.length) next.extraLaps=[...new Set(laps)].sort();
  const runs=body.missedRuns===undefined?missedRuns:body.missedRuns;
  if (!Array.isArray(runs)||runs.length!==missedRuns.length||runs.some(n=>n!==null&&(!Number.isInteger(n)||n<1||n>8)))
    throw bad('Выберите участок для каждого пропуска или оставьте его неуказанным');
  if (runs.some(Boolean)) next.missedRuns={reg:protocol.reg_id,version:protocol.version,runs};
  if (revision!==body.revision || !(await db.query(`update registrations set race_comments=$2::jsonb
    where id=$1 and event_id=$3 and race_comments is not distinct from $4::jsonb returning id`,
    [current.id, Object.keys(next).length ? JSON.stringify(next) : null,id,current.race_comments])).rows.length)
    throw new HttpError(409,'Комментарии изменились. Откройте их заново');
  return {comments:stageComments(next),extraLaps:next.extraLaps || []};
}
route('GET','/api/admin/race-comments/:id/:reg',raceComments);
route('PUT','/api/admin/race-comments/:id/:reg',raceComments);

route('GET','/api/admin/race-protocols/:id',async(req,res,u,body,{id})=>{
  need(u,'owner','admin');
  const ev=await raceProtocolEvent(id);
  return protocolCandidates(ev,db.query.bind(db));
});
async function protocolCandidates(ev,q){
  const id=ev.id;
  const regs=await raceHeatRegistrations(ev,q);
  const plan=(await q('select plan from race_heat_plans where event_id=$1',[id])).rows[0]?.plan;
  const numbers=new Map();
  // Use stored numbers in the admin importer, including unpublished assignments.
  if(plan){
    const board=raceHeats.build(ev,regs,raceHeats.settingsFor(ev,plan));
    for(const entry of Object.values(board.days).flat()){
      const assigned=plan.assignments?.[entry.key];
      if(assigned?.number){
        for(const regId of entry.ids)numbers.set(regId,{number:String(assigned.number),start:entry.start});
      }
    }
  }
  const divisions=new Map(ev.divisions.map(d=>[d.id,d]));
  const teams=new Map(),candidates=[];
  for(const r of regs){
    const d=divisions.get(r.div_id);
    const c={id:r.id,name:displayName(r),number:'',...numbers.get(r.id),category:d?.name||'',team:r.team||'',paid:r.status==='paid',runMeters:/^race26-first-[fm]$/.test(divisionCode(r.div_id))?500:1000};
    if(d?.type!=='team'||!r.team?.trim()){candidates.push(c);continue;}
    const key=d.id+'|'+r.team.trim().toLocaleLowerCase('ru');
    if(!teams.has(key)){
      const team={...c,name:r.team,team:'',members:[],names:[],size:Number(d.size)||2};
      teams.set(key,team);
      candidates.push(team);
    }
    const team=teams.get(key);
    team.members.push(c.id);
    team.names.push(c.name);
    if(c.paid&&!team.paid){team.id=c.id;team.paid=true;}
  }
  const saved=(await q('select reg_id,protocol,filename,created_at::text as revision from race_protocols where event_id=$1 order by created_at,reg_id',[id])).rows;
  return {event:ev.name,candidates,saved};
}
route('POST','/api/admin/race-protocols/:id',async(req,res,u,body,{id})=>{
  need(u,'owner','admin');
  const ev=await raceProtocolEvent(id);
  const regId=str(body.regId,100);
  if(!regId)throw bad('Выберите заявку');
  let protocol,pdf;
  try { protocol=cleanProtocol(body.protocol); pdf=cleanPdf(body.pdf); }
  catch(e){throw bad(e.message);}
  const filename=str(body.filename,180)||'protocol.pdf';
  const fingerprint=sha(JSON.stringify(protocol));
  const official=body.saveTime===true;
  const output=await db.tx(async q=>{
    await q('select pg_advisory_xact_lock(hashtext($1))',['race-import:'+id]);
    await q('select pg_advisory_xact_lock(hashtext($1))',['race-pdf:'+id+':'+sha(pdf)]);
    const duplicate=(await q('select 1 from race_protocols where event_id=$1 and reg_id<>$2 and pdf=$3 limit 1',[id,regId,pdf])).rows[0];
    if(duplicate)throw new HttpError(409,'Этот PDF уже привязан к другой заявке');
    const reg=(await q('select div_id,status from registrations where id=$1 and event_id=$2 and status in '+ACTIVE+' for update',[regId,id])).rows[0];
    if(!reg)throw new HttpError(404,'Действующая заявка на этот старт не найдена');
    const {candidates,saved:linked}=await protocolCandidates(ev,q);
    const team=candidates.find(c=>c.members?.includes(regId));
    if(team&&linked.some(row=>team.members.includes(row.reg_id)&&row.reg_id!==regId))
      throw new HttpError(409,'У команды уже есть протокол');
    if(body.batch===true){
      const {teamMatch}=await import('./public/protocols/match.mjs');
      const match=teamMatch(protocol,candidates,linked,filename);
      if(match.reason||match.candidate?.id!==regId||official)
        throw new HttpError(409,match.reason||'Проверьте команду вручную');
    }
    let workout, value;
    if(official){
      if(reg.status!=='paid')throw bad('Итоговое время можно внести после оплаты');
      const workouts=divWorkoutsSrv(ev,reg.div_id);
      if(workouts.length!==1||workouts[0].type!=='time')throw bad('В категории должно быть одно задание на время');
      workout=workouts[0].id;
      value=checkValue('time',protocol.total);
    }
    const result=await q(
      'insert into race_protocols(event_id,reg_id,fingerprint,protocol,filename,pdf,created_by) values ($1,$2,$3,$4,$5,$6,$7) '+
      'on conflict do nothing returning reg_id,protocol,filename,created_at::text as revision',
      [id,regId,fingerprint,JSON.stringify(protocol),filename,pdf,u.email]);
    let saved=result.rows[0];
    if(!saved){
      saved=(await q('select reg_id,protocol,filename,created_at::text as revision from race_protocols where event_id=$1 and reg_id=$2 and fingerprint=$3',
        [id,regId,fingerprint])).rows[0];
      if(!saved)throw new HttpError(409,'Протокол уже привязан или у этой заявки есть другой протокол. Сохранённые данные не изменились.');
    }
    if(!official)return {saved};
    const inserted=await q(`insert into scores(reg_id,workout_id,value,state,reviewed_by) values ($1,$2,$3,'accepted',$4)
      on conflict (reg_id,workout_id) do nothing returning id,reg_id,workout_id,value,state`,
      [regId,workout,JSON.stringify(value),u.email]);
    const score=inserted.rows[0]||(await q('select id,reg_id,workout_id,value,state from scores where reg_id=$1 and workout_id=$2',[regId,workout])).rows[0];
    if(score?.state!=='accepted'||score.value!==value)
      throw new HttpError(409,'У заявки уже есть результат. Снимите отметку, чтобы сохранить только PDF, или измените время в таблице результатов.');
    return {saved,score:scoreOut(score)};
  });
  if(output.score)dirty();
  return output;
});
route('DELETE','/api/admin/race-protocols/:id/:reg',async(req,res,u,body,{id,reg})=>{
  need(u,'owner','admin');
  await raceProtocolEvent(id);
  const revision=str(new URL(req.url,'http://local').searchParams.get('revision'),80);
  if(!revision)throw bad('Откройте сохранённый протокол заново');
  const removed=await db.query('delete from race_protocols where event_id=$1 and reg_id=$2 and created_at::text=$3 returning reg_id',[id,reg,revision]);
  if(!removed.rows.length)throw new HttpError(409,'Протокол уже удалён или изменился. Обновите страницу.');
  return {ok:true};
});
route('GET','/api/admin/race-protocol-file/:id/:reg',async(req,res,u,body,{id,reg})=>{
  need(u,'owner','admin');
  const row=(await db.query('select pdf from race_protocols where event_id=$1 and reg_id=$2',[id,reg])).rows[0];
  if(!row)throw new HttpError(404,'Протокол не найден');
  res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="protocol.pdf"','Cache-Control':'no-store'});
  res.end(Buffer.from(row.pdf,'base64'));
});

route('GET','/api/race/heats/:id',async(req,res,u,body,params)=>{
 const ev=await raceHeatEvent(params.id);
 const publishedOnly=new URL(req.url,'http://localhost').searchParams.get('view')==='public';
 if(publishedOnly&&ev.status==='draft')throw new HttpError(404,'Заходы гонки не найдены');
 return raceHeatView(ev,u,{publishedOnly});
});
route('POST','/api/admin/race/heats/:id',async(req,res,u,body,params)=>{
 need(u);
 const ev=await raceHeatEvent(params.id);
 if(!await raceHeatAllowed(u,ev.id))throw new HttpError(403,'Нет доступа к заходам этого старта');
 return db.tx(async q=>{
  await q('select pg_advisory_xact_lock(hashtext($1))',['race-heats:'+ev.id]);
  const old=(await q('select plan from race_heat_plans where event_id=$1',[ev.id])).rows[0]?.plan||{};
  let cfg=raceHeats.settingsFor(ev,old), regs=await raceHeatRegistrations(ev,q);
  const action=String(body.action||'');
  if(body.revision!==undefined&&body.revision!==cfg.revision)throw new HttpError(409,'Заходы изменились. Обновите список и повторите');
  if(action==='configure'){
   if(body.payment!==undefined){
    if(!raceHeats.validPayment(body.payment))throw bad('Выберите оплаченные и/или неоплаченные заявки');
    cfg.payment={paid:body.payment.paid,unpaid:body.payment.unpaid};
   }
   if(Array.isArray(body.order)){
    const ids=ev.divisions.map(d=>d.id);
    if(body.order.length!==ids.length||new Set(body.order).size!==ids.length||body.order.some(id=>!ids.includes(id)))throw bad('Порядок должен содержать каждую категорию ровно один раз');
    cfg.order=body.order;
   }
   if(body.day!==undefined){
    if(typeof body.day!=='string'||!Object.hasOwn(cfg.start,body.day))throw bad('Неверный день старта');
    if(raceHeats.parseTime(body.time)===null)throw bad('Время должно быть в формате 09:00');
    cfg.start[body.day]=body.time;
   }
  }else if(action==='recalculate'){
   try{cfg=raceHeats.recalculate(ev,regs,cfg,String(body.day||''),body.time);}
   catch(e){throw bad(e.message);}
  }else if(action==='configureTiming'){
   try{cfg=raceHeats.configureRules(ev,cfg,String(body.day||''),body.rules);}
   catch(e){throw bad(e.message);}
  }else if(action==='move'){
   try{cfg=raceHeats.move(ev,regs,cfg,String(body.key||''),String(body.day||''),Number(body.wave),Number(body.lane),String(body.swapKey||''));}
   catch(e){throw bad(e.message);}
  }else if(action==='moveDivision'){
   try{cfg=raceHeats.moveDivision(ev,regs,cfg,String(body.day||''),String(body.divId||''),Number(body.wave));}
   catch(e){throw bad(e.message);}
  }else if(action==='publishChanges'){
   try{cfg=raceHeats.publishChanges(ev,regs,cfg,String(body.day||''));}
   catch(e){throw bad(e.message);}
  }else if(action==='publishReady'){
   try{cfg=raceHeats.publishReady(ev,regs,cfg,body.days);}
   catch(e){throw bad(e.message);}
  }else if(action==='publish'){
   const day=String(body.day||'');
   if(!(day in cfg.start))throw bad('Неверный день старта');
   try{cfg=raceHeats.publish(ev,regs,cfg,day,!!body.full);}
   catch(e){throw bad(e.message);}
  }else throw bad('Неизвестное действие');
  cfg.revision++;
  await q("insert into race_heat_plans(event_id,plan,updated_by) values($1,$2,$3) on conflict(event_id) do update set plan=excluded.plan,updated_at=now(),updated_by=excluded.updated_by",
    [ev.id,JSON.stringify(cfg),u.email]);
  return {ok:true,revision:cfg.revision};
 });
});

route('GET', '/api/content', async (req, res) => {
  const c = await publicContent();
  const variant = new URL(req.url,'http://localhost').searchParams.get('compact');
  let out;
  if (variant === '2') out = c.linked;
  else if (variant === '1') out = c.legacy ??= contentVariant(c.compact);
  else out = c.full ??= contentVariant(c.payload);
  if (req.headers['if-none-match'] === out.etag) { res.writeHead(304, { ETag: out.etag, Vary:'Accept-Encoding' }); res.end(); return undefined; }
  const gz = wantsGzip(req);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: out.etag, Vary: 'Accept-Encoding', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  res.end(gz ? out.gz : out.json);
  return undefined;
});

/* Published historical results whose participants registered before they had
 * an account: read-only name matching, never a database reassignment. */
async function unlinkedHistoryForPeople(people) {
  const candidates = people.filter(x => archiveHistory.profileKey(x.person));
  if (!candidates.length) return [];
  const events = ((await rawContent()).EVENTS || []).filter(e => e.status === 'ended' && !e.publishedArchive);
  if (!events.length) return [];
  const rows = (await db.query(`select pub, event_id, div_id, person, team from registrations
    where user_id is null and athlete_user is null and who in ('me','offline')
      and (status='paid' or exists (select 1 from scores s where s.reg_id=registrations.id and s.state='accepted'))
      and event_id in (select jsonb_array_elements_text($1::jsonb))`,
    [JSON.stringify(events.map(e => e.id))])).rows;
  return candidates.flatMap(x => archiveHistory.historyForLegacyRows(rows, x.person, events, x.who));
}

// The profile stores the given name and optional patronymic together.
const namePart = value => String(value || '').trim().replace(/\s+/g,' ').toLowerCase();
async function offlineMatches(q, uid, reg = null) {
  const profile = (await q('select profile from users where id=$1'+(reg?' for update':''), [uid])).rows[0]?.profile;
  if (!namePart(profile?.first) || !namePart(profile.last) || !/^\d{4}-\d{2}-\d{2}$/.test(profile.dob || '')) return [];
  const rows = (await q(`select r.id,r.event_id,r.div_id,r.person from registrations r
    where r.who='offline' and r.user_id is null and r.athlete_user is null
      and r.status in ${INTEAM} and r.person->>'dob'=$2 and ($3::text is null or r.id=$3)
      and not exists (select 1 from registrations own where ((own.user_id=$1 and own.who='me') or own.athlete_user=$1)
        and own.event_id=r.event_id and own.status in ${INTEAM})
    ${reg ? 'for update of r' : ''}`, [uid,profile.dob,reg])).rows;
  return rows.filter(r => ['first','last','patronymic'].every(k => namePart(profile[k]) === namePart(r.person[k])))
    .map(r => ({id:r.id,event:r.event_id,div:r.div_id}));
}

route('POST', '/api/regs/claim', async (req,res,u,body) => {
  need(u);
  const id = str(body.reg,30);
  if (!id) throw bad('Выберите заявку');
  await db.tx(async q => {
    await q('select pg_advisory_xact_lock(hashtext($1))', ['kids']);
    if (!(await offlineMatches(q,u.id,id)).length) throw bad('Заявка уже привязана или данные анкеты не совпадают');
    await q(`update registrations set user_id=$2, who='me', updated_by=$3 where id=$1`, [id,u.id,'linked:'+u.email]);
  });
  dirty();
  return {ok:true};
});

route('GET', '/api/session', async (req, res, u) => {
  if (!u) return { user: null, mailReady: mail.configured() || DEV_LOG_CODES };
  const orders = await myOrders(u.id);
  const claimable = await offlineMatches(db.query.bind(db),u.id);
  // Read-only historical results: resolved again on every login and after a
  // profile change, including children managed by this authenticated adult.
  const archivedHistory = [
    ...archiveHistory.historyForPerson(recordCup, u.profile || {}, 'self'),
    ...(u.kids || []).flatMap(k => archiveHistory.historyForPerson(recordCup, k, k.id)),
    ...(await unlinkedHistoryForPeople([
      { person: u.profile || {}, who: 'self' },
      ...(u.kids || []).map(k => ({ person: k, who: k.id })),
    ])),
  ];
  const scores = (await db.query('select reg_id, workout_id, value, video, state from scores where reg_id in (select jsonb_array_elements_text($1::jsonb))', [JSON.stringify(orders.map(o => o.id))])).rows;
  return {
    user: { email: u.email, role: u.role, headEvents:await headJudgeEvents(u), judgeEvents:await judgeEvents(u), profile: u.profile, kids: u.kids, avatar: u.avatar || '' },
    claimable,
    orders: orders.map(o => ['blocked', 'cancelled'].includes(o.status) ? o : { ...o, note: '' }), scores, archivedHistory,
    teams: await myTeams(u.id),
    crew: (await db.query('select id, event_id, role, status, avail, info from crew where user_id=$1 order by created_at', [u.id])).rows
      .map(c => ({ id: Number(c.id), event: c.event_id, role: c.role, status: c.status, withdrawn: c.status==='declined' && !!(c.info||{}).withdrawn, avail: c.avail || [] })),
  };
});
const ownRegistrations = `(user_id=$1 or athlete_user=$1 or (who <> 'me' and who in (select kid_id from kid_guardians where user_id=$1)))`;
async function raceFinishesForOrders(regs) {
  const finishes = new Map();
  if (!regs.length) return finishes;
  const ids = new Set(regs.map(r => r.event_id));
  const events = publishedRaces((await rawContent()).EVENTS || []).filter(e => ids.has(e.id));
  if (!events.length) return finishes;
  const { registrations, scores } = await raceData(events);
  const own = new Map(regs.map(r => [r.pub, r.id]));
  for (const event of events) {
    for (const division of raceBoard(event, registrations, scores).divisions) {
      for (const row of division.entries) {
        if (!row.complete || row.seconds === null) continue;
        for (const pub of row.publicId) {
          if (own.has(pub)) finishes.set(own.get(pub), {
            seconds: row.seconds, place: row.absolutePlace,
            ageGroup: row.ageGroup, agePlace: row.agePlace
          });
        }
      }
    }
  }
  return finishes;
}

async function myOrders(uid) {
  const regs=(await db.query(`select * from registrations where ${ownRegistrations} order by created_at`,[uid])).rows;
  const ops=(await db.query(`select f.* from financial_operations f where f.reg_id in
    (select id from registrations where ${ownRegistrations}) order by f.created_at desc,f.id desc`,[uid])).rows;
  const rows=new Map(finance.report(regs,ops).rows.map(r=>[r.id,r]));
  const finishes = await raceFinishesForOrders(regs);
  const heats=await raceHeatsForOrders(regs.filter(r => !finishes.has(r.id)));
  return regs.map(r=>{
    const f=rows.get(r.id);
    return { ...orderOut(r), mine: Number(r.user_id) === Number(uid),
      self: (r.who === 'me' && Number(r.user_id) === Number(uid)) || Number(r.athlete_user) === Number(uid),
      ...(finishes.has(r.id) ? {raceFinish:finishes.get(r.id)} : {}),
      ...(heats.has(r.id)?{raceHeat:heats.get(r.id)}:{}),
      finance: {state:f.state,paid:f.paid,refunded:f.refunded,balance:f.balance,debt:f.debt} };
  });
}
const orderOut = r => ({ waiver: r.waiver || '', role: r.team_role || null, note: r.note || '', id: r.id, pub: r.pub, event: r.event_id, div: r.div_id, who: r.who, person: r.person, team: r.team, size: r.size, promo: r.promo,
  price: r.price, due: r.due, paid: r.paid, status: r.status, date: new Date(r.created_at.getTime() + 8 * 3600e3).toISOString().slice(0, 10), publish: r.publish });

route('GET', '/api/challenge', async (req) => { logClientIpShape(req); const t = Date.now(), n = rnd(16); return { t, n, bits: POW_BITS, sig: powSig(t, n) }; });
route('POST', '/api/auth/code', async (req, res, u, body) => {
  const email = str(body.email, 254).toLowerCase();
  if (!isEmail(email)) throw bad('Проверьте email');
  if (!body.consent) throw bad('Нужно согласие на обработку персональных данных');
  try { checkHuman(body, 'login'); } catch (e) { if (e instanceof QuietOk) return { ok: true }; throw e; }
  ipLimit(req, 'code-ip', 60, 100000);
  siteCap('code-site', 200, 'Письма с кодом входа');
  limit('code-mail:' + email, 1, 55e3);
  limit('code-mail-h:' + email, 6, 3600e3);
  limit('code-mail-d:' + email, 20, 86400e3);
  const code = String(crypto.randomInt(100000, 1000000));
  await db.query(`insert into login_codes(email, code_hash, expires_at, attempts, sent_at) values ($1,$2, now()+interval '10 minutes', 0, now())
    on conflict (email) do update set code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, sent_at=now()`, [email, sha(email + ':' + code)]);
  if (mail.configured()) {
    try {
      await mail.send({ to: email, subject: 'Вход на сайт центра спорта «Рекорд»',
        text: `Здравствуйте!\n\nВаш код для входа на сайт центра спорта «Рекорд»: ${code}\n\nКод действует 10 минут. Если вы не запрашивали вход, просто не отвечайте на это письмо.\n\nЦентр спорта «Рекорд», Иркутск` });
    } catch (e) {
      console.error('mail error:', e.message, '|', mail.describe());
      unlimit('code-mail:' + email, 'code-mail-h:' + email, 'code-mail-d:' + email);
      throw new HttpError(502, /554|spam/i.test(e.message) ? 'Почтовый сервис не пропустил письмо с кодом. Мы уже знаем и чиним — попробуйте позже или напишите нам' : 'Не получилось отправить письмо. Попробуйте ещё раз через минуту');
    }
  } else if (DEV_LOG_CODES) {
    console.log(`[dev] login code for ${email.replace(/^(.).*(@.*)$/, '$1***$2')}: ${code}`);
  } else {
    throw new HttpError(503, 'Вход временно недоступен: почта сайта ещё не настроена');
  }
  return { ok: true };
});

route('POST', '/api/auth/verify', async (req, res, u, body) => {
  const email = str(body.email, 254).toLowerCase(), code = digits(body.code).slice(0, 6);
  ipLimit(req, 'verify-ip', 300, 6000);
  limit('verify-mail:' + email, 20, 3600e3);
  limit('verify-mail-d:' + email, 60, 86400e3);
  // count the attempt first, atomically: parallel guesses cannot slip past the 5-attempt limit
  const { rows } = await db.query('update login_codes set attempts=attempts+1 where email=$1 and expires_at>now() and attempts<5 returning *', [email]);
  const lc = rows[0];
  if (!lc) {
    const any = (await db.query('select attempts from login_codes where email=$1 and expires_at>now()', [email])).rows[0];
    throw bad(any ? 'Слишком много неверных попыток. Запросите новый код' : 'Код устарел. Запросите новый');
  }
  if (!crypto.timingSafeEqual(Buffer.from(lc.code_hash), Buffer.from(sha(email + ':' + code)))) throw bad('Неверный код');
  if ((await db.query('delete from login_codes where email=$1 and code_hash=$2 returning 1', [email, lc.code_hash])).rows.length === 0) throw bad('Код уже использован. Запросите новый');
  const user = (await db.query('insert into users(email) values ($1) on conflict (email) do update set email=excluded.email returning id, (xmax = 0) as created', [email])).rows[0];
  if (user.created) await logConsent(req, 'user:' + user.id, 'pd', 'account');
  const token = crypto.randomBytes(32).toString('base64url');
  await db.query(`insert into sessions(token_hash, user_id, expires_at) values ($1,$2, now()+interval '60 days')`, [sha(token), user.id]);
  const cookie = `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 86400}${secureCookie(req) ? '; Secure' : ''}`;
  send(res, 200, { ok: true }, { 'Set-Cookie': cookie });
  return undefined;
});

route('POST', '/api/auth/logout', async (req, res) => {
  const sid = cookies(req).sid; if (sid) await db.query('delete from sessions where token_hash=$1', [sha(sid)]);
  send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
  return undefined;
});

route('PUT', '/api/profile', async (req, res, u, body) => {
  need(u);
  await loadGyms();
  const profile = cleanPerson(body.profile, false);
  const inc = (Array.isArray(body.kids) ? body.kids : []).slice(0, 8).map(k => ({ ...cleanPerson(k, true), id: String((k || {}).id || '') })).filter(k => k.first && k.last);
  const keys = inc.map(kidKey);
  if (new Set(keys).size !== keys.length) throw bad('Один и тот же ребёнок указан дважды');
  await db.tx(async q => {
    await q('select pg_advisory_xact_lock(hashtext($1))', ['kids']);
    const cur = await kidsOf(u.id, q), curIds = new Set(cur.map(k => k.id)), keep = new Set();
    for (const k of inc) {
      const key = kidKey(k);
      let own = curIds.has(k.id) && !keep.has(k.id);
      const clash = (await q('select id from kids where match_key=$1 and owner_user is null and id <> $2', [key, own ? k.id : ''])).rows[0];
      if (clash && !curIds.has(clash.id)) throw bad(kidDupMsg(k));
      if (clash && !own) { k.id = clash.id; own = !keep.has(k.id); if (!own) throw bad('Один и тот же ребёнок указан дважды'); }
      if (own) {
        await q('update kids set first=$2, last=$3, gender=$4, dob=$5, affiliate=$6, print=$7, match_key=$8, size=$9 where id=$1', [k.id, k.first, k.last, k.gender, k.dob, k.affiliate, k.print, key, k.size || null]);
        keep.add(k.id);
      } else {
        const id = 'kid' + rnd(8, 'abcdefghijklmnopqrstuvwxyz0123456789');
        await q('insert into kids (id, first, last, gender, dob, affiliate, print, match_key, created_by, size) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [id, k.first, k.last, k.gender, k.dob, k.affiliate, k.print, key, u.id, k.size || null]);
        await q('insert into kid_guardians (kid_id, user_id) values ($1,$2)', [id, u.id]);
      }
    }
    for (const k of cur) if (!keep.has(k.id)) {
      await q('delete from kid_guardians where kid_id=$1 and user_id=$2', [k.id, u.id]);
      await q(`delete from kids where id=$1 and not exists (select 1 from kid_guardians where kid_id=$1) and not exists (select 1 from registrations where who=$1)`, [k.id]);
    }
    await q("update users set profile=$1::jsonb || jsonb_build_object('hiddenStarts', coalesce(profile->'hiddenStarts','[]'::jsonb)) where id=$2", [profile, u.id]);
    // a size changed in the profile reaches the athlete's current registrations (the ones still in play)
    const ended = JSON.stringify(((await rawContent()).EVENTS || []).filter(e => e.status === 'ended').map(e => e.id));
    const notEnded = `and event_id not in (select jsonb_array_elements_text($3::jsonb))`;
    if (profile.size) await q(`update registrations set size=$2 where user_id=$1 and who='me' and status in ${INTEAM} and coalesce(size,'')<>$2 ${notEnded}`, [u.id, profile.size, ended]);
    for (const k of await kidsOf(u.id, q)) if (k.size) await q(`update registrations set size=$2 where who=$1 and status in ${INTEAM} and coalesce(size,'')<>$2 ${notEnded}`, [k.id, k.size, ended]);
  });
  dirty();
  return { profile, kids: await kidsOf(u.id) };
});

route('PUT', '/api/profile/avatar', async (req, res, u, body) => {
  need(u);
  limit('avatar:' + u.id, 30, 3600e3);
  let data = body.data == null || body.data === '' ? null : String(body.data);
  if (data && (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 250 * 1024)) throw bad('Нужна картинка JPG до 200 КБ');
  await db.query('update users set avatar=$1 where id=$2', [data, u.id]);
  return { avatar: data || '' };
});

/* invite a second adult to a child's card, or hand the card over to the grown-up athlete */
async function myKid(u, id) {
  const k = (await db.query('select k.* from kids k join kid_guardians g on g.kid_id=k.id where g.user_id=$1 and k.id=$2 and k.owner_user is null', [u.id, str(id, 30)])).rows[0];
  if (!k) throw bad('Ребёнок не найден в вашем профиле');
  return k;
}
route('POST', '/api/kids/invite', async (req, res, u, body) => {
  need(u); limit('kid-invite:' + u.id, 20, 3600e3);
  const k = await myKid(u, body.kid);
  const n = (await db.query('select count(*)::int n from kid_guardians where kid_id=$1', [k.id])).rows[0].n;
  if (n >= KID_GUARDIANS_MAX) throw bad(`У ребёнка уже ${n} взрослых с доступом — больше добавить нельзя`);
  const token = rnd(24, 'abcdefghijkmnpqrstuvwxyz23456789');
  await db.query(`delete from kid_invites where expires_at < now()`);
  await db.query(`insert into kid_invites (token_hash, kid_id, from_user, kind, expires_at) values ($1,$2,$3,'guardian', now() + interval '7 days')`, [sha(token), k.id, u.id]);
  return { link: `${SITE_URL()}/#kid=${token}`, days: 7 };
});
route('POST', '/api/kids/transfer', async (req, res, u, body) => {
  need(u); limit('kid-transfer:' + u.id, 10, 3600e3);
  const k = await myKid(u, body.kid);
  if (!k.dob || ageOn(k.dob, today()) < 14) throw bad('Передать профиль можно, когда ребёнку исполнится 14 лет');
  const email = str(body.email, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Укажите email, на который ребёнок будет входить на сайт');
  if (email === u.email) throw bad('Нужен собственный email ребёнка, а не ваш');
  const token = rnd(24, 'abcdefghijkmnpqrstuvwxyz23456789');
  await db.query(`delete from kid_invites where kid_id=$1 and kind='transfer'`, [k.id]);
  await db.query(`insert into kid_invites (token_hash, kid_id, from_user, kind, email, expires_at) values ($1,$2,$3,'transfer',$4, now() + interval '14 days')`, [sha(token), k.id, u.id, email]);
  const link = `${SITE_URL()}/#kid=${token}`;
  let mailed = false;
  if (mail.configured()) {
    try {
      await mail.send({ to: email, subject: 'Рекорд: ваш профиль спортсмена', text: [`Здравствуйте, ${k.first}!`, '',
        'Взрослый, который вёл ваш профиль на сайте центра спорта «Рекорд», передаёт его вам — вместе со всей историей стартов и результатов.',
        `Чтобы принять, откройте ссылку и войдите на сайт с этим email (${email}):`, link, '', 'Ссылка действует 14 дней. Если вы не ждали это письмо — просто удалите его.'].join('\n') });
      mailed = true;
    } catch (e) { console.error('mail error:', e.message); }
  }
  return { link, mailed, days: 14 };
});
async function kidInvite(token) {
  const i = (await db.query('select i.*, k.first, k.last, k.dob, k.owner_user, u.profile from kid_invites i join kids k on k.id=i.kid_id left join users u on u.id=i.from_user where i.token_hash=$1 and i.expires_at > now()', [sha(str(token, 60))])).rows[0];
  if (!i || i.owner_user) throw bad('Приглашение устарело или уже использовано — попросите прислать новое');
  return i;
}
route('POST', '/api/kids/invite/info', async (req, res, u, body) => {
  need(u); limit('kid-accept:' + u.id, 30, 3600e3);
  const i = await kidInvite(body.token), p = i.profile || {};
  return { kind: i.kind, kid: `${i.first} ${i.last}`, from: `${p.first || ''} ${(p.last || '').slice(0, 1)}${p.last ? '.' : ''}`.trim(), email: i.kind === 'transfer' ? i.email : '',
    already: i.kind === 'guardian' && !!(await db.query('select 1 from kid_guardians where kid_id=$1 and user_id=$2', [i.kid_id, u.id])).rows[0] };
});
route('POST', '/api/kids/accept', async (req, res, u, body) => {
  need(u); limit('kid-accept:' + u.id, 30, 3600e3);
  const i = await kidInvite(body.token);
  let msg = '';
  await db.tx(async q => {
    await q('select pg_advisory_xact_lock(hashtext($1))', ['kids']);
    if (i.kind === 'guardian') {
      const has = (await q('select 1 from kid_guardians where kid_id=$1 and user_id=$2', [i.kid_id, u.id])).rows[0];
      if (!has) {
        const n = (await q('select count(*)::int n from kid_guardians where kid_id=$1', [i.kid_id])).rows[0].n;
        if (n >= KID_GUARDIANS_MAX) throw bad('У ребёнка уже максимум взрослых с доступом');
        await q('insert into kid_guardians (kid_id, user_id) values ($1,$2)', [i.kid_id, u.id]);
      }
      // the same child already added by this adult separately: merge it into the shared card
      const key = (await q('select match_key from kids where id=$1', [i.kid_id])).rows[0].match_key;
      for (const d of (await q('select k.id from kids k join kid_guardians g on g.kid_id=k.id where g.user_id=$1 and k.match_key=$2 and k.id<>$3', [u.id, key, i.kid_id])).rows) await mergeKids(q, i.kid_id, d.id);
      await q('delete from kid_invites where token_hash=$1', [i.token_hash]);
      msg = `${i.first} ${i.last} теперь в вашем профиле`;
    } else {
      if (u.email !== i.email) throw bad(`Это приглашение для ${i.email.replace(/^(.).*(@.*)$/, '$1***$2')}. Войдите на сайт с этим email`);
      await q('update kids set owner_user=$2 where id=$1', [i.kid_id, u.id]);
      await q('delete from kid_guardians where kid_id=$1', [i.kid_id]);
      await q('delete from kid_invites where kid_id=$1', [i.kid_id]);
      await q('update registrations set athlete_user=$2 where who=$1', [i.kid_id, u.id]);
      const prof = u.profile || {};
      if (!prof.first && !prof.last) {
        const k = (await q('select * from kids where id=$1', [i.kid_id])).rows[0];
        await q('update users set profile = profile || $2::jsonb where id=$1', [u.id, JSON.stringify({ first: k.first, last: k.last, gender: k.gender, dob: k.dob, affiliate: k.affiliate, print: k.print || `${k.first} ${k.last}`.toUpperCase() })]);
      }
      msg = 'Профиль и история выступлений теперь ваши';
    }
  });
  return { ok: true, msg };
});
/* organizers: the same child added by different adults */
route('POST', '/api/admin/kids/merge', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const keep = str(body.keep, 30), drop = str(body.drop, 30);
  await db.tx(async q => {
    const r = (await q('select id, match_key from kids where id in ($1,$2) and owner_user is null', [keep, drop])).rows;
    if (r.length !== 2 || keep === drop) throw bad('Карточки не найдены');
    await mergeKids(q, keep, drop);
  });
  dirty();
  return { dupes: await kidDupes() };
});
async function kidDupes() {
  return (await db.query(`select k.id, k.first, k.last, k.dob, k.match_key, k.created_at,
      (select coalesce(json_agg(u.email order by g.created_at), '[]') from kid_guardians g join users u on u.id=g.user_id where g.kid_id=k.id) adults,
      (select count(*)::int from registrations r where r.who=k.id) regs
    from kids k where k.owner_user is null and k.match_key in (select match_key from kids where owner_user is null group by 1 having count(*) > 1) order by k.match_key, k.created_at`)).rows
    .map(k => ({ id: k.id, name: `${k.last} ${k.first}`, dob: k.dob, key: k.match_key, adults: k.adults, regs: k.regs }));
}
route('POST', '/api/account/delete', async (req, res, u) => {
  need(u);
  await db.tx(async q => {
    await q("select set_config('app.actor_id',$1,true),set_config('app.actor_email',$2,true),set_config('app.actor_name',$3,true),set_config('app.action','POST /api/account/delete',true)",[String(u.id),u.email,[u.profile.last,u.profile.first].filter(Boolean).join(' ')]);
    // a child's registration stays with the athlete who took over the profile or with the other adult
    await q(`update registrations r set user_id = x.uid from (select r2.id, coalesce(nullif(r2.athlete_user, $1), (select g.user_id from kid_guardians g where g.kid_id=r2.who and g.user_id<>$1 order by g.created_at limit 1)) uid
      from registrations r2 where r2.user_id=$1 and r2.who<>'me') x where r.id=x.id and x.uid is not null`, [u.id]);
    await q(`update registrations set person = jsonb_build_object('first','Удалённый','last','участник','affiliate', person->>'affiliate'), publish=false, user_id=null where user_id=$1`, [u.id]);
    const solo = (await q('select kid_id from kid_guardians g where user_id=$1 and (select count(*) from kid_guardians x where x.kid_id=g.kid_id)=1', [u.id])).rows.map(r => r.kid_id);
    await q('delete from users where id=$1', [u.id]);
    if (solo.length) await q(`delete from kids where id in (select jsonb_array_elements_text($1::jsonb))`, [JSON.stringify(solo)]);
  });
  dirty();
  send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
  return undefined;
});

route('POST', '/api/lead', async (req, res, u, body) => {
  try { checkHuman(body, 'lead'); } catch (e) { if (e instanceof QuietOk) return { ok: true }; throw e; }
  ipLimit(req, 'lead-ip', 20, 100000);
  siteCap('lead-site', 60, 'Заявки на пробную тренировку');
  limit('lead-phone:' + digits(str(body.phone, 30)), 3, 3600e3);
  const name = nm(body.name, 80), phone = str(body.phone, 30);
  if (!name) throw bad('Как к вам обращаться?');
  if (digits(phone).length < 10) throw bad('Нужен телефон, чтобы мы перезвонили');
  if (!body.consent) throw bad('Нужно согласие, иначе мы не сможем вам позвонить');
  const { rows } = await db.query('insert into leads(name, phone, dir, who, age, pref_time) values ($1,$2,$3,$4,$5,$6) returning id',
    [name, phone, str(body.dir, 80), str(body.who, 40), str(body.age, 20), str(body.time, 40)]);
  await logConsent(req, 'lead:' + rows[0].id, 'pd', 'trial');
  notify(`🏋️ <b>Заявка на пробную</b>\n${tg.esc(str(body.dir, 80))} · ${tg.esc(str(body.who, 40))}\nИмя и телефон — в панели: ${SITE_URL()}/#admin`,
    { title: 'заявка на пробную тренировку', lines: [`Имя: ${name}`, `Телефон: ${phone}`, `Направление: ${str(body.dir, 80)}`, `Кто: ${str(body.who, 40)}${body.age ? `, возраст ${str(body.age, 20)}` : ''}`, `Удобное время: ${str(body.time, 40)}`] });
  return { ok: true };
});

route('POST', '/api/promo', async (req, res, u, body) => {
  ipLimit(req, 'promo-ip', 30, 3000);
  const c = await rawContent();
  const ev = (c.EVENTS || []).find(e => e.id === body.event); if (!ev) throw bad('Старт не найден');
  const div = ev.divisions.find(d => d.id === body.div); if (!div) throw bad('Категория не найдена');
  const r = promoCheck(c.PROMOS, await promoUsed(), body.code, ev, div.price || 0);
  if (r.err) throw bad(r.err);
  return r;
});

route('POST', '/api/register', async (req, res, u, body) => {
  need(u);
  limit('reg-user:' + u.id, 20, 3600e3);
  const c = await rawContent();
  const ev = (c.EVENTS || []).find(e => e.id === body.event);
  if (!ev || ev.status === 'draft') throw bad('Старт не найден');
  if (!['open', 'live'].includes(ev.status) || (ev.regTo && today() > ev.regTo)) throw bad('Регистрация на этот старт закрыта');
  const div = (ev.divisions || []).find(d => d.id === body.div); if (!div) throw bad('Категория не найдена');
  const who = body.who === 'me' ? 'me' : str(body.who, 30);
  const person = who === 'me' ? u.profile : (u.kids || []).find(k => k.id === who);
  if (!person || !person.first || !person.last || !person.dob) throw bad('Заполните анкету участника: имя, фамилию и дату рождения');
  if (!u.profile.phone) throw bad('Укажите телефон в анкете');
  const age = ev.ageMode === 'year' ? (+String(ev.date).slice(0, 4) - +person.dob.slice(0, 4)) : ageOn(person.dob, ((div.days || [])[0] || ev.date || today()));
  if ((div.g === 'M' || div.g === 'F') && (person.gender || 'M') !== div.g) throw bad(div.g === 'M' ? 'Категория только для мужчин' : 'Категория только для женщин');
  if (div.mix && !(+div.mix[(person.gender === 'F') ? 'f' : 'm'] > 0)) throw bad(person.gender === 'F' ? 'В этой категории в составе нет мест для женщин' : 'В этой категории в составе нет мест для мужчин');
  if (div.min && age < div.min) throw bad(`Категория с ${div.min} лет`);
  if (div.max && age > div.max) throw bad(`Категория до ${div.max} лет`);
  const cons = body.consents || {};
  if (!cons.rules) throw bad('Нужно принять условия участия');
  if (!cons.pd) throw bad('Нужно согласие на обработку персональных данных');
  if (!cons.publish) throw bad('Нужно согласие на публикацию имени и результатов в лидерборде — без него участие в старте невозможно');
  if (age < 18 && !cons.parent) throw bad('Нужно согласие законного представителя');
  const size = [...ADULT_SIZES, ...KID_SIZES].includes(body.size) ? body.size : null;
  const snap = { ...cleanPerson(person, who !== 'me'), phone: u.profile.phone, emName: u.profile.emName || '', emPhone: u.profile.emPhone || '', affiliate: canonGym(nm(body.affiliate, 80)) || person.affiliate || '' };
  if (who !== 'me') snap.parent = `${u.profile.first || ''} ${u.profile.last || ''}`.trim();
  let out_captain = null;
  const out = await db.tx(async q => {
    await q('select pg_advisory_xact_lock(hashtext($1))', [`${ev.id}:${div.id}`]);
    // one registration per day: a second category is allowed only on other days of the start
    const dup = (await q(`select div_id from registrations where who=$2 and (who <> 'me' or user_id=$1) and event_id=$3 and status in ${INTEAM}`, [u.id, who, ev.id])).rows;
    for (const x of dup) {
      const od = (ev.divisions || []).find(d => d.id === x.div_id), a = divDaySet(ev, od || {}), b2 = divDaySet(ev, div);
      if (od?.type === 'team' && div.type === 'team') continue; // allow multiple team registrations, including within one category
      if (x.div_id === div.id || !od || a.some(d => b2.includes(d))) throw bad(`Этот участник уже записан на «${od ? od.name : 'другую категорию'}» в этот день. В один день — одна категория`);
    }
    if (div.type !== 'team' && person.dob && await samePersonReg(q, ev, div, snap.dob ? snap : person)) throw bad(SAME_MSG(snap));
    let team = null, role = null, initial = null, teamRow = null;
    if (div.type === 'team') {
      const t = body.team || {}, size = +div.size || 1;
      if (t.mode === 'create') {
        teamRow = await createCompetitionTeam(q, ev, div, t.name);
        team = teamRow.name; role = 'main';
      } else {
        limit('team-join:' + u.id, 20, 3600e3);
        teamRow = t.mode === 'invite'
          ? (await q('select * from teams where invite=$1 and event_id=$2 and div_id=$3', [str(t.invite, 40), ev.id, div.id])).rows[0]
          : (await q('select * from teams where event_id=$1 and div_id=$2 and name=$3', [ev.id, div.id, nm(t.name, 30).toUpperCase()])).rows[0];
        if (!teamRow) throw bad(t.mode === 'invite' ? 'Приглашение устарело — попросите у капитана новую ссылку' : 'Такой команды нет');
        const main = (await q(`select count(*)::int n from registrations where event_id=$1 and div_id=$2 and team=$3 and status in ${ACTIVE}`, [ev.id, div.id, teamRow.name])).rows[0].n;
        if (!main) throw bad('Такой команды нет');
        team = teamRow.name;
        const mainRows = (await teamRoster(q, ev.id, div.id, teamRow.name)).filter(r => ['new', 'paid'].includes(r.status));
        const sx = person.gender === 'F' ? 'f' : 'm';
        if (t.mode === 'invite') { if (main < size && mixRoom(div, mainRows, sx)) role = 'main'; else { role = 'reserve'; initial = 'reserve'; } }
        else initial = 'pending';
        const alreadyInTeam = (await q(`select 1 from registrations where event_id=$1 and div_id=$2 and team=$3 and status in ${INTEAM} and translate(lower(trim(coalesce(person->>'last',''))),'ё','е')=$4 and split_part(translate(lower(trim(coalesce(person->>'first',''))),'ё','е'),' ',1)=$5 and person->>'dob'=$6 limit 1`, [ev.id, div.id, team, normName(snap.last), normName(snap.first).split(' ')[0], snap.dob || ''])).rows[0];
        if (alreadyInTeam) throw bad('Вы уже зарегистрированы в этой команде');
      }
        } else {
      const n = (await q(`select count(*)::int n from registrations where event_id=$1 and div_id=$2 and status in ${ACTIVE}`, [ev.id, div.id])).rows[0].n;
      if (div.limit && n >= div.limit) throw bad('Места в категории закончились');
    }
    const price = +div.price || 0;
    let promo = null, off = 0;
    if (str(body.promo, 40)) {
      const r = promoCheck(c.PROMOS, await promoUsed(q), body.promo, ev, price);
      if (r.err) throw bad(r.err);
      promo = r.code; off = r.off;
    }
    const due = Math.max(0, price - off);
    const id = `RC-${today().slice(5, 7)}${today().slice(8)}-${rnd(5)}`;
    const pub = rnd(10);
    await q(`insert into registrations(id, pub, user_id, event_id, div_id, who, person, team, team_role, size, promo, price, due, paid, status, publish, photo)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,0,$14,$15,$16)`,
      [id, pub, u.id, ev.id, div.id, who, snap, team, role, size, promo, price, due, initial || (due === 0 ? 'paid' : 'new'), !!cons.publish, !!cons.photo]);
    if (teamRow && role === 'main' && body.team && body.team.mode === 'create') await q('update teams set captain_reg=$1 where id=$2', [id, teamRow.id]);
    if (initial === 'pending') out_captain = teamRow.captain_reg;
    return (await q('select * from registrations where id=$1', [id])).rows[0];
  });
  const subj = 'user:' + u.id;
  await logConsent(req, subj, 'rules', out.id);
  await logConsent(req, subj, 'pd', out.id);
  if (age < 18) await logConsent(req, subj, 'parent', out.id);
  if (cons.publish) await logConsent(req, subj, 'publish', out.id);
  if (cons.photo) await logConsent(req, subj, 'photo', out.id);
  dirty();
  if(ev.id===raceHeats.EVENT_ID) {
    try { await raceHeatView(ev,u); } catch(err) { console.warn('Race heat auto-allocation warning:',err.message); }
  }
  notify(`🏁 <b>Новая заявка на старт</b>\n${tg.esc(ev.name)} · ${tg.esc(div.name)}\n${out.due ? `К оплате: ${rub(out.due)}` : 'Бесплатно'} · ${out.id}\n${SITE_URL()}/#admin`,
    { title: 'новая заявка на старт', lines: [`Старт: ${ev.name}`, `Категория: ${div.name}`, `Участник: ${`${snap.last || ''} ${snap.first || ''}`.trim()}${snap.parent ? ` (родитель: ${snap.parent})` : ''}`, ...(out.team ? [`Команда: ${out.team}`] : []), `Телефон: ${snap.phone || ''}`, `Заказ: ${out.id}`, out.due ? `К оплате: ${rub(out.due)} — ждёт отметки об оплате` : 'Взнос: бесплатно'] });
  if (out_captain) mailCaptain(out_captain, `Заявка в команду «${out.team}»`, [`${`${snap.first || ''} ${snap.last || ''}`.trim()} хочет в вашу команду «${out.team}» (${ev.name} · ${div.name}).`, '', `Принять или отклонить: ${SITE_URL()}/#orders → карточка старта → «Команда».`]);
  return { order: orderOut(out) };
});

/* the same person (surname, name, date of birth) already on this start from any account or added by the organizer */
async function samePersonReg(q, ev, div, person, skip) {
  const rows = (await q(`select id, div_id from registrations where event_id=$1 and status in ${INTEAM}
    and translate(lower(trim(coalesce(person->>'last',''))),'ё','е')=$2 and split_part(translate(lower(trim(coalesce(person->>'first',''))),'ё','е'),' ',1)=$3 and person->>'dob'=$4`,
    [ev.id, normName(person.last), normName(person.first).split(' ')[0], person.dob || ''])).rows.filter(r => !skip || !skip(r));
  for (const x of rows) {
    const od = (ev.divisions || []).find(d => d.id === x.div_id);
    if (od?.type === 'team' && div.type === 'team') continue;
    if (x.div_id === div.id) return x;
    const a = divDaySet(ev, od || {}), b = divDaySet(ev, div);
    if (!od || a.some(d => b.includes(d))) return x;
  }
  return null;
}
const SAME_MSG = p => `${p.first} ${p.last} уже записан(а) на этот старт — заявку подал другой взрослый, сам участник или организатор. Вторая заявка не нужна; если это ошибка — напишите организатору`;

/* ---------- teams: captain, roster, requests, reserves ---------- */
const shortName = p => `${(p && p.first) || ''} ${((p && p.last) || '').slice(0, 1)}${p && p.last ? '.' : ''}`.trim();
async function createCompetitionTeam(q, ev, div, input) {
  const name = nm(input, 30).replace(/\s+/g,' ').trim().toUpperCase();
  if (!name) throw bad('Укажите название команды');
  if (!TEAM_NAME_RE.test(name) || name.split(' ').length > 5) throw bad('Название: 2–30 символов, до 5 слов; буквы, цифры, пробелы, +, -, точка и подчёркивание');
  if (badTeamName(name)) throw bad('Название команды содержит недопустимое слово');
  const ex = (await q('select * from teams where event_id=$1 and div_id=$2 and name=$3', [ev.id, div.id, name])).rows[0];
  const live = ex ? (await q(`select count(*)::int n from registrations where event_id=$1 and div_id=$2 and team=$3 and status in ${INTEAM}`, [ev.id, div.id, name])).rows[0].n : 0;
  if (ex && live > 0) throw bad('Команда с таким названием уже есть');
  const nTeams = (await q(`select count(distinct team)::int n from registrations where event_id=$1 and div_id=$2 and status in ${ACTIVE}`, [ev.id, div.id])).rows[0].n;
  if (div.limit && nTeams >= div.limit) throw bad('Лимит команд в категории набран');
  const invite = rnd(16);
  if (ex) await q('update teams set code_hash=$1, invite=$2, captain_reg=null where id=$3', ['', invite, ex.id]);
  else await q(`insert into teams(event_id, div_id, name, code_hash, invite) values ($1,$2,$3,'',$4)`, [ev.id, div.id, name, invite]);
  return (await q('select * from teams where event_id=$1 and div_id=$2 and name=$3', [ev.id, div.id, name])).rows[0];
}
async function teamRoster(q, ev, div, name, lock=false) {
  return (await q(`select r.* from registrations r
    where r.event_id=$1 and r.div_id=$2 and r.team=$3 and r.status in ${INTEAM} order by r.created_at,r.id ${lock?'for update':''}`, [ev, div, name])).rows;
}
async function myTeams(uid) {
  const mine = (await db.query(`select distinct r.event_id, r.div_id, r.team from registrations r where r.user_id=$1 and r.team is not null and r.status in ${INTEAM}`, [uid])).rows;
  const out = [];
  for (const m of mine) {
    const t = (await db.query('select * from teams where event_id=$1 and div_id=$2 and name=$3', [m.event_id, m.div_id, m.team])).rows[0]; if (!t) continue;
    const roster = await teamRoster(db.query.bind(db), m.event_id, m.div_id, m.team);
    const cap = roster.find(r => r.id === t.captain_reg), isCap = !!cap && Number(cap.user_id) === Number(uid);
    out.push({ id: t.id, event: m.event_id, div: m.div_id, name: m.team, captain: isCap, captainReg: t.captain_reg, invite: isCap ? t.invite : null,
      members: roster.filter(r => isCap || r.status !== 'pending' || Number(r.user_id) === Number(uid)).map(r => ({
        reg: r.id, name: isCap || Number(r.user_id) === Number(uid) ? `${r.person.last || ''} ${r.person.first || ''}`.trim() : shortName(r.person),
        role: r.status === 'pending' ? 'pending' : r.status === 'reserve' ? 'reserve' : 'main', paid: r.status === 'paid', g: sexOf(r), cap: r.id === t.captain_reg, me: Number(r.user_id) === Number(uid) })) });
  }
  return out;
}
async function mailCaptain(capReg, subject, lines) {
  try {
    if (!mail.configured() || !capReg) return;
    const r = (await db.query('select u.email from registrations r join users u on u.id=r.user_id where r.id=$1', [capReg])).rows[0];
    if (r && r.email) await mail.send({ to: r.email, subject: 'Рекорд: ' + subject, text: lines.join('\n') });
  } catch (e) { console.error('captain mail failed:', e.message); }
}
async function mailMember(regId, subject, lines) { return mailCaptain(regId, subject, lines); }

/* Private messages between registered main-roster teammates. Access is always checked
   against the current roster; old conversations are never shared with replacements. */
async function teamConversation(uid, teamId, peerReg) {
  if (!Number.isSafeInteger(teamId) || teamId < 1 || !peerReg) throw bad('Команда не найдена');
  const team = (await db.query('select id, event_id, div_id, name from teams where id=$1', [teamId])).rows[0];
  if (!team) throw new HttpError(404, 'Команда не найдена');
  const roster = (await db.query(`select r.id, r.user_id, r.person from registrations r
    where r.event_id=$1 and r.div_id=$2 and r.team=$3
      and r.status in ${ACTIVE} and coalesce(r.team_role,'main')='main' and r.user_id is not null`,
    [team.event_id, team.div_id, team.name])).rows;
  const mine = roster.find(r => Number(r.user_id) === Number(uid));
  const peer = roster.find(r => r.id === peerReg);
  if (!mine || !peer || Number(peer.user_id) === Number(uid))
    throw new HttpError(403, 'Переписка доступна только действующим партнёрам по команде');
  return { team, mine, peer };
}
route('GET', '/api/team/messages', async (req, res, u) => {
  need(u);
  const url = new URL(req.url, 'http://x');
  const teamId = Number(url.searchParams.get('team'));
  const peerReg = str(url.searchParams.get('peer'), 80);
  const c = await teamConversation(u.id, teamId, peerReg);
  const messages = (await db.query(`select id, sender_id, body, created_at from team_messages
    where team_id=$1 and ((sender_id=$2 and receiver_id=$3) or (sender_id=$3 and receiver_id=$2))
    order by created_at desc, id desc limit 100`,
    [teamId, u.id, c.peer.user_id])).rows.reverse();
  return { messages: messages.map(m => ({ id: m.id, mine: Number(m.sender_id) === Number(u.id),
    text: m.body, created: m.created_at })), peer: shortName(c.peer.person) };
});
route('POST', '/api/team/messages', async (req, res, u, body) => {
  need(u);
  limit('team-message:' + u.id, 12, 60e3);
  limit('team-message-hour:' + u.id, 60, 3600e3);
  const teamId = Number(body.team), peerReg = str(body.peer, 80);
  const message = typeof body.text === 'string' ? body.text.trim() : '';
  if (!message || message.length > 2000) throw bad('Сообщение должно содержать от 1 до 2000 символов');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(message)) throw bad('Недопустимые символы в сообщении');
  const c = await teamConversation(u.id, teamId, peerReg);
  const created = (await db.query(`insert into team_messages(team_id, sender_id, receiver_id, body)
    values ($1,$2,$3,$4) returning id, created_at`,
    [teamId, u.id, c.peer.user_id, message])).rows[0];
  const recipient = (await db.query('select email from users where id=$1', [c.peer.user_id])).rows[0];
  if (recipient?.email && mail.configured()) {
    const sender = shortName(c.mine.person), teamName = c.team.name;
    const text = [`Здравствуйте! ${sender} отправил(а) вам сообщение в команде «${teamName}».`,
      '', message, '', 'Чтобы ответить, войдите на сайт и откройте «Мои старты» → «Связаться»:',
      SITE_URL() + '/#orders', '', 'Это автоматическое уведомление. Не отвечайте на это письмо.'].join('\n');
    mail.send({ to: recipient.email, subject: `Рекорд: сообщение от партнёра по команде «${teamName}»`, text })
      .catch(e => console.error('team message mail failed:', e.message));
  }
  return { id: created.id, mine: true, text: message, created: created.created_at };
});

// teams of a category for the search screen: short names only, signed-in athletes only
/* Team search is opt-in and independent of competition registration. */
const finderConfig=ev=>({enabled:ev.teamFinder?.enabled??ev.id==='evmvwkp907',telegram:ev.teamFinder?.telegram??(ev.id==='evmvwkp907'?'https://t.me/+V5RwvOXYmRAyNWQy':'')});
async function finderEvent(id){
 const ev=((await rawContent()).EVENTS||[]).find(e=>e.id===id);
 if(!ev||ev.status==='draft')throw bad('Старт не найден');
 return ev;
}
const finderOpen=ev=>finderConfig(ev).enabled&&['open','live'].includes(ev.status)&&(!ev.regTo||today()<=ev.regTo);
route('GET','/api/team-finder/:id',async(req,res,u,body,p)=>{
 const ev=await finderEvent(p.id),enabled=finderOpen(ev);
 const publicRoster=isRace(ev)&&new URL(req.url,'http://localhost').searchParams.get('view')==='roster';
 const rosterName=r=>publicRoster&&r.publish?displayName(r):shortName(r.person);
 const divisions=new Map(ev.divisions.map(d=>[d.id,d]));
 const regs=(await db.query(`select id, pub, div_id, team, person, user_id, publish from registrations where event_id=$1 and status in ${ACTIVE} order by created_at`,[ev.id])).rows;
 const teams=(await db.query('select id,div_id,name,captain_reg from teams where event_id=$1',[ev.id])).rows;
 const ads=enabled?(await db.query("select id,user_id,div_id,who,team_id,name from team_finder_ads where event_id=$1 order by created_at",[ev.id])).rows:[];
 const rosterEntry=(row,division,members,mayUseAge=true)=>{
  const age=publicRoster&&mayUseAge?raceRosterAge(ev,division,members):null;
  return {age,row:publicRoster?{...row,ageGroup:raceAgeGroup(ev,division,members,age)}:row};
 };
 const orderRoster=entries=>{
  if(publicRoster)entries.sort((a,b)=>(a.age??Infinity)-(b.age??Infinity)||
    a.row.name.localeCompare(b.row.name,'ru',{sensitivity:'base',numeric:true}));
  return entries.map(entry=>entry.row);
 };
 const roster=teams.flatMap(t=>{
  const d=divisions.get(t.div_id),members=regs.filter(r=>r.team===t.name&&r.div_id===t.div_id);
  if(!members.length)return [];
  const size=Number(d?.size)||2,open=enabled&&members.length<size;
  const recruiting=open&&ads.some(a=>String(a.team_id)===String(t.id)&&String(a.user_id)===String(members.find(r=>r.id===t.captain_reg)?.user_id));
  return [rosterEntry({id:t.id,div:t.div_id,name:t.name,size,count:members.length,members:members.map(rosterName),
    memberG:members.map(sexOf),open,recruiting},d,members)];
 });
 const participants=regs.filter(r=>!r.team).map(r=>
  rosterEntry({name:rosterName(r),div:r.div_id},divisions.get(r.div_id),[r],r.publish));
 const seeking=ads.filter(a=>!a.team_id&&ev.divisions.some(d=>d.id===a.div_id&&d.type==='team')).map(a=>({id:a.id,div:a.div_id,name:a.name,mine:!!u&&String(a.user_id)===String(u.id)}));
 return {enabled,participants:orderRoster(participants),teams:orderRoster(roster),seeking,mine:u?ads.filter(a=>String(a.user_id)===String(u.id)).map(a=>({id:a.id,div:a.div_id,who:a.who,team:a.team_id})):[]};
});
route('POST','/api/team-finder/:id',async(req,res,u,body,p)=>{
 need(u);limit('finder:'+u.id,30,60000);
 const ev=await finderEvent(p.id);
 if(body.action==='remove'){
  await db.query('delete from team_finder_ads where id=$1 and user_id=$2 and event_id=$3',[str(body.id,100),u.id,ev.id]);return {ok:true};
 }
 if(!finderOpen(ev))throw bad('Поиск команды закрыт');
 if(body.action==='captain'){
  const t=(await db.query('select t.id,t.div_id,t.name,r.user_id from teams t join registrations r on r.id=t.captain_reg where t.id=$1 and t.event_id=$2 and r.user_id=$3',[Number(body.team)||0,ev.id,u.id])).rows[0];
  if(!t)throw bad('Только капитан может открыть набор');
  const d=ev.divisions.find(d=>d.id===t.div_id),roster=await teamRoster(db.query.bind(db),ev.id,t.div_id,t.name);
  if(!d||roster.filter(r=>['new','paid'].includes(r.status)).length>=Number(d.size))throw bad('Команда уже сформирована');
  await db.query('insert into team_finder_ads(id,event_id,user_id,div_id,who,team_id,name) values($1,$2,$3,$4,$5,$6,$7) on conflict(id) do nothing',['team:'+t.id,ev.id,u.id,t.div_id,'me',t.id,t.name]);return {ok:true};
 }
 if(body.action==='invite'){
  const ad=(await db.query('select user_id,div_id,who from team_finder_ads where id=$1 and event_id=$2 and team_id is null',[str(body.id,100),ev.id])).rows[0];
  if(!ad)throw bad('Объявление уже закрыто');
  const t=(await db.query('select t.id,t.div_id,t.name,t.invite from teams t join registrations r on r.id=t.captain_reg where t.id=$1 and t.event_id=$2 and r.user_id=$3',[Number(body.team)||0,ev.id,u.id])).rows[0];
  if(!t||t.div_id!==ad.div_id)throw bad('Выберите свою команду этой категории');
  const d=ev.divisions.find(d=>d.id===t.div_id),members=(await teamRoster(db.query.bind(db),ev.id,t.div_id,t.name)).filter(r=>['new','paid'].includes(r.status));
  if(!d||members.length>=Number(d.size))throw bad('Команда уже сформирована');
  if(!mail.configured())throw bad('Отправка писем недоступна');
  const recipient=(await db.query('select email from users where id=$1',[ad.user_id])).rows[0];
  if(!recipient)throw bad('Атлет не найден');
  await mail.send({to:recipient.email,subject:'Рекорд: приглашение в команду',text:'Вас приглашает команда «'+t.name+'» ('+ev.name+' · '+d.name+'). Чтобы самостоятельно оформить участие, откройте '+SITE_URL()+'/#join='+t.invite+' . Если приглашение не подходит, проигнорируйте письмо.'});
  return {ok:true};
 }
 if(body.action!=='seek')throw bad('Неизвестное действие');
 const d=ev.divisions.find(d=>d.id===body.div&&d.type==='team');
 const who=body.who==='me'?'me':str(body.who,30),person=who==='me'?u.profile:(u.kids||[]).find(k=>k.id===who);
 if(!d||!person?.first||!person?.last||!person?.dob)throw bad('Выберите категорию и заполните анкету');
 if(d.g&&d.g!=='any'&&d.g!==person.gender)throw bad('Категория не подходит');
 const age=ev.ageMode==='year'?+String(ev.date).slice(0,4)-+person.dob.slice(0,4):ageOn(person.dob,((d.days||[])[0]||ev.date||today()));
 if((d.min&&age<d.min)||(d.max&&age>d.max))throw bad('Возраст не соответствует категории');
 const existing=(await db.query(`select team,div_id from registrations where who=$2 and (who<>'me' or user_id=$1) and event_id=$3 and team is not null and status in ${INTEAM}`,[u.id,who,ev.id])).rows;
 if(existing.length&&body.repeat!==true)throw bad('Вы уже участвуете в команде. Для поиска другой команды подтвердите повторное участие.');
 if(body.consent!==true)throw bad('Подтвердите публикацию имени в списке поиска');
 await db.query('insert into team_finder_ads(id,event_id,user_id,div_id,who,name) values($1,$2,$3,$4,$5,$6) on conflict(id) do update set name=excluded.name',['seek:'+sha(ev.id+':'+u.id+':'+who+':'+d.id).slice(0,40),ev.id,u.id,d.id,who,shortName(person)]);
 return {ok:true};
});

route('GET', '/api/teams', async (req, res, u, body, p, qs) => {
  need(u);
  const url = new URL(req.url, 'http://x'), ev = str(url.searchParams.get('event'), 60), div = str(url.searchParams.get('div'), 60);
  const teams = (await db.query('select * from teams where event_id=$1 and div_id=$2 order by created_at', [ev, div])).rows;
  const out = [];
  for (const t of teams) {
    const roster = await teamRoster(db.query.bind(db), ev, div, t.name);
    const main = roster.filter(r => ['new', 'paid'].includes(r.status));
    if (!main.length) continue;
    out.push({ name: t.name, main: main.map(r => ({ n: shortName(r.person), cap: r.id === t.captain_reg, g: sexOf(r) })), reserve: roster.filter(r => r.status === 'reserve').map(r => shortName(r.person)), pending: roster.filter(r => r.status === 'pending').length });
  }
  return { teams: out };
});
route('GET', '/api/invite/:token', async (req, res, u, body, p) => {
  const t = (await db.query('select * from teams where invite=$1', [str(decodeURIComponent(p.token), 40)])).rows[0];
  if (!t) throw bad('Приглашение устарело — попросите у капитана новую ссылку');
  const roster = await teamRoster(db.query.bind(db), t.event_id, t.div_id, t.name);
  const main = roster.filter(r => ['new', 'paid'].includes(r.status));
  if (!main.length) throw bad('Команда расформирована');
  return { event: t.event_id, div: t.div_id, name: t.name, main: main.map(r => shortName(r.person)), mainG: main.map(sexOf), reserve: roster.filter(r => r.status === 'reserve').length };
});
route('POST', '/api/team/act', async (req, res, u, body) => {
  need(u);
  limit('team-act:' + u.id, 120, 3600e3);
  const cap = (await db.query('select r.*, t.id tid, t.captain_reg from registrations r join teams t on t.event_id=r.event_id and t.div_id=r.div_id and t.name=r.team where r.id=$1 and r.user_id=$2', [str(body.reg, 40), u.id])).rows[0];
  if (!cap || cap.captain_reg !== cap.id) throw bad('Это может делать только капитан команды');
  const c = await rawContent(); const ev = (c.EVENTS || []).find(e => e.id === cap.event_id); const div = ev && ev.divisions.find(d => d.id === cap.div_id);
  if (!div) throw bad('Категория не найдена');
  const size = +div.size || 1, act = body.action;
  let mailTo = null, mailText = null, removedPaid = null;
  await db.tx(async q => {
    await q('select pg_advisory_xact_lock(hashtext($1))', [`${cap.event_id}:${cap.div_id}`]);
    const roster = await teamRoster(q, cap.event_id, cap.div_id, cap.team, true);
    const get = id => roster.find(r => r.id === id);
    const captain=(await q('select captain_reg from teams where id=$1 for update',[cap.tid])).rows[0];
    if(captain?.captain_reg!==cap.id||!['new','paid'].includes(get(cap.id)?.status))throw bad('Это может делать только действующий капитан команды');
    const mainCount = () => roster.filter(r => ['new','paid'].includes(r.status)).length;
    const toMain = async (r, extraPaid=0) => {
      const st = r.waiver || (r.paid || 0) + extraPaid >= r.due ? 'paid' : 'new';
      await q("update registrations set status=$1, team_role='main', updated_by=$2 where id=$3", [st, u.email, r.id]); r.status = st;
    };
    const drop = async (r, fee, why) => {
      await q("update registrations set status='cancelled', team_role=null, note=$1, updated_by=$2 where id=$3", [why, u.email, r.id]);
      if(fee!=='transfer'&&r.paid>0)removedPaid=r;
      r.status = 'cancelled';
    };
    if (act === 'approve' || act === 'reserve') {
      const r = get(str(body.target, 40)); if (!r || r.status !== 'pending') throw bad('Заявка не найдена');
      if (act === 'approve') { if (mainCount() >= size) throw bad('Основной состав полный — возьмите в запас или сначала замените участника'); if (!mixRoom(div, roster.filter(x => ['new', 'paid'].includes(x.status)), sexOf(r))) throw bad(`В основном составе уже все места для ${SEXW[sexOf(r)]} — возьмите в запас`); await toMain(r, 0); }
      else await q("update registrations set status='reserve', team_role='reserve', updated_by=$1 where id=$2", [u.email, r.id]);
      mailTo = r.id; mailText = act === 'approve' ? `Капитан принял вас в основной состав команды «${cap.team}». Оплатите взнос — организатор подтвердит участие.` : `Капитан взял вас в запас команды «${cap.team}». Взнос платить не нужно, пока вы не выйдете в основной состав.`;
    } else if (act === 'reject') {
      const r = get(str(body.target, 40)); if (!r || r.status !== 'pending') throw bad('Заявка не найдена');
      await q("update registrations set status='cancelled', team_role=null, note='Капитан отклонил заявку в команду', updated_by=$1 where id=$2", [u.email, r.id]);
      mailTo = r.id; mailText = `Капитан команды «${cap.team}» отклонил заявку. Можно подать заявку в другую команду или создать свою.`;
    } else if (act === 'promote') {
      const r = get(str(body.target, 40)); if (!r || r.status !== 'reserve') throw bad('Запасной не найден');
      const out = body.replace ? get(str(body.replace, 40)) : null;
      const mainNow = roster.filter(x => ['new', 'paid'].includes(x.status));
      if (!mixRoom(div, mainNow, sexOf(r), out && out.id)) throw bad(`По составу категории в основном составе ${div.mix.m} муж. и ${div.mix.f} жен. — ${sexOf(r) === 'f' ? 'женщину' : 'мужчину'} можно поставить только вместо ${sexOf(r) === 'f' ? 'женщины' : 'мужчины'}`);
      if (body.replace) {
        if (!out || !['new', 'paid'].includes(out.status)) throw bad('Участник для замены не найден');
        if (out.id === cap.id) throw bad('Капитана заменить нельзя — напишите организатору');
        const fee = body.fee === 'transfer' ? 'transfer' : 'refund', amount = fee === 'transfer' ? (out.paid || 0) : 0;
        if (amount) await finance.transfer(q, await finance.lockRegistration(q,out.id), await finance.lockRegistration(q,r.id), u);
        await drop(out, fee, fee === 'transfer' ? `Заменён в команде: взнос ${amount} ₽ передан ${shortName(r.person)}` : 'Заменён в команде');
        await toMain(r, amount);
      } else { if (mainCount() >= size) throw bad('Основной состав полный — выберите, кого заменить'); await toMain(r, 0); }
      mailTo = r.id; mailText = `Капитан перевёл вас в основной состав команды «${cap.team}».${r.status === 'paid' ? ' Взнос уже оплачен.' : ' Оплатите взнос — организатор подтвердит участие.'}`;
    } else if (act === 'remove') {
      const r = get(str(body.target, 40)); if (!r) throw bad('Участник не найден');
      if (r.id === cap.id) throw bad('Капитана убрать нельзя — напишите организатору');
      await drop(r, 'refund', 'Капитан убрал из команды');
      mailTo = r.id; mailText = `Капитан убрал вас из команды «${cap.team}».${r.paid > 0 ? ' Вопрос возврата рассмотрит организатор.' : ''}`;
    } else if (act === 'captain') {
      const r = get(str(body.target, 40)); if (!r || !['new', 'paid'].includes(r.status)) throw bad('Капитаном может стать только участник основного состава');
      if (r.id === cap.id) throw bad('Вы уже капитан');
      await q('update teams set captain_reg=$1 where id=$2', [r.id, cap.tid]);
      mailTo = r.id; mailText = `Вы стали капитаном команды «${cap.team}». Принимать заявки, менять состав и отправлять ссылку-приглашение теперь можно в «Моих стартах», в карточке старта.`;
    } else if (act === 'invite') {
      await q('update teams set invite=$1 where id=$2', [rnd(16), cap.tid]);
    } else throw bad('Неизвестное действие');
  });
  dirty();
  if(removedPaid)await notifyRefundReview(removedPaid);
  if (mailTo) mailMember(mailTo, `команда «${cap.team}»`, [mailText, '', `${ev.name} · ${div.name}`, `${SITE_URL()}/#orders`]);
  return { teams: await myTeams(u.id), orders: await myOrders(u.id) };
});

route('POST', '/api/refund', async (req, res, u, body) => {
  need(u);
  if(body.confirmed!==true)throw bad('Подтвердите отмену регистрации');
  const owned = (await db.query(`select id,pub,event_id,status from registrations where id=$2 and ${ownRegistrations} for update`, [u.id,str(body.id,40)])).rows[0];
  if (!owned) throw bad('Заявка не найдена');
  const event = ((await rawContent()).EVENTS||[]).find(e=>e.id===owned.event_id);
  if (!event || event.status==='ended') throw bad('Старт завершён. Заявку можно убрать из своего списка, результаты сохранятся');
  if(isRace(event) && (await raceFinishesForOrders([owned])).has(owned.id))
    throw bad('Результат гонки уже подтверждён. Отменить заявку нельзя');
  if(owned.status==='cancelled')return {order:(await myOrders(u.id)).find(o=>o.id===owned.id)};
  if(!['new','paid','pending','reserve'].includes(owned.status))throw bad('Эта регистрация уже закрыта');
  const r = (await db.query("update registrations set status='cancelled',team_role=null where id=$1 returning *",[owned.id])).rows[0];
  await fixCaptain(r.event_id,r.div_id,r.team);
  dirty();
  if(r.paid>0)await notifyRefundReview(r);
  return {order:(await myOrders(u.id)).find(o=>o.id===owned.id)};
});

async function notifyRefundReview(reg) {
  const event=await evName(reg.event_id), category=await divName(reg.event_id,reg.div_id);
  notify(`↩️ <b>Отменена оплаченная заявка</b>\n${tg.esc(event)} · ${tg.esc(category)}\nК рассмотрению: ${rub(reg.paid)} · ${reg.id}\n${SITE_URL()}/#admin`,
    {title:'отменена оплаченная заявка',lines:[`Старт: ${event} · ${category}`,`Участник: ${displayName(reg)}`,`Заявка: ${reg.id}`,`К рассмотрению: ${rub(reg.paid)}`]});
}

route('POST', '/api/publish', async (req, res, u, body) => {
  need(u);
  const r = await db.query('update registrations set publish=$1 where id=$2 and user_id=$3 returning *', [!!body.publish, str(body.id, 40), u.id]);
  if (!r.rows.length) throw bad('Заказ не найден');
  if (body.publish) await logConsent(req, 'user:' + u.id, 'publish', r.rows[0].id);
  else await logConsent(req, 'user:' + u.id, 'publish-revoked', r.rows[0].id);
  dirty();
  return { order: orderOut(r.rows[0]) };
});

function checkValue(type, v) {
  if (type === 'time') {
    if (typeof v === 'number' && isFinite(v) && v > 0 && v < 86400) return Math.round(v * 100) / 100;
    if (v && typeof v === 'object' && Number.isInteger(v.cap) && v.cap >= 0 && v.cap < 100000) return { cap: v.cap };
  } else if (typeof v === 'number' && isFinite(v) && (v > 0 || (v === 0 && type === 'reps')) && v < 100000) return Math.round(v * 100) / 100;
  throw bad('Неверный результат');
}

route('POST', '/api/score', async (req, res, u, body) => {
  need(u);
  limit('score-user:' + u.id, 40, 3600e3);
  const reg = (await db.query('select * from registrations where id=$1 and user_id=$2', [str(body.reg, 40), u.id])).rows[0];
  if (!reg) throw bad('Регистрация не найдена');
  if (reg.status !== 'paid') throw bad('Результат можно сдать после подтверждения оплаты');
  const ev = ((await rawContent()).EVENTS || []).find(e => e.id === reg.event_id);
  if (!ev || ev.format !== 'online' || ev.status !== 'live') throw bad('Сейчас сдача результатов на этот старт закрыта');
  const w = (ev.workouts || []).find(x => x.id === body.workout); if (!w) throw bad('Задание не найдено');
  if (w.divs && w.divs.length && !w.divs.includes(reg.div_id)) throw bad('У вашей категории нет такого задания');
  if (ev.permanent && (ev.months || []).some(m => m.id === w.month && m.done)) throw bad('Итоги этого месяца уже подведены');
  if (!ev.permanent && ev.submitTo && today() > ev.submitTo) throw bad('Окно сдачи результатов закрыто');
  const value = checkValue(w.type, body.value);
  const video = str(body.video, 400);
  if (!/^https?:\/\/\S+\.\S+/.test(video)) throw bad('Нужна ссылка на видео');
  await db.query(`insert into scores(reg_id, workout_id, value, video, state) values ($1,$2,$3,$4,'pending')
    on conflict (reg_id, workout_id) do update set value=excluded.value, video=excluded.video, state='pending', created_at=now(), reviewed_by=null`,
    [reg.id, w.id, JSON.stringify(value), video]);
  dirty();
  return { ok: true, score: { reg_id: reg.id, workout_id: w.id, value, video, state: 'pending' } };
});

/* ---------- organizer panel ---------- */
route('GET', '/api/admin/state', async (req, res, u) => {
  need(u);
  const headEvents=await headJudgeEvents(u);
  if(!['owner','admin','judge'].includes(u.role)&&!headEvents.length)throw new HttpError(403,'Нет доступа');
  const pending = (await db.query(`select s.id, s.workout_id, s.value, s.video, s.state, s.created_at, r.id reg, r.event_id, r.div_id, r.person, r.team
    from scores s join registrations r on r.id=s.reg_id where s.state='pending' order by s.created_at`)).rows
    .map(s => ({ id: s.id, workout: s.workout_id, value: s.value, video: s.video, reg: s.reg, event: s.event_id, div: s.div_id, team: s.team, name: `${s.person.last || ''} ${s.person.first || ''}`.trim() }));
  const current=await publicContent();
  const canReadRace=['owner','admin','judge'].includes(u.role)||headEvents.includes(raceHeats.EVENT_ID);
  const MANUAL_FINISH_STARTS=canReadRace?await manualRaceStarts(current.payload.EVENTS.find(e=>e.id===raceHeats.EVENT_ID)):{};
  const DRAFT_RESULTS = lastDraftResults;
  if (u.role === 'judge' || !['owner','admin'].includes(u.role)) {
    const rr = (await db.query(`select id, pub, event_id, div_id, person, team, status, team_role from registrations where status in ${ACTIVE} order by created_at`)).rows;
    return { role: u.role, HEAD_EVENTS:headEvents, MANUAL_FINISH_STARTS, PENDING: pending.filter(s=>u.role==='judge'||headEvents.includes(s.event)), DRAFT_RESULTS:Object.fromEntries(Object.entries(DRAFT_RESULTS).filter(([k])=>u.role==='judge'||headEvents.includes(k.split(/[:@]/)[0]))), SCORES: (await db.query('select id, reg_id, workout_id, value, state from scores')).rows.map(scoreOut).filter(s=>u.role==='judge'||rr.some(r=>r.id===s.reg&&headEvents.includes(r.event_id))),
      REGS: rr.filter(r=>u.role==='judge'||headEvents.includes(r.event_id)).map(r => ({ id: r.id, pub: r.pub, event: r.event_id, div: r.div_id, person: { first: r.person.first, last: r.person.last, gender: r.person.gender }, team: r.team, status: r.status, role: r.team_role })) };
  }
  const promos = (await db.query("select data->'PROMOS' as promos from content where id=1")).rows[0]?.promos || [];
  const used = await promoUsed();
  const staff = (await db.query('select email, name, role from staff order by created_at')).rows;
  const leads = (await db.query('select * from leads order by created_at desc')).rows;
  const regs = (await db.query('select r.*, u.email, (t.id is not null) is_cap from registrations r left join users u on u.id=r.user_id left join teams t on t.captain_reg=r.id where r.archived_at is null order by r.created_at')).rows;
  return {
    role: u.role, HEAD_EVENTS:headEvents, MANUAL_FINISH_STARTS,
    PROMOS: promos.map(p => ({ ...p, used: used[p.code] || 0 })),
    ACCESS: [{ email: u.role === 'owner' ? u.email : '', name: 'Владелец', role: 'owner' }, ...staff],
    CLUB_LEADS: leads.map(l => ({ id: l.id, date: new Date(l.created_at.getTime() + 8 * 3600e3).toISOString().slice(0, 10), name: l.name, phone: l.phone, dir: l.dir, who: l.who, age: l.age, time: l.pref_time, status: l.status })),
    REGS: regs.map(r => ({ ...orderOut(r), email: r.email || '', captain: !!r.is_cap })),
    DRAFT_RESULTS,
    PENDING: pending,
    SCORES: (await db.query('select id, reg_id, workout_id, value, state from scores')).rows.map(scoreOut),
    KID_DUPES: await kidDupes(),
    ...(u.role === 'owner' ? { PENALTIES: Object.fromEntries(regs.filter(r => r.penalty).map(r => [r.id, r.penalty])) } : {}),
    WAIVERS: [...new Set(['Рекорд Талант', ...(await db.query("select waiver, count(*) n from registrations where waiver is not null group by 1 order by n desc limit 20")).rows.map(r => r.waiver)])],
    CREW: (await db.query('select * from crew order by created_at')).rows.map(crewOut),
    CREW_CFG: Object.fromEntries((await db.query('select * from crew_rates')).rows.map(r => [r.event_id, { rates: r.rates, shift: Number(r.shift_hours) }])),
  };
});
const scoreOut = s => ({ id: s.id, reg: s.reg_id, workout: s.workout_id, value: s.value, state: s.state });

/* organizers: look up an athlete — profile, children / parents, history of starts */
const likeQ = q => '%' + String(q).toLowerCase().replace(/ё/g, 'е').replace(/[%_\\]/g, '') + '%';
const NORM_SQL = x => `translate(lower(coalesce(${x},'')),'ё','е')`;
route('POST', '/api/admin/athletes', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const q = str(body.q, 80).trim();
  if (q.length < 2) return { list: [] };
  const words = q.split(/\s+/).slice(0, 3).map(likeQ), digits = q.replace(/\D/g, '');
  const userHay = `${NORM_SQL("u.profile->>'last'")} || ' ' || ${NORM_SQL("u.profile->>'first'")} || ' ' || lower(u.email)`;
  const users = (await db.query(`select u.id, u.email, u.profile, u.created_at, (select count(*)::int from kid_guardians g where g.user_id=u.id) kids,
      (select count(*)::int from registrations r where r.user_id=u.id or r.athlete_user=u.id) regs from users u
    where (${words.map((_, i) => `${userHay} like $${i + 1}`).join(' and ')})${digits.length >= 5 ? ` or regexp_replace(coalesce(u.profile->>'phone',''),'\\D','','g') like $${words.length + 1}` : ''}
    order by u.profile->>'last', u.profile->>'first' limit 30`, digits.length >= 5 ? [...words, '%' + digits.slice(-10) + '%'] : words)).rows;
  const kidHay = `${NORM_SQL('k.last')} || ' ' || ${NORM_SQL('k.first')}`;
  const kids = (await db.query(`select k.id, k.first, k.last, k.dob, k.owner_user, (select count(*)::int from registrations r where r.who=k.id) regs,
      (select coalesce(json_agg(coalesce(nullif(trim(coalesce(x.profile->>'first','') || ' ' || coalesce(x.profile->>'last','')),''), x.email)), '[]') from kid_guardians g join users x on x.id=g.user_id where g.kid_id=k.id) parents
    from kids k where ${words.map((_, i) => `${kidHay} like $${i + 1}`).join(' and ')} order by k.last, k.first limit 30`, words)).rows;
  // people known only from registrations (no account any more, or imported results)
  const regHay = `${NORM_SQL("person->>'last'")} || ' ' || ${NORM_SQL("person->>'first'")}`;
  const guests = (await db.query(`select person->>'last' last, person->>'first' first, coalesce(person->>'dob','') dob, count(*)::int regs from registrations
    where user_id is null and athlete_user is null and who in ('me','offline') and ${words.map((_, i) => `${regHay} like $${i + 1}`).join(' and ')} group by 1,2,3 order by 1,2 limit 20`, words)).rows;
  // Search includes athletes who appear only in historical archive results;
  // do not create registrations or artificial user accounts for them.
  const known = new Set([
    ...users.map(x => archiveHistory.profileKey(x.profile || {})),
    ...kids.map(k => archiveHistory.profileKey(k)),
    ...guests.map(g => archiveHistory.profileKey(g)),
  ]);
  const archiveOnly = archiveHistory.archivePeople(recordCup)
    .filter(p => !known.has(p.id) && words.length > 0
      && q.toLowerCase().replace(/ё/g,'е').trim().split(/\s+/).every(token =>
        archiveHistory.normalized(p.name).includes(archiveHistory.normalized(token))))
    .slice(0, 25);
  return { list: [
    ...users.map(x => ({ type: 'user', id: String(x.id), name: `${x.profile.last || ''} ${x.profile.first || ''}`.trim() || x.email, dob: x.profile.dob || '', email: x.email, kids: x.kids, regs: x.regs })),
    ...kids.map(k => ({ type: 'kid', id: k.id, name: `${k.last} ${k.first}`, dob: k.dob, parents: k.parents, regs: k.regs, moved: !!k.owner_user })),
    ...guests.map(g => ({ type: 'guest', id: JSON.stringify([g.last || '', g.first || '', g.dob]), name: `${g.last || ''} ${g.first || ''}`.trim(), dob: g.dob, regs: g.regs })),
    ...archiveOnly.map(p => ({ type: 'archive', id: p.id, name: p.name, dob: '', regs: 0, archived: p.starts })),
  ] };
});
route('POST', '/api/admin/athlete', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const type = str(body.type, 10), id = str(body.id, 300);
  const userCard = x => ({ id: String(x.id), email: x.email, created: x.created_at, profile: x.profile || {}, avatar: x.avatar || '' });
  const regsOut = async rows => {
    const finishes=await raceFinishesForOrders(rows);
    const heats=await raceHeatsForOrders(rows.filter(r=>!finishes.has(r.id)));
    return rows.map(r=>({...orderOut(r),email:r.email||'',created:r.created_at,
      raceFinish:finishes.get(r.id),raceHeat:heats.get(r.id),
      ...(u.role==='owner'&&r.penalty?{penalty:r.penalty}:{})}));
  };
  const regSel = `select r.*, x.email from registrations r left join users x on x.id=r.user_id`;
  if (type === 'user') {
    const x = (await db.query('select * from users where id=$1', [Number(id) || 0])).rows[0];
    if (!x) throw bad('Аккаунт не найден');
    const kids = (await db.query(`select k.*, (select coalesce(json_agg(json_build_object('id', g2.user_id, 'email', y.email, 'name', trim(coalesce(y.profile->>'first','') || ' ' || coalesce(y.profile->>'last','')))), '[]')
        from kid_guardians g2 join users y on y.id=g2.user_id where g2.kid_id=k.id and g2.user_id<>$1) others
      from kids k join kid_guardians g on g.kid_id=k.id where g.user_id=$1 order by k.dob`, [x.id])).rows;
    const fromKid = (await db.query('select id, first, last, dob from kids where owner_user=$1', [x.id])).rows;
    const regs = (await db.query(`${regSel} where (r.who='me' and r.user_id=$1) or r.athlete_user=$1 order by r.created_at desc`, [x.id])).rows;
    const kidRegs = (await db.query(`${regSel} where r.user_id=$1 and r.who<>'me' order by r.created_at desc`, [x.id])).rows;
    const crew = (await db.query('select * from crew where user_id=$1 order by created_at desc', [x.id])).rows;
    return { type, user: userCard(x), kids: kids.map(k => ({ id: k.id, first: k.first, last: k.last, dob: k.dob, gender: k.gender, affiliate: k.affiliate, size:k.size, print:k.print, others: k.others })),
      fromKid, regs: await regsOut(regs), kidRegs: await regsOut(kidRegs), archived: [...archiveHistory.historyForPerson(recordCup, x.profile || {}), ...(await unlinkedHistoryForPeople([{ person: x.profile || {}, who: 'self' }]))], crew: crew.map(c => ({ event: c.event_id, role: c.role, status: c.status })) };
  }
  if (type === 'kid') {
    const k = (await db.query('select * from kids where id=$1', [id])).rows[0];
    if (!k) throw bad('Ребёнок не найден');
    const parents = (await db.query('select y.*, g.created_at linked from kid_guardians g join users y on y.id=g.user_id where g.kid_id=$1 order by g.created_at', [k.id])).rows;
    const owner = k.owner_user ? (await db.query('select * from users where id=$1', [k.owner_user])).rows[0] : null;
    const regs = (await db.query(`${regSel} where r.who=$1 order by r.created_at desc`, [k.id])).rows;
    return { type, kid: { id: k.id, first: k.first, last: k.last, dob: k.dob, gender: k.gender, affiliate: k.affiliate, size:k.size, print:k.print, created: k.created_at },
      parents: parents.map(y => ({ ...userCard(y), linked: y.linked })), owner: owner ? userCard(owner) : null, regs: await regsOut(regs), archived: [...archiveHistory.historyForPerson(recordCup, k), ...(await unlinkedHistoryForPeople([{ person: k, who: 'self' }]))] };
  }
  if (type === 'guest') {
    let key; try { key = JSON.parse(id); } catch (_) { throw bad('Неверный запрос'); }
    const regs = (await db.query(`${regSel} where r.user_id is null and r.athlete_user is null and r.who in ('me','offline') and coalesce(r.person->>'last','')=$1 and coalesce(r.person->>'first','')=$2 and coalesce(r.person->>'dob','')=$3 order by r.created_at desc`, key.slice(0, 3).map(String))).rows;
    return { type, guest: { last: key[0], first: key[1], dob: key[2] }, regs: await regsOut(regs), archived: archiveHistory.historyForPerson(recordCup, { last: key[0], first: key[1], dob: key[2] }) };
  }
  if (type === 'archive') {
    const match = archiveHistory.archivePeople(recordCup).find(p => p.id === id);
    if (!match) throw bad('Архивный атлет не найден');
    return { type, archivePerson: { name: match.name }, archived: archiveHistory.historyForArchiveName(recordCup, id), regs: [] };
  }
  throw bad('Неверный запрос');
});
/* internal penalty notes: only the owner writes and reads them */
route('POST', '/api/admin/penalty', async (req, res, u, body) => {
  need(u, 'owner');
  const text = String(body.text == null ? '' : body.text).replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 500);
  const r = await db.query('update registrations set penalty=$2 where id=$1 returning id', [str(body.reg, 40), text || null]);
  if (!r.rows.length) throw bad('Участник не найден');
  return { reg: r.rows[0].id, text };
});
route('POST', '/api/admin/score', async (req, res, u, body) => {
  need(u);
  const reg = (await db.query('select * from registrations where id=$1', [str(body.reg, 40)])).rows[0];
  if (!reg) throw bad('Регистрация не найдена');
  if(!['owner','admin','judge'].includes(u.role)&&!(await headJudgeEvents(u)).includes(reg.event_id))throw new HttpError(403,'Нет доступа к результатам этого старта');
  const manual=body.manualFinish!==undefined;
  if(reg.status!=='paid'&&!(manual&&reg.event_id===raceHeats.EVENT_ID&&reg.status==='new'))
    throw bad('Результат можно внести после оплаты');
  const ev = ((await rawContent()).EVENTS || []).find(e => e.id === reg.event_id);
  const w = ev && (ev.workouts || []).find(x => x.id === body.workout); if (!w) throw bad('Задание не найдено');
  if (w.divs && w.divs.length && !w.divs.includes(reg.div_id)) throw bad('У этой категории нет такого комплекса');
  if(manual&&!manualFinish.allows(ev,reg.div_id,w))throw bad('Ручной финиш для этой категории выключен');
  if (!manual&&(body.value === null || body.value === '')) {
    await db.query('delete from scores where reg_id=$1 and workout_id=$2', [reg.id, w.id]); dirty(); return { score: null };
  }
  let raw=body.value;
  if(manual){
    const heat=ev.id===raceHeats.EVENT_ID?(await manualRaceStarts(ev))[reg.id]:null;
    if(ev.id===raceHeats.EVENT_ID&&!heat)throw bad('У атлета пока нет опубликованного захода');
    if(heat&&body.manualFinish?.start!==heat.start)throw bad('Время захода изменилось. Обновите страницу');
    try { raw=heat?manualFinish.heatResult(heat.start,heat.firstStart,body.manualFinish?.finish):
      manualFinish.result(body.manualFinish?.start,body.manualFinish?.finish); }
    catch(e) { throw bad(e.message); }
  }
  const value = checkValue(w.type, raw);
  const r = await db.query(`insert into scores(reg_id, workout_id, value, video, state, reviewed_by) values ($1,$2,$3,null,'accepted',$4)
    on conflict (reg_id, workout_id) do update set value=excluded.value, state='accepted', reviewed_by=excluded.reviewed_by returning id, reg_id, workout_id, value, state`,
    [reg.id, w.id, JSON.stringify(value), u.email]);
  dirty();
  return { score: scoreOut(r.rows[0]) };
});

/* Individual club section writes do not replace competitions, registrations or other site sections. */
const CLUB_SECTION_FIELDS={
 hero:{kicker:0,slogan:0},about:{heading:0,intro:0,intro2:0,intro3:0,audience:2,facts:2},
 mission:{heading:0,intro:0,cards:2},values:{heading:0,cards:2},
 dirs:{talentTitle:0,talentText:0,adult:3,kids:3},coaches:{cards:6},
 schedule:{gym:0,rows:4,sections:3,types:2},prices:{intro:0,rows:4},
 space:{heading:0,intro:0,comfort:0,floor0:1,floor1:1},photos:{heading:0},
 why:{heading:0,cards:2},tournaments:{heading:0,intro:0,extra:0,cards:2},
 forall:{heading:0,intro:0,cards:2},trial:{heading:0,intro:0,call:0,dirs:1,who:1,time:1},
 contacts:{hours:0}
};
function cleanClubSection(section,value){
 const fields=Object.hasOwn(CLUB_SECTION_FIELDS,section)?CLUB_SECTION_FIELDS[section]:null;
 if(!fields||!value||typeof value!=='object'||Array.isArray(value))throw bad('Неизвестный раздел');
 const clean={};
 const cell=(v,max=3000)=>{if(typeof v!=='string'||v.length>max)throw bad('Слишком длинное или неверное поле');return v.trim();};
 for(const [key,n] of Object.entries(fields)){
  const v=section==='schedule'&&key==='types'?(value[key]??[]):value[key];
  if(!n)clean[key]=cell(v);
  else{
   if(!Array.isArray(v)||v.length>(section==='schedule'?1000:80)||v.some(r=>!Array.isArray(r)||r.length!==n))throw bad('Неверные строки раздела');
   clean[key]=v.map(r=>r.map((v,i)=>cell(v,section==='coaches'&&key==='cards'&&i===2?200000:3000))).filter(r=>r.some(Boolean));
  }
 }
 if(section==='schedule'&&clean.types.some(r=>!r[0]||r[0].length>100||!['group','section'].includes(r[1])))throw bad('Неверный вид тренировки');
 if(section==='schedule'&&(clean.rows.some(r=>!r[0]||!r[1]||!r[2])||clean.sections.some(r=>!r[0]||!r[1])))throw bad('Заполните название, дни и время тренировки');
 if(section==='prices'&&clean.rows.some(r=>!r[0]||!/^\d{1,8}$/.test(r[1])))throw bad('Укажите название и цену целым числом');
 if(section==='coaches'&&clean.cards.some(r=>!r[0]||(r[2]&&!(/^\/img\/[A-Za-z0-9._-]+$/.test(r[2])||r[2].length<=200000&&/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(r[2])))))throw bad('Некорректное имя или фото');
 if(section==='trial'&&['dirs','who','time'].some(k=>!clean[k].length||clean[k].some(r=>!r[0])))throw bad('Оставьте хотя бы один вариант в каждом списке');
 return clean;
}
route('PATCH','/api/admin/club-section',async(req,res,u,body)=>{
 need(u,'owner','admin');
 const section=String(body.section||''),value=cleanClubSection(section,body.value);
 await db.query("update content set data=jsonb_set(data,'{SITE}',coalesce(data->'SITE','{}'::jsonb)||jsonb_build_object('clubSections',coalesce(data#>'{SITE,clubSections}','{}'::jsonb)||jsonb_build_object($1::text,$2::jsonb)),true),updated_at=now(),updated_by=$3 where id=1",[section,JSON.stringify(value),u.email]);
 dirty();
 return {ok:true};
});

route('GET','/api/admin/event-photos/:id',async(req,res,u,body,{id})=>{
  need(u,'owner','admin');
  const data=await rawContent();
  if(!data.EVENTS.some(e=>e.id===id))throw new HttpError(404,'Сначала сохраните старт');
  const albums=data.eventPhotos?.[id] || [];
  return {albums,revision:sha(JSON.stringify(albums))};
});
route('PATCH','/api/admin/event-photos/:id',async(req,res,u,body,{id})=>{
  need(u,'owner','admin');
  if(!Array.isArray(body.albums))throw bad('Проверьте список альбомов');
  const seen=new Set();
  const albums=body.albums.map((item,i)=>{
    const title=String(item?.title||'').trim();
    const link=String(item?.url||'').trim();
    let url;
    try{url=new URL(link);}catch{}
    if(!url||!/^https?:$/.test(url.protocol)||url.username||url.password||link.length>4096||title.length>100)
      throw bad('Проверьте ссылку и название альбома №'+(i+1));
    if(seen.has(url.href))throw bad('Ссылка на альбом повторяется');
    seen.add(url.href);
    return {title,url:url.href};
  });
  await db.tx(async q=>{
    const data=(await q('select data from content where id=1 for update')).rows[0].data;
    if(!data.EVENTS.some(e=>e.id===id))throw new HttpError(404,'Старт не найден');
    if(sha(JSON.stringify(data.eventPhotos?.[id]||[]))!==body.revision)
      throw new HttpError(409,'Список альбомов изменился. Откройте его заново');
    await q(`update content set data=jsonb_set(data,'{eventPhotos}',
      coalesce(data->'eventPhotos','{}'::jsonb)||jsonb_build_object($1::text,$2::jsonb)),
      updated_at=now(),updated_by=$3 where id=1`,[id,JSON.stringify(albums),u.email]);
  });
  dirty();
  return {albums};
});

route('PATCH', '/api/admin/event-location/:id', async (req, res, u, body, {id}) => {
  need(u, 'owner', 'admin');
  if (typeof body.city !== 'string' || typeof body.place !== 'string' || body.city.length > 120 || body.place.length > 300)
    throw bad('Проверьте длину города и адреса');
  const city = body.city.trim(), place = body.place.trim();
  if (!city) throw bad('Укажите город');
  const result = await db.query(
    `update content set data=jsonb_set(data,'{EVENTS}',(
       select jsonb_agg(case when event->>'id'=$1 then event || jsonb_build_object('city',$2::text,'place',$3::text)
                             else event end order by position)
       from jsonb_array_elements(data->'EVENTS') with ordinality as items(event, position)
     )),updated_at=now(),updated_by=$4
     where id=1 and exists (select 1 from jsonb_array_elements(data->'EVENTS') event where event->>'id'=$1)
     returning id`, [id,city,place,u.email]);
  if (!result.rows.length) throw new HttpError(404,'Старт не найден');
  dirty();
  return {city,place};
});

route('PUT', '/api/admin/content', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  if (!Array.isArray(body.EVENTS) || typeof body.SITE !== 'object' || !Array.isArray(body.PROMOS)) throw bad('Неверные данные');
  const PROMOS = body.PROMOS.map(p => ({ code: str(p.code, 40).toUpperCase(), kind: p.kind === 'rub' ? 'rub' : 'pct', value: Math.max(0, +p.value || 0), event: str(p.event, 40) || 'all',
    limit: Math.max(0, parseInt(p.limit, 10) || 0), until: /^\d{4}-\d{2}-\d{2}$/.test(p.until || '') ? p.until : '', note: str(p.note, 120) })).filter(p => p.code);
  const EVENTS = body.EVENTS.map(({photoAlbums,...e}) => ({ ...e, divisions: (e.divisions || []).map(d => ({ ...d, taken: 0 })) }));
  const removed=(await db.query(`select distinct f.event_id from financial_operations f
    where not exists(select 1 from jsonb_array_elements($1::jsonb) ev where ev->>'id'=f.event_id)
    and exists(select 1 from content c cross join lateral jsonb_array_elements(c.data->'EVENTS') ev where c.id=1 and ev->>'id'=f.event_id)`,[JSON.stringify(EVENTS)])).rows;
  if(removed.length)throw bad('Старт с финансовой историей можно завершить или скрыть, его нельзя удалить');
  await db.query("update content set data=jsonb_set($1::jsonb,'{SITE,clubSections}',coalesce(data#>'{SITE,clubSections}','{}'::jsonb),true)||jsonb_build_object('eventPhotos',coalesce(data->'eventPhotos','{}'::jsonb)), updated_at=now(), updated_by=$2 where id=1", [{ EVENTS, SITE: body.SITE, PROMOS }, u.email]);
  dirty();
  return { ok: true };
});

/* Account access uses staff for organizers and the existing crew roster for event roles. */
route('GET', '/api/admin/access/accounts', async (req, res, u) => {
  need(u, 'owner', 'admin');
  const term = str(new URL(req.url, 'http://local').searchParams.get('q'), 120);
  if (term.length < 2) return { accounts: [] };
  const { rows } = await db.query(`select id::text, email,
    concat_ws(' ', profile->>'last', profile->>'first', profile->>'patronymic') as name
    from users
    where position(lower($1) in lower(email)) > 0
       or position(lower($1) in lower(concat_ws(' ',profile->>'last',profile->>'first',profile->>'patronymic'))) > 0
       or position(lower($1) in lower(concat_ws(' ',profile->>'first',profile->>'last',profile->>'patronymic'))) > 0
    order by email limit 20`, [term]);
  return { accounts: rows.filter(a => !isOwner(a.email)) };
});
route('GET', '/api/admin/access', async (req, res, u) => {
  need(u, 'owner', 'admin');
  const { rows } = await db.query(`select c.id::text, c.name, u.email, c.role, c.event_id as event
    from crew c join users u on u.id=c.user_id
    where c.status='confirmed' and c.role in ('head_judge','judge')
    order by c.event_id,c.name,c.id`);
  const organizers = u.role === 'owner'
    ? (await db.query("select email, name, role from staff where role in ('admin','judge') order by name")).rows
    : [];
  return { assignments: [...organizers, ...rows] };
});
route('POST', '/api/admin/access', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const role = body.role;
  if (!['admin', 'head_judge', 'judge'].includes(role)) throw bad('Выберите роль');
  if (role === 'admin') need(u, 'owner');
  const accountId = str(body.account, 20);
  const event = str(body.event, 60);
  if (role !== 'admin' && !((await rawContent()).EVENTS || []).some(e => e.id === event)) throw bad('Выберите соревнование');
  await db.tx(async q => {
    const account = (await q(`select id, email, concat_ws(' ',profile->>'last',profile->>'first') name
      from users where id::text=$1 for update`, [accountId])).rows[0];
    if (!account || isOwner(account.email)) throw bad('Выберите зарегистрированного пользователя');
    const name = account.name.trim() || account.email;
    if (role === 'admin') {
      await q("insert into staff(email,name,role) values($1,$2,'admin') on conflict(email) do update set name=excluded.name,role=excluded.role", [account.email, name]);
      return;
    }
    const previous = (await q('select id,role from crew where user_id=$1 and event_id=$2 for update', [account.id, event])).rows[0];
    if (previous && !['head_judge','judge'].includes(previous.role)) throw bad('У пользователя уже другая должность в команде старта');
    const existing = await q(`update crew set role=$3, status='confirmed', updated_by=$4
      where user_id=$1 and event_id=$2 returning id`, [account.id, event, role, u.email]);
    if (!existing.rows.length) {
      await q(`insert into crew(user_id,event_id,role,name,status,source,updated_by)
        values($1,$2,$3,$4,'confirmed','manual',$5)`, [account.id, event, role, name, u.email]);
    }
  });
  return { ok: true };
});
route('DELETE', '/api/admin/access/:id', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  const { rows } = await db.query(`update crew set status='declined', updated_by=$2
    where id::text=$1 and user_id is not null and status='confirmed' and role in ('head_judge','judge')
    returning id`, [p.id, u.email]);
  if (!rows.length) throw new HttpError(404, 'Назначение не найдено');
  return { ok: true };
});

route('POST', '/api/admin/staff', async (req, res, u, body) => {
  need(u, 'owner');
  const email = str(body.email, 254).toLowerCase(), name = str(body.name, 80), role = body.role === 'judge' ? 'judge' : 'admin';
  if (!name) throw bad('Укажите имя');
  if (!isEmail(email)) throw bad('Нужен email, под которым человек входит на сайт');
  if (isOwner(email)) throw bad('Это владелец');
  await db.query('insert into staff(email, name, role) values ($1,$2,$3) on conflict (email) do update set name=excluded.name, role=excluded.role', [email, name, role]);
  return { ok: true };
});
route('DELETE', '/api/admin/staff/:email', async (req, res, u, body, p) => {
  need(u, 'owner');
  await db.query('delete from staff where email=$1', [decodeURIComponent(p.email).toLowerCase()]);
  return { ok: true };
});

route('PATCH', '/api/admin/leads/:id', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  await db.query('update leads set status=$1 where id=$2', [body.status === 'done' ? 'done' : 'new', +p.id || 0]);
  return { ok: true };
});
route('DELETE', '/api/admin/leads/:id', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  await db.query('delete from leads where id=$1', [+p.id || 0]);
  return { ok: true };
});

route('POST', '/api/admin/regs/paid', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(x => str(x, 40)).filter(Boolean).slice(0, 1000);
  if (!ids.length) throw bad('Не выбраны заявки');
  const orders=[];
  for(const id of [...new Set(ids)].sort()){
    const reg=await finance.lockRegistration(db.query.bind(db),id);
    if(reg?.status!=='new'||reg.waiver||reg.finance_check)continue;
    const due=reg.due-reg.paid;
    const row=due>0?await finance.receive(db.query.bind(db),reg,due,u,{method:reg.event_id===raceHeats.EVENT_ID?'cash':null}):
      (await db.query("update registrations set status='paid' where id=$1 returning *",[id])).rows[0];
    orders.push(orderOut(row));
  }
  dirty();
  return {orders};
});

async function financeEvent(u,id) {
  // The current staff model grants organizers access to all events; event-assigned crew are judges.
  need(u,'owner','admin');
  const event=((await rawContent()).EVENTS||[]).find(e=>e.id===id);
  if(!event)throw new HttpError(404,'Старт не найден');
  return event;
}

route('GET','/api/admin/finance/:event',async(req,res,u,body,{event})=>{
  const ev=await financeEvent(u,event);
  return db.tx(async q=>{
    await q('set transaction isolation level repeatable read read only');
    const regs=(await q('select * from registrations where event_id=$1 order by created_at,id',[ev.id])).rows;
    const operations=(await q('select * from financial_operations where event_id=$1 order by created_at desc,id desc',[ev.id])).rows;
    return finance.report(regs,operations.map(({request_hash,...op})=>op));
  });
});

route('POST','/api/admin/finance/:event/:reg',async(req,res,u,body,{event,reg})=>{
  const ev=await financeEvent(u,event),q=db.query.bind(db);
  let r=await finance.lockRegistration(q,decodeURIComponent(reg));
  if(!r||r.event_id!==ev.id)throw new HttpError(404,'Заявка не найдена в этом старте');
  if(body.cancel===true){
    if(!['defer','no_refund','full','partial'].includes(body.action))throw bad('Выберите решение о возврате');
    if(!['cancelled','refunded','blocked'].includes(r.status)){
      r=(await q("update registrations set status='cancelled',team_role=null,updated_by=$2 where id=$1 returning *",[r.id,u.email])).rows[0];
      await fixCaptain(r.event_id,r.div_id,r.team);
    }
  }
  const order=await finance.applyDecision(q,r,body,u);
  dirty();
  return {order:orderOut(order)};
});
/* organizer: an athlete without an account (registered at the desk); can be linked to an account later */
route('POST', '/api/admin/regs/offline', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const c = await rawContent();
  const ev = (c.EVENTS || []).find(e => e.id === body.event); if (!ev) throw bad('Старт не найден');
  const div = (ev.divisions || []).find(d => d.id === body.div); if (!div) throw bad('Выберите категорию');
  const createTeam = body.createTeam === true;
  if (createTeam && div.type !== 'team') throw bad('Выберите командную категорию');
  const pin = body.person || {}, person = cleanPerson(pin, false);
  if (!person.last || !person.first) throw bad('Укажите фамилию и имя');
  if (!person.dob) throw bad('Укажите дату рождения');
  const age = ev.ageMode === 'year' ? (+String(ev.date).slice(0, 4) - +person.dob.slice(0, 4)) : ageOn(person.dob, ev.date || today());
  if ((div.g === 'M' || div.g === 'F') && person.gender !== div.g) throw bad(div.g === 'M' ? 'Категория только для мужчин' : 'Категория только для женщин');
  if (div.min && age < div.min) throw bad(`Категория с ${div.min} лет, атлету ${age}`);
  if (div.max && age > div.max) throw bad(`Категория до ${div.max} лет, атлету ${age}`);
  const size = [...ADULT_SIZES, ...KID_SIZES].includes(body.size) ? body.size : null;
  const snap = { ...person, size: size || '' };
  if (age < 18) snap.parent = nm(pin.parent, 80);
  const out = await db.tx(async q => {
    await q('select pg_advisory_xact_lock(hashtext($1))', [`${ev.id}:${div.id}`]);
    if (await samePersonReg(q, ev, div, snap)) throw bad(SAME_MSG(snap));
    let team = null, createdTeam = null;
    if (createTeam) {
      if (!mixRoom(div, [], sexOf({person}))) throw bad('В этой категории нет места для атлета этого пола');
      createdTeam = await createCompetitionTeam(q, ev, div, body.team);
      team = createdTeam.name;
    } else if (div.type === 'team') {
      const name = str(body.team, 30);
      if (!name) throw bad('Выберите команду');
      team = (await q('select name from teams where event_id=$1 and div_id=$2 and name=$3', [ev.id, div.id, name])).rows[0]?.name;
      if (!team) throw bad('Команда не найдена в этой категории');
      const roster = await teamRoster(q, ev.id, div.id, team);
      const main = roster.filter(r => ['new','paid'].includes(r.status));
      if (!main.length) throw bad('У команды нет действующего состава');
      if (roster.some(r => r.person.dob === snap.dob && normName(r.person.last) === normName(snap.last)
        && normName(r.person.first).split(' ')[0] === normName(snap.first).split(' ')[0])) throw bad('Атлет уже записан в эту команду');
      if (main.length >= (+div.size || 2)) throw bad('В команде нет свободных мест');
      if (!mixRoom(div, main, sexOf({person}))) throw bad('В команде нет свободного места для атлета этого пола');
    } else {
      const n = (await q(`select count(*)::int n from registrations where event_id=$1 and div_id=$2 and status in ${ACTIVE}`, [ev.id, div.id])).rows[0].n;
      if (div.limit && n >= div.limit && !body.overLimit) throw bad('Места в категории закончились');
    }
    const price = +div.price || 0;
    const id = `RC-${today().slice(5, 7)}${today().slice(8)}-${rnd(5)}`;
    await q(`insert into registrations(id, pub, user_id, event_id, div_id, who, person, size, price, due, paid, status, publish, photo, note, updated_by, team, team_role)
      values ($1,$2,null,$3,$4,'offline',$5,$6,$7,$7,$8,$9,$10,false,$11,$12,$13,$14)`,
      [id, rnd(10), ev.id, div.id, snap, size, price, 0, price === 0 ? 'paid' : 'new', !!body.publish, str(body.note, 500), 'offline:' + u.email, team, team ? 'main' : null]);
    if (createdTeam) await q('update teams set captain_reg=$1 where id=$2', [id, createdTeam.id]);
    const reg=await finance.lockRegistration(q,id);
    return body.paid&&price>0?finance.receive(q,reg,price,u,{method:ev.id===raceHeats.EVENT_ID?'cash':null}):reg;
  });
  await logConsent(req, 'offline:' + out.id, 'pd', out.id);
  if (body.publish) await logConsent(req, 'offline:' + out.id, 'publish', out.id);
  dirty();
  return { order: { ...orderOut(out), email: '', captain: createTeam } };
});
route('POST', '/api/admin/regs/link', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const email = str(body.email, 254).toLowerCase(), as = body.as === 'kid' ? 'kid' : 'me';
  if (!isEmail(email)) throw bad('Проверьте email');
  let msg = '';
  const out = await db.tx(async q => {
    await q('select pg_advisory_xact_lock(hashtext($1))', ['kids']);
    const r = (await q(`select * from registrations where id=$1 and who='offline' and user_id is null`, [str(body.reg, 30)])).rows[0];
    if (!r) throw bad('Заявка не найдена или уже привязана');
    const acc = (await q('select * from users where lower(email)=$1', [email])).rows[0];
    if (!acc) throw bad('Аккаунта с таким email нет. Пусть атлет (или родитель) сначала войдёт на сайт с этим email — потом привяжите');
    const p = r.person || {};
    let who = 'me';
    if (as === 'me') {
      const has = (await q(`select 1 from registrations where user_id=$1 and who='me' and event_id=$2 and status in ${INTEAM} and id<>$3`, [acc.id, r.event_id, r.id])).rows[0];
      if (has) throw bad('У этого аккаунта уже есть своя заявка на этот старт — лишнюю отмените');
      const prof = acc.profile || {};
      if (!prof.first && !prof.last) await q('update users set profile = profile || $2::jsonb where id=$1', [acc.id, JSON.stringify({ first: p.first, last: p.last, gender: p.gender, dob: p.dob, affiliate: p.affiliate || '', print: p.print || `${p.first} ${p.last}`.toUpperCase(), phone: p.phone || '', ...(r.size && ADULT_SIZES.includes(r.size) ? { size: r.size } : {}) })]);
      msg = 'Заявка привязана: теперь она в «Мои старты» этого аккаунта';
    } else {
      const key = kidKey(p);
      // the same child already in this adult's profile (first name may come without the patronymic)
      const mine = (await q(`select k.id from kids k join kid_guardians g on g.kid_id=k.id where g.user_id=$1 and (k.match_key=$2 or (split_part(k.match_key,'|',1)=$3 and split_part(split_part(k.match_key,'|',2),' ',1)=$4 and k.dob=$5))`,
        [acc.id, key, normName(p.last), normName(p.first).split(' ')[0], p.dob || ''])).rows[0];
      if (mine) who = mine.id;
      else {
        const other = (await q('select id from kids where match_key=$1', [key])).rows[0];
        if (other) throw bad('Этот ребёнок уже есть в профиле другого взрослого. Пусть тот взрослый пригласит этот аккаунт («Пригласить второго взрослого»), потом привяжите');
        who = 'kid' + rnd(8, 'abcdefghijklmnopqrstuvwxyz0123456789');
        const k = cleanPerson({ ...p, size: r.size }, true);
        await q('insert into kids (id, first, last, gender, dob, affiliate, print, match_key, created_by, size) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [who, k.first, k.last, k.gender, k.dob, k.affiliate, k.print, key, acc.id, k.size || null]);
        await q('insert into kid_guardians (kid_id, user_id) values ($1,$2)', [who, acc.id]);
      }
      msg = 'Заявка привязана: ребёнок в профиле этого аккаунта, заявка — в его «Мои старты»';
    }
    const ap = acc.profile || {};
    const person = { ...p, ...(ap.phone && !p.phone ? { phone: ap.phone } : {}), ...(who !== 'me' && !p.parent ? { parent: `${ap.first || ''} ${ap.last || ''}`.trim() } : {}) };
    await q('update registrations set user_id=$2, who=$3, person=$4, updated_by=$5 where id=$1', [r.id, acc.id, who, person, 'linked:' + u.email]);
    return (await q('select r.*, u.email from registrations r left join users u on u.id=r.user_id where r.id=$1', [r.id])).rows[0];
  });
  dirty();
  return { order: { ...orderOut(out), email: out.email || '' }, msg };
});
route('PATCH', '/api/admin/regs/:id', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  const id = decodeURIComponent(p.id);
  const q=db.query.bind(db);
  const cur = await finance.lockRegistration(q,id);
  if (!cur) throw bad('Регистрация не найдена');
  let st = cur.status, paid = cur.paid, note = cur.note;
  if (body.status !== undefined) {
    if (!['new', 'paid', 'cancelled', 'blocked', 'pending', 'reserve',cur.status].includes(body.status)) throw bad('Для возврата откройте вкладку «Финансы»');
    st = body.status;
    if(['cancelled','blocked'].includes(st)&&['new','paid'].includes(cur.status)&&cur.paid>0)throw bad('Отмените оплаченную заявку через вкладку «Финансы»');
    if (st === 'paid' && ['new','paid'].includes(cur.status) && cur.status !== 'paid' && !cur.waiver && (body.paid === undefined || Number(body.paid) === Number(cur.paid))) paid = Math.max(cur.paid,cur.due);
  }
  if (body.paid !== undefined && !(st === 'paid' && cur.status !== 'paid' && Number(body.paid) === Number(cur.paid))) {
    const v = Math.round(Number(body.paid));
    if (!Number.isFinite(v) || v < 0 || v > 1e7) throw bad('Сумма — целое число рублей от 0');
    paid = v;
  }
  if (body.note !== undefined) note = str(body.note, 1000) || null;
  // free entry granted by the organizer: admitted with 0 paid, the reason is kept (e.g. «Рекорд Талант»)
  let waiver = cur.waiver;
  if (body.waiver !== undefined) {
    waiver = str(body.waiver, 80) || null;
    if (waiver!==cur.waiver&&!['new','paid'].includes(cur.status))throw bad('Бесплатный допуск меняется только у действующей заявки');
    if (waiver) st = 'paid';
  }
  if(paid<cur.paid)throw bad('Для уменьшения остатка используйте «Финансы»');
  if(['new','paid'].includes(st))st=waiver||paid>=cur.due?'paid':'new';
  let div = cur.div_id, warn = '';
  if (body.div !== undefined && body.div !== cur.div_id) {
    const ev = ((await rawContent()).EVENTS || []).find(e => e.id === cur.event_id);
    const from = ev && ev.divisions.find(d => d.id === cur.div_id), to = ev && ev.divisions.find(d => d.id === body.div);
    if (!to) throw bad('Категория не найдена');
    if ((from && from.type === 'team') || to.type === 'team') throw bad('Командные заявки между категориями не переносятся — переносится вся команда, это пока делается вручную');
    const n = (await db.query(`select count(*)::int n from registrations where event_id=$1 and div_id=$2 and status in ${ACTIVE}`, [cur.event_id, to.id])).rows[0].n;
    if (to.limit && n >= to.limit) warn = `В категории «${to.name}» теперь ${n + 1} при лимите ${to.limit}`;
    div = to.id;
  }
  // athlete added by the organizer (no account yet): the organizer keeps the data up to date
  let person = cur.person, size = cur.size, publish = cur.publish;
  if (body.person && cur.who === 'offline' && !cur.user_id) {
    const pin = body.person, np = cleanPerson(pin, false);
    if (!np.last || !np.first) throw bad('Укажите фамилию и имя');
    if (!np.dob) throw bad('Укажите дату рождения');
    person = { ...np, size: cur.person.size || '' };
    const pa = nm(pin.parent, 80); if (pa) person.parent = pa;
    const ev = ((await rawContent()).EVENTS || []).find(e => e.id === cur.event_id);
    const d = ev && ev.divisions.find(x => x.id === div);
    if (ev && d) {
      if ((d.g === 'M' || d.g === 'F') && person.gender !== d.g) throw bad(d.g === 'M' ? 'Категория только для мужчин' : 'Категория только для женщин');
      if (['new', 'paid'].includes(st) && await samePersonReg(db.query.bind(db), ev, d, person, x => x.id === id)) throw bad(SAME_MSG(person));
    }
    if (body.size !== undefined) { size = [...ADULT_SIZES, ...KID_SIZES].includes(body.size) ? body.size : null; person.size = size || ''; }
    if (body.publish !== undefined) publish = !!body.publish;
  }
  if(paid>cur.paid){
    if(cur.finance_check||!['new','paid'].includes(st)||waiver)throw bad('Откройте «Финансы» для проверки оплаты');
    await finance.receive(q,cur,paid-cur.paid,u,{method:cur.event_id===raceHeats.EVENT_ID?'cash':null});
  }
  if(waiver!==cur.waiver){
    await finance.append(q,cur,'waiver',waiver?Math.max(0,cur.due-paid):0,0,u,{comment:waiver||'Бесплатный допуск отозван'});
  }
  const r = await q(`update registrations set status=$1, paid=$2, note=$3, div_id=$4, updated_by=$5, waiver=$6, person=$8, size=$9,publish=$10,
    team_role=case when $1 in ('cancelled','blocked','refunded') then null when team is not null and $1 in ('new','paid') then 'main' else team_role end where id=$7 returning *`,
    [st,paid,note,div,u.email,waiver,id,person,size,publish]);
  if (publish && !cur.publish) await logConsent(req, 'offline:' + id, 'publish', id);
  await fixCaptain(cur.event_id, cur.div_id, cur.team);
  dirty();
  return { order: orderOut(r.rows[0]), warn };
});
/* ---------- Telegram notifications for organizers ---------- */
/* email: events are collected for 30 s and sent as one letter, so a rush of registrations does not flood the mailbox */
let mailQueue = [], mailTimer = null;
async function flushMail() {
  mailTimer = null;
  const items = mailQueue.splice(0); if (!items.length || !mail.configured()) return;
  try {
    const to = (await db.query('select email from notify_emails order by created_at')).rows.map(r => r.email);
    if (!to.length) return;
    const subject = items.length === 1 ? `Рекорд: ${items[0].title}` : `Рекорд: новые уведомления (${items.length})`;
    const text = items.map(i => [i.title.toUpperCase(), ...i.lines].join('\n')).join('\n\n— — —\n\n') + `\n\nПанель организатора: ${SITE_URL()}/#admin\nНастроить уведомления: панель → «Управление сайтом» → «Уведомления на почту».`;
    for (const addr of to) await mail.send({ to: addr, subject, text }).catch(e => console.error('notify mail failed:', e.message));
  } catch (e) { console.error('notify failed:', e.message); }
}
function notify(tgHtml, msg) {
  if (msg && mail.configured()) { mailQueue.push(msg); if (!mailTimer) mailTimer = setTimeout(flushMail, +process.env.NOTIFY_DELAY_MS || 30000); }
  if (tg.configured()) db.query('select chat_id from tg_chats').then(r => tg.send(r.rows.map(x => x.chat_id), tgHtml)).catch(e => console.error('notify tg failed:', e.message));
}
const evName = async id => { const e = ((await rawContent()).EVENTS || []).find(x => x.id === id); return e ? e.name : id; };
const divName = async (evId, divId) => { const e = ((await rawContent()).EVENTS || []).find(x => x.id === evId); const d = e && e.divisions.find(x => x.id === divId); return d ? d.name : divId; };
const rub = n => (Number(n) || 0).toLocaleString('ru-RU').replace(/,/g, ' ') + ' ₽';
const SITE_URL = () => String(process.env.SITE_URL || 'https://recordirk.ru').replace(/\/$/, '');
function tgStart() {
  tg.start({
    onStart: async (chat, code, from) => {
      if (!code) return 'Это бот уведомлений для организаторов «Рекорда». Подключить его можно ссылкой из панели организатора: «Управление сайтом» → «Уведомления в Telegram».';
      const l = (await db.query('delete from tg_links where code=$1 returning email, expires_at', [code])).rows[0];
      if (!l || l.expires_at < new Date()) return 'Ссылка устарела. Создайте новую в панели организатора.';
      const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || '';
      await db.query('insert into tg_chats(chat_id, email, name) values ($1,$2,$3) on conflict (chat_id) do update set email=excluded.email, name=excluded.name', [chat, l.email, name]);
      return '✅ Готово. Сюда будут приходить уведомления: заявки на старты, заявки на пробную, заявки в команду и запросы на возврат.\nОтключить — команда /stop.';
    },
    onStop: async chat => { await db.query('delete from tg_chats where chat_id=$1', [chat]); return 'Уведомления отключены. Подключить снова можно из панели организатора.'; },
  });
}
route('GET', '/api/admin/tg', async (req, res, u) => {
  need(u, 'owner', 'admin');
  const chats = (await db.query('select chat_id, email, name, created_at from tg_chats order by created_at')).rows;
  return { ...tg.status(), chats: chats.map(c => ({ id: c.chat_id, name: c.name || '', email: u.role === 'owner' || c.email === u.email ? c.email || '' : '', created: c.created_at })) };
});
route('POST', '/api/admin/tg/link', async (req, res, u) => {
  need(u, 'owner', 'admin');
  if (!tg.configured()) throw bad('Бот ещё не подключён к сайту');
  if (!tg.bot()) throw bad('Бот запускается, попробуйте через минуту');
  const code = crypto.randomBytes(12).toString('hex');
  await db.query(`delete from tg_links where expires_at < now()`);
  await db.query(`insert into tg_links(code, email, expires_at) values ($1,$2, now() + interval '30 minutes')`, [code, u.email]);
  return { url: `https://t.me/${tg.bot()}?start=${code}` };
});
route('DELETE', '/api/admin/tg/:chat', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  await db.query('delete from tg_chats where chat_id=$1', [decodeURIComponent(p.chat)]);
  return { ok: true };
});
route('POST', '/api/admin/notify/test', async (req, res, u) => {
  need(u, 'owner', 'admin');
  limit('notify-test:' + u.id, 10, 3600e3);
  if (!mail.configured()) throw bad('Отправка писем не настроена');
  const to = (await db.query('select email from notify_emails')).rows.map(r => r.email);
  if (!to.length && !tg.configured()) throw bad('Сначала добавьте адрес');
  notify('🔔 Проверка: уведомления «Рекорда» работают.', { title: 'проверка уведомлений', lines: ['Уведомления работают. Сюда будут приходить заявки на старты, на пробную тренировку, в команду и запросы на возврат.'] });
  return { ok: true, to: to.length };
});
route('GET', '/api/admin/notify', async (req, res, u) => {
  need(u, 'owner', 'admin');
  return { mail: mail.configured(), emails: (await db.query('select email, created_at from notify_emails order by created_at')).rows.map(r => r.email), tg: tg.configured() };
});
route('POST', '/api/admin/notify', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const email = str(body.email, 254).toLowerCase();
  if (!isEmail(email)) throw bad('Проверьте адрес почты');
  if ((await db.query('select count(*)::int n from notify_emails')).rows[0].n >= 10) throw bad('Можно до 10 адресов');
  await db.query('insert into notify_emails(email, added_by) values ($1,$2) on conflict do nothing', [email, u.email]);
  return { ok: true };
});
route('DELETE', '/api/admin/notify/:email', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  await db.query('delete from notify_emails where email=$1', [decodeURIComponent(p.email).toLowerCase()]);
  return { ok: true };
});

/* ---------- crew applications from the site ---------- */
const SELF_ROLES = ['judge', 'volunteer', 'assistant'];
route('POST', '/api/crew/apply', async (req, res, u, body) => {
  need(u);
  limit('crew-apply:' + u.id, 10, 3600e3);
  const ev = ((await rawContent()).EVENTS || []).find(e => e.id === str(body.event, 60));
  if (!ev || ev.status === 'draft' || ev.status === 'ended') throw bad('Набор в команду на этот старт закрыт');
  const p = u.profile || {};
  if (!p.first || !p.last || !p.phone) throw bad('Заполните в анкете имя, фамилию и телефон');
  if (!SELF_ROLES.includes(body.role)) throw bad('Выберите, кем хотите работать');
  if (!body.consent) throw bad('Нужно согласие на обработку персональных данных');
  const avail = (Array.isArray(body.days) ? body.days : []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 14);
  const name = `${p.last} ${p.first}`.trim(), note = str(body.note, 1000) || null;
  let r;
  try {
    const info = { dob: p.dob || '', gym: p.affiliate || '', tg: p.tg || '', gender: p.gender || '' };
    r = await db.query(`insert into crew(event_id, user_id, name, phone, contact, role, status, avail, note, source, info) values ($1,$2,$3,$4,$5,$6,'request',$7,$8,'site',$9) returning *`,
      [ev.id, u.id, name, p.phone, [u.email, p.tg ? 'tg ' + p.tg : ''].filter(Boolean).join(' · '), body.role, avail, note, info]);
  } catch (e) { if (e.code === '23505') throw bad('Вы уже подали заявку в команду этого старта'); throw e; }
  await logConsent(req, 'user:' + u.id, 'pd', 'crew:' + r.rows[0].id);
  const ROLE = { judge: 'судья', volunteer: 'волонтёр', assistant: 'ассистент организатора' };
  notify(`🙋 <b>Заявка в команду</b>\n${tg.esc(ev.name)}\nРоль: ${ROLE[body.role]}${avail.length ? `\nДни: ${avail.map(d => d.slice(8) + '.' + d.slice(5, 7)).join(', ')}` : ''}\n${SITE_URL()}/#admin`,
    { title: 'заявка в команду старта', lines: [`Старт: ${ev.name}`, `Имя: ${name}`, `Телефон: ${p.phone}`, `Email: ${u.email}`, `Роль: ${ROLE[body.role]}`, ...(avail.length ? [`Может: ${avail.map(d => d.slice(8) + '.' + d.slice(5, 7)).join(', ')}`] : []), ...(note ? [`Комментарий: ${note}`] : [])] });
  return { crew: { id: Number(r.rows[0].id), event: ev.id, role: body.role, status: 'request', avail } };
});
route('DELETE', '/api/crew/apply/:id', async (req, res, u, body, p) => {
  need(u);
  const events=((await rawContent()).EVENTS||[]);
  await db.tx(async q=>{
    const c=(await q('select * from crew where id=$1 and user_id=$2 for update',[Number(p.id)||0,u.id])).rows[0];
    if(!c) throw bad('Заявка не найдена');
    const ev=events.find(e=>e.id===c.event_id);
    if(!ev||ev.status==='ended') throw bad('Старт завершён. Заявку можно убрать из своего списка');
    if(Object.values(c.work||{}).some(v=>Number(v)>0)) throw bad('Уже учтены рабочие смены. Для отказа свяжитесь с организатором');
    await q("update crew set status='declined', info=jsonb_set(coalesce(info,'{}'::jsonb),'{withdrawn}','true'::jsonb) where id=$1",[c.id]);
  });
  return {ok:true};
});

route('POST', '/api/starts/hide', async (req,res,u,body)=>{
  need(u);
  const kind=body.kind,id=str(body.id,300);
  let item;
  if(kind==='order') item=(await db.query("select event_id, status from registrations where id=$1 and (user_id=$2 or athlete_user=$2 or who in (select kid_id from kid_guardians where user_id=$2))",[id,u.id])).rows[0];
  else if(kind==='crew' && /^\d+$/.test(id)) item=(await db.query('select event_id,status from crew where id=$1 and user_id=$2',[id,u.id])).rows[0];
  if(kind==='archive') {
    const people=[{person:u.profile||{},who:'self'},...(u.kids||[]).map(k=>({person:k,who:k.id}))];
    const entries=[...people.flatMap(p=>archiveHistory.historyForPerson(recordCup,p.person,p.who)),...(await unlinkedHistoryForPeople(people))];
    const h=entries.find(h=>h.who+'|'+h.id===id);
    if(h) item={event_id:h.event,status:'paid'};
  }
  if(!item) throw bad('Заявка не найдена');
  const ev=((await rawContent()).EVENTS||[]).find(e=>e.id===item.event_id);
  const inactive=kind==='crew'?item.status==='declined':['cancelled','blocked','refunded'].includes(item.status);
  if(ev&&ev.status!=='ended'&&!inactive) throw bad('Сначала отмените актуальную заявку или оформите возврат');
  const key=kind+':'+id;
  const r=await db.query("update users set profile=jsonb_set(profile,'{hiddenStarts}',coalesce(profile->'hiddenStarts','[]'::jsonb)||$2::jsonb) where id=$1 and not coalesce(profile->'hiddenStarts','[]'::jsonb) @> $2::jsonb returning profile->'hiddenStarts' hidden",[u.id,JSON.stringify([key])]);
  return {hidden:r.rows[0]?.hidden||(await db.query("select profile->'hiddenStarts' hidden from users where id=$1",[u.id])).rows[0]?.hidden||[]};
});

/* ---------- event crew: judges, volunteers, venue staff; pay per shift ---------- */
const CREW_ROLES = ['head_judge', 'judge', 'venue_admin', 'assistant', 'volunteer'];
const CREW_ST = ['request', 'confirmed', 'declined'];
const crewOut = c => ({ id: Number(c.id), event: c.event_id, user: c.user_id ? Number(c.user_id) : null, avail: c.avail || [], source: c.source || 'manual', info: c.info || {}, name: c.name, phone: c.phone || '', contact: c.contact || '', role: c.role, status: c.status, rate: c.rate, work: c.work || {}, note: c.note || '' });
const money = (v, label) => { if (v === '' || v == null) return null; const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < 0 || n > 1e6) throw bad(label + ': целое число рублей'); return n; };
function cleanWork(w) {
  const out = {};
  for (const [d, v] of Object.entries(w && typeof w === 'object' ? w : {}).slice(0, 31)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !v) continue;
    if (v.k === 'full' || v.k === 'half') out[d] = { k: v.k };
    else if (v.k === 'h') { const h = Math.round(Number(v.h) * 4) / 4; if (!(h > 0 && h <= 24)) throw bad('Часы: число от 0,25 до 24'); out[d] = { k: 'h', h }; }
  }
  return out;
}
function crewFields(body, cur) {
  const f = { ...cur };
  if (body.name !== undefined) { f.name = nm(body.name, 120); if (!f.name) throw bad('Укажите имя'); }
  if (body.phone !== undefined) f.phone = str(body.phone, 40) || null;
  if (body.contact !== undefined) f.contact = str(body.contact, 200) || null;
  if (body.role !== undefined) { if (!CREW_ROLES.includes(body.role)) throw bad('Неверная должность'); f.role = body.role; }
  if (body.status !== undefined) { if (!CREW_ST.includes(body.status)) throw bad('Неверный статус'); f.status = body.status; }
  if (body.rate !== undefined) f.rate = money(body.rate, 'Ставка');
  if (body.work !== undefined) f.work = cleanWork(body.work);
  if (body.note !== undefined) f.note = str(body.note, 1000) || null;
  f.info={...(cur.info||{})};
  if(body.position!==undefined)f.info.position=nm(body.position,120);
  if(body.paidAmount!==undefined)f.info.paidAmount=money(body.paidAmount,'Выплачено');
  return f;
}
route('POST', '/api/admin/crew', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const ev = str(body.event, 60); if (!ev) throw bad('Не выбран старт');
  const f = crewFields({ role: 'judge', status: 'request', ...body }, {});
  if (!f.name) throw bad('Укажите имя');
  const r = await db.query('insert into crew(event_id, name, phone, contact, role, status, rate, work, note, updated_by, info) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *',
    [ev, f.name, f.phone || null, f.contact || null, f.role, f.status, f.rate ?? null, f.work || {}, f.note || null, u.email, f.info]);
  return { crew: crewOut(r.rows[0]) };
});
route('PATCH', '/api/admin/crew/:id', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  const cur = (await db.query('select * from crew where id=$1', [Number(p.id) || 0])).rows[0];
  if (!cur) throw bad('Человек не найден');
  const f = crewFields(body, cur);
  const r = await db.query('update crew set name=$1, phone=$2, contact=$3, role=$4, status=$5, rate=$6, work=$7, note=$8, updated_by=$9,info=$11 where id=$10 returning *',
    [f.name, f.phone, f.contact, f.role, f.status, f.rate, f.work, f.note, u.email, cur.id, f.info]);
  return { crew: crewOut(r.rows[0]) };
});
route('DELETE', '/api/admin/crew/:id', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  await db.query('delete from crew where id=$1', [Number(p.id) || 0]);
  return { ok: true };
});
/* head judge (confirmed, applied from the site) manages the crew of their start: confirm / decline / mark work; no money */
async function headJudgeEvents(u) {
  return (await db.query(`select distinct event_id from crew where user_id=$1 and role='head_judge' and status='confirmed'`, [u.id])).rows.map(r => r.event_id);
}
async function judgeEvents(u) {
  return (await db.query("select distinct event_id from crew where user_id=$1 and role='judge' and status='confirmed'", [u.id])).rows.map(r => r.event_id);
}
const crewOutNoMoney = c => { const o = crewOut(c); delete o.rate; o.info={...o.info};delete o.info.paidAmount;return o; };
route('GET', '/api/crew/manage', async (req, res, u) => {
  need(u);
  const active = ((await rawContent()).EVENTS||[]).filter(e=>['open','live'].includes(e.status)).map(e=>e.id);
  const mine = (await db.query("select distinct event_id from crew where user_id=$1 and role in ('judge','head_judge') and status in ('request','confirmed')",[u.id])).rows.map(r=>r.event_id);
  const evs=mine.filter(id=>active.includes(id));
  if (!evs.length) throw new HttpError(403, 'Раздел доступен судьям с активной заявкой на активный старт');
  const rows=(await db.query("select event_id,name,role,info from crew where event_id in (select jsonb_array_elements_text($1::jsonb)) and role in ('judge','head_judge') and status in ('request','confirmed') order by name",[JSON.stringify(evs)])).rows;
  return {events:evs,crew:rows.map(c=>({event:c.event_id,name:c.name,role:c.role,position:c.info?.position||''}))};
});
route('PATCH', '/api/crew/manage/:id', async (req, res, u, body, p) => {
  need(u, 'owner');
  const cur = (await db.query('select * from crew where id=$1', [Number(p.id) || 0])).rows[0];
  if (!cur || !(await headJudgeEvents(u)).includes(cur.event_id)) throw new HttpError(403, 'Нет доступа');
  const f = crewFields({ status: body.status, work: body.work, role: body.role, note: body.note,position:body.position }, cur);
  const r = await db.query('update crew set role=$1, status=$2, work=$3, note=$4, updated_by=$5,info=$7 where id=$6 returning *', [f.role, f.status, f.work, f.note, u.email, cur.id, f.info]);
  return { crew: crewOutNoMoney(r.rows[0]) };
});

route('PUT', '/api/admin/crew-rates/:event', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  const ev = decodeURIComponent(p.event);
  const rates = {}; for (const k of CREW_ROLES) { const v = money(body.rates && body.rates[k], 'Ставка'); if (v != null) rates[k] = v; }
  const shift = Number(body.shift); if (!(shift >= 1 && shift <= 24)) throw bad('Длина смены: от 1 до 24 часов');
  const crew = await db.tx(async q => {
    await q('insert into crew_rates(event_id, rates, shift_hours, updated_by) values ($1,$2,$3,$4) on conflict (event_id) do update set rates=excluded.rates, shift_hours=excluded.shift_hours, updated_by=excluded.updated_by', [ev, rates, shift, u.email]);
    // Saving this start's rates replaces previous personal overrides for its team.
    await q('update crew set rate=null,updated_by=$2 where event_id=$1 and rate is not null', [ev,u.email]);
    return (await q('select * from crew where event_id=$1 order by created_at',[ev])).rows.map(crewOut);
  });
  return { cfg: { rates, shift }, crew };
});

/* captain left the main roster (refund, cancel, block, delete) -> the earliest main member becomes captain */
async function fixCaptain(eventId, divId, team) {
  if (!team) return;
  const t = (await db.query('select * from teams where event_id=$1 and div_id=$2 and name=$3', [eventId, divId, team])).rows[0]; if (!t) return;
  const roster = await teamRoster(db.query.bind(db), eventId, divId, team);
  const main = roster.filter(r => ['new', 'paid'].includes(r.status));
  if (main.some(r => r.id === t.captain_reg)) return;
  const next = main[0]; if (!next) return;
  await db.query('update teams set captain_reg=$1 where id=$2', [next.id, t.id]);
  mailMember(next.id, `вы капитан команды «${team}»`, [`Прежний капитан вышел из основного состава, и капитаном команды «${team}» теперь стали вы.`, 'Принимать заявки, менять состав и отправлять ссылку-приглашение можно в «Моих стартах», в карточке старта.', '', `${SITE_URL()}/#orders`]);
}
route('POST', '/api/admin/team/captain', async (req, res, u, body) => {
  need(u, 'owner', 'admin');
  const r = (await db.query('select * from registrations where id=$1', [str(body.reg, 40)])).rows[0];
  if (!r || !r.team) throw bad('Это не командная заявка');
  if (!['new', 'paid'].includes(r.status)) throw bad('Капитаном может стать только участник основного состава');
  await db.query('update teams set captain_reg=$1 where event_id=$2 and div_id=$3 and name=$4', [r.id, r.event_id, r.div_id, r.team]);
  mailMember(r.id, `вы капитан команды «${r.team}»`, [`Организатор назначил вас капитаном команды «${r.team}».`, 'Принимать заявки, менять состав и отправлять ссылку-приглашение можно в «Моих стартах», в карточке старта.', '', `${SITE_URL()}/#orders`]);
  return { ok: true };
});
route('DELETE', '/api/admin/regs/:id', async (req, res, u, body, p) => {
  need(u, 'owner', 'admin');
  const id=decodeURIComponent(p.id),reg=await finance.lockRegistration(db.query.bind(db),id);
  if(!reg)throw bad('Регистрация не найдена');
  if((await db.query('select 1 from financial_operations where reg_id=$1 limit 1',[id])).rows.length)throw new HttpError(409,'Финансовая история сохраняется. Откройте карточку заявки во вкладке «Финансы»');
  if(!['cancelled','blocked','refunded'].includes(reg.status))throw bad('Сначала отмените заявку');
  await db.query('update registrations set archived_at=coalesce(archived_at,now()) where id=$1',[id]);
  dirty();
  return { ok: true };
});

route('PATCH', '/api/admin/scores/:id', async (req, res, u, body, p) => {
  need(u);
  const st = body.state === 'accepted' ? 'accepted' : 'rejected';
  if (['owner','admin','judge'].includes(u.role)) {
    await db.query('update scores set state=$1, reviewed_by=$2 where id=$3', [st, u.email, +p.id || 0]);
  } else {
    const { rows } = await db.query(`update scores s set state=$1, reviewed_by=$2
      from registrations r where s.id=$3 and s.reg_id=r.id and s.state='pending'
      and exists (select 1 from crew c where c.user_id=$4 and c.event_id=r.event_id
        and c.role='head_judge' and c.status='confirmed') returning s.id`, [st, u.email, +p.id || 0, u.id]);
    if (!rows.length) throw new HttpError(403, 'Нет доступа к проверке результата');
  }
  dirty();
  return { ok: true };
});

async function canManageJudging(u,event){return !!u&&(u.role==='owner'||(await headJudgeEvents(u)).includes(event));}
route('GET','/api/admin/judging',async(req,res,u)=>{
  need(u);const event=new URL(req.url,'http://local').searchParams.get('event');
  if(!await canManageJudging(u,event))throw new HttpError(403,'Учёт судейства доступен владельцу и главному судье этого старта');
  const ev=((await rawContent()).EVENTS||[]).find(e=>e.id===event);if(!ev)throw bad('Старт не найден');
  const ready=(await db.query("select to_regclass('public.score_judges') ready")).rows[0].ready;if(!ready)return {ready:false};
  const judges=(await db.query("select id,name from crew where event_id=$1 and role in ('judge','head_judge') and status='confirmed' order by name",[event])).rows.map(j=>({id:'crew:'+j.id,name:j.name}));
  const assignments=(await db.query('select j.* from score_judges j join registrations r on r.id=j.reg_id where r.event_id=$1',[event])).rows;
  const scores=(await db.query("select s.reg_id,s.workout_id,s.value,r.div_id,r.person,r.team,j.judge_id,j.judge_name from scores s join registrations r on r.id=s.reg_id join score_judges j on j.reg_id=s.reg_id and j.workout_id=s.workout_id where r.event_id=$1 and s.state='accepted'",[event])).rows;
  const rows=scores.map(s=>{const w=(ev.workouts||[]).find(w=>w.id===s.workout_id);if(!w)return null;return {...s,athlete:s.team||[s.person.last,s.person.first].filter(Boolean).join(' '),workout:w.name,category:(ev.divisions||[]).find(d=>d.id===s.div_id)?.name||s.div_id,...require('./lib/judging').duration(w,s.value)};}).filter(Boolean).map(({person,...r})=>r);
  return {ready:true,judges,assignments,rows,summary:require('./lib/judging').summarize(rows)};
});
route('POST','/api/admin/judging',async(req,res,u,body)=>{
  need(u);const reg=(await db.query('select id,event_id,div_id from registrations where id=$1',[str(body.reg,40)])).rows[0];
  if(!reg||!await canManageJudging(u,reg.event_id))throw new HttpError(403,'Нет доступа к учёту судейства этого старта');
  const ev=((await rawContent()).EVENTS||[]).find(e=>e.id===reg.event_id),w=ev?.workouts?.find(w=>w.id===body.workout);
  if(!w||(w.divs?.length&&!w.divs.includes(reg.div_id)))throw bad('Комплекс не найден в категории');
  let name=str(body.name,160).replace(/\s+/g,' '),id='';
  if(name){const judges=(await db.query("select id,name from crew where event_id=$1 and role in ('judge','head_judge') and status='confirmed'",[reg.event_id])).rows;const j=judges.find(j=>j.name.trim().replace(/\s+/g,' ').toLocaleLowerCase('ru')===name.toLocaleLowerCase('ru'));if(j){id='crew:'+j.id;name=j.name;}await db.query('insert into score_judges(reg_id,workout_id,judge_id,judge_name) values ($1,$2,$3,$4) on conflict(reg_id,workout_id) do update set judge_id=excluded.judge_id,judge_name=excluded.judge_name,updated_at=now()',[reg.id,w.id,id,name]);}
  else await db.query('delete from score_judges where reg_id=$1 and workout_id=$2',[reg.id,w.id]);
  return {ok:true};
});
route('GET','/api/admin/crew-statistics',async(req,res,u)=>{
  need(u,'owner');
  const crew=(await db.query('select * from crew')).rows;
  const events=((await rawContent()).EVENTS||[]);
  const rates=Object.fromEntries((await db.query('select * from crew_rates')).rows.map(r=>[r.event_id,r]));
  const ready=(await db.query("select to_regclass('public.score_judges') ready")).rows[0].ready;
  const scores=ready?(await db.query("select s.workout_id,s.value,r.event_id,j.judge_id,j.judge_name from scores s join registrations r on r.id=s.reg_id join score_judges j on j.reg_id=s.reg_id and j.workout_id=s.workout_id where s.state='accepted'")).rows:[];
  return {rows:require('./lib/crew-statistics').crewStatistics(crew,scores,events,rates)};
});
route('GET','/api/admin/audit',async(req,res,u)=>{
  need(u,'owner');const params=new URL(req.url,'http://local').searchParams, before=Math.max(0,Number(params.get('before'))||0),limit=Math.min(500,Math.max(1,Number(params.get('limit'))||100));
  const rows=(await db.query('select * from audit_log where ($1::bigint=0 or id<$1) order by id desc limit $2',[before,limit])).rows;
  return {rows,next:rows.length===limit?rows[rows.length-1].id:null};
});
route('POST','/api/admin/athlete/update',async(req,res,u,body)=>{
  need(u,'owner');await loadGyms();if(body.confirm!==true)throw bad('Подтвердите изменение данных');
  const type=body.type,id=str(body.id,300),p=cleanPerson(body.profile,type==='kid');
  if(!p.first||!p.last)throw bad('Укажите имя и фамилию');
  if(type==='user'){
    const row=(await db.query('update users set profile=profile||$2::jsonb where id=$1 returning id',[Number(id)||0,JSON.stringify(p)])).rows[0];if(!row)throw bad('Пользователь не найден');
  }else if(type==='kid'){
    const key=kidKey(p);await db.query('select pg_advisory_xact_lock(hashtext($1))',['kids']);
    const clash=(await db.query('select id from kids where match_key=$1 and id<>$2 and owner_user is null',[key,id])).rows[0];if(clash)throw bad('Ребёнок с такими данными уже существует');
    const row=(await db.query('update kids set first=$2,last=$3,gender=$4,dob=$5,affiliate=$6,print=$7,size=$8,match_key=$9 where id=$1 returning id',[id,p.first,p.last,p.gender,p.dob,p.affiliate,p.print,p.size,key])).rows[0];if(!row)throw bad('Ребёнок не найден');
  }else if(type==='guest'){
    let key;try{key=JSON.parse(id)}catch{throw bad('Неверный участник')}
    if(!Array.isArray(key)||key.length!==3)throw bad('Неверный участник');
    const r=await db.query("update registrations set person=person||$4::jsonb,updated_by=$5 where user_id is null and athlete_user is null and who in ('me','offline') and coalesce(person->>'last','')=$1 and coalesce(person->>'first','')=$2 and coalesce(person->>'dob','')=$3 returning id",[...key,JSON.stringify(p),u.email]);if(!r.rows.length)throw bad('Участник не найден');dirty();
    return {type,id:JSON.stringify([p.last,p.first,p.dob])};
  }else throw bad('Неверный тип анкеты');
  dirty();return {type,id};
});

/* ---------- backups: daily (30 days), weekly (12 weeks), monthly (12 months) ---------- */
const { snapshot: snapshotBackup, validate: validateBackup, restore: restoreBackup } = require('./lib/backup');
async function pruneBackups() {
  // Keep manual snapshots for 30 days; never prune the weekly/monthly copies early.
  await db.query(`delete from backups where
    (kind='daily' and created_at < now() - interval '30 days') or
    (kind='weekly' and created_at < now() - interval '12 weeks') or
    (kind='monthly' and created_at < now() - interval '12 months') or
    (kind not in ('daily','weekly','monthly') and created_at < now() - interval '30 days')`);
}
async function makeBackup(kind) {
  const dump = await snapshotBackup(db);
  const rows = Object.values(dump.tables).reduce((n, table) => n + table.length, 0);
  const data = zlib.gzipSync(JSON.stringify(dump));
  const r = await db.query('insert into backups(kind, size, rows, data) values ($1,$2,$3,$4) returning id, created_at', [kind, data.length, rows, data]);
  await pruneBackups();
  return r.rows[0];
}
async function promoteDailyBackup(id) {
  // Store an independent weekly and monthly version of today's daily snapshot.
  // Calendar boundaries use Irkutsk local time, matching competition schedules.
  const source = (await db.query('select data,size,rows,created_at from backups where id=$1',[id])).rows[0];
  if (!source) throw new Error('Отсутствует исходная дневная копия');
  for (const [kind,unit] of [['weekly','week'],['monthly','month']]) {
    const existing = await db.query(
      `select 1 from backups where kind=$1 and date_trunc('${unit}', created_at at time zone 'Asia/Irkutsk')=date_trunc('${unit}', $2::timestamptz at time zone 'Asia/Irkutsk') limit 1`,
      [kind,source.created_at]);
    if (!existing.rows.length) await db.query(
      'insert into backups(kind,size,rows,data) values($1,$2,$3,$4)',
      [kind,source.size,source.rows,source.data]);
  }
  await pruneBackups();
}
/* off-site copy: the daily backup also goes to Yandex Disk over WebDAV, encrypted with the owner's passphrase.
   BACKUP_WEBDAV_USER / BACKUP_WEBDAV_PASS — Yandex login and an app password for «Файлы (WebDAV)»; BACKUP_KEY — passphrase.
   Files rotate by weekday (7) plus one per month, so the folder never grows without bound. */
const offsite = { last: null, error: '' };
const ofs = () => ({ url: String(process.env.BACKUP_WEBDAV_URL || 'https://webdav.yandex.ru').replace(/\/$/, ''), user: String(process.env.BACKUP_WEBDAV_USER || '').trim(), pass: String(process.env.BACKUP_WEBDAV_PASS || '').trim(), key: String(process.env.BACKUP_KEY || ''), dir: '/' + String(process.env.BACKUP_DIR || 'record-backups').replace(/^\/+|\/+$/g, '') });
const offsiteReady = () => { const c = ofs(); return !!(c.user && c.pass && c.key.length >= 12); };
function encryptBackup(buf, pass) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), key = crypto.scryptSync(pass, salt, 32);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv), enc = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([Buffer.from('RECBK1'), salt, iv, c.getAuthTag(), enc]);
}
function davRequest(method, path, body) {
  const c = ofs(), u = new URL(c.url + path);
  return new Promise((resolve, reject) => {
    const r = (u.protocol === 'http:' ? require('http') : https).request(u, { method, headers: { Authorization: 'Basic ' + Buffer.from(c.user + ':' + c.pass).toString('base64'), ...(body ? { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length } : {}) } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    r.on('error', reject); r.setTimeout(120000, () => r.destroy(new Error('timeout'))); r.end(body || undefined);
  });
}
async function uploadOffsite(id) {
  if (!offsiteReady()) return;
  try {
    const b = (await db.query('select created_at, data from backups where id=$1', [id])).rows[0]; if (!b) return;
    const raw = typeof b.data === 'string' ? Buffer.from(b.data.replace(/^\\x/, ''), 'hex') : b.data;
    const enc = encryptBackup(raw, ofs().key), d = new Date(b.created_at.getTime() + 8 * 3600e3), dir = ofs().dir;
    const st = await davRequest('MKCOL', dir + '/'); if (![201, 405, 301].includes(st) && st >= 300) throw new Error('папка: ответ ' + st);
    const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][d.getUTCDay()], month = d.toISOString().slice(0, 7);
    for (const name of [`record-backup-${day}.bin`, `record-backup-${month}.bin`]) {
      const code = await davRequest('PUT', `${dir}/${name}`, enc);
      if (code >= 300) throw new Error(code === 401 || code === 403 ? 'Яндекс Диск не принял логин или пароль приложения' : `Яндекс Диск ответил ${code}`);
    }
    offsite.last = new Date().toISOString(); offsite.error = ''; console.log('offsite backup uploaded', id, enc.length);
  } catch (e) { offsite.error = e.message; console.error('offsite backup failed:', e.message); }
}
async function dailyBackup() {
  try {
    const { rows } = await db.query(`select id from backups where kind='daily' and created_at > now() - interval '23 hours' order by created_at desc limit 1`);
    let id=rows[0]?.id;
    if (!id) {
      const b=await makeBackup('daily');id=b.id;
      console.log('backup created',id);
    }
    await promoteDailyBackup(id); // also repairs missing weekly/monthly slots after restart
    if (offsiteReady() && (!offsite.last || Date.now()-Date.parse(offsite.last)>25*3600e3))
      await uploadOffsite(id);
  } catch(e) { console.error('backup failed:',e.message); }
}
const backupOut = b => ({ id: b.id, created: b.created_at, kind: b.kind, size: b.size, rows: b.rows });

/* Owner's Windows backup agent: disabled until BACKUP_PULL_TOKEN is configured.
   A random 256-bit token is sent only via HTTPS Authorization header, never in the URL. */
const backupPullAuth = req => {
  const expected = String(process.env.BACKUP_PULL_TOKEN || '');
  const sent = /^Bearer (\S+)$/.exec(String(req.headers.authorization||''))?.[1]||'';
  if(expected.length<40 || sent.length!==expected.length)return false;
  return crypto.timingSafeEqual(Buffer.from(sent),Buffer.from(expected));
};
route('GET', '/api/private/backup', async (req,res) => {
  if(!backupPullAuth(req))throw new HttpError(404,'Не найдено');
  limit('backup-pull',12,3600e3);
  const fresh=await makeBackup('manual');
  const b=(await db.query('select id, created_at, data from backups where id=$1',[fresh.id])).rows[0];
  if(!b)throw new HttpError(503,'Резервная копия ещё не создана');
  const raw=typeof b.data==='string'?Buffer.from(b.data.replace(/^\\x/,''),'hex'):b.data;
  if(!raw || raw.length<50)throw new HttpError(503,'Резервная копия пуста');
  const stamp=new Date(b.created_at).toISOString().slice(0,10);
  res.writeHead(200,{'Content-Type':'application/gzip','Content-Disposition':'attachment; filename="record-db-'+stamp+'.json.gz"','Content-Length':raw.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(raw);
  return undefined;
});

route('GET', '/api/admin/backups', async (req, res, u) => {
  need(u, 'owner');
  return { backups: (await db.query('select id, created_at, kind, size, rows from backups order by created_at desc, id desc limit 3')).rows.map(backupOut),
    offsite: { ready: offsiteReady(), user: ofs().user ? ofs().user.replace(/^(.).*?(.)(@.*)?$/, '$1***$2$3') : '', dir: ofs().dir, last: offsite.last, error: offsite.error, keyShort: !!ofs().key && ofs().key.length < 12 } };
});
route('POST', '/api/admin/backups/offsite', async (req, res, u) => {
  need(u, 'owner');
  limit('offsite:' + u.id, 6, 3600e3);
  if (!offsiteReady()) throw bad('Яндекс Диск ещё не подключён');
  const b = await makeBackup('manual'); await uploadOffsite(b.id);
  if (offsite.error) throw bad(offsite.error);
  return { last: offsite.last };
});
route('POST', '/api/admin/backups', async (req, res, u) => {
  need(u, 'owner');
  limit('backup:' + u.id, 10, 3600e3);
  const b = await makeBackup('manual');
  return { backup: backupOut((await db.query('select id, created_at, kind, size, rows from backups where id=$1', [b.id])).rows[0]) };
});
/* Manual full archive: database snapshot plus the deployed source, owner only.
   Daily backups and optional offsite uploads retain their existing schedules. */
route('POST', '/api/admin/backups/full', async (req, res, u) => {
  need(u, 'owner');
  limit('backup-full:' + u.id, 4, 3600e3);
  const b = await makeBackup('manual');
  const saved = (await db.query('select created_at, data from backups where id=$1', [b.id])).rows[0];
  if (!saved) throw new HttpError(503, 'Не удалось получить резервную копию');
  const raw = typeof saved.data === 'string' ? Buffer.from(saved.data.replace(/^\\x/, ''), 'hex') : saved.data;
  if (!raw || raw.length < 50) throw new HttpError(503, 'Резервная копия пуста');
  const { fullArchive } = require('./lib/full-archive');
  const stamp = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const archive = fullArchive(raw, {createdAt:saved.created_at, sourceVersion:process.env.SOURCE_COMMIT || process.env.COMMIT_SHA || 'deployed-version'});
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="record-full-' + stamp + '.zip"',
    'Content-Length': archive.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(archive);
  return undefined;
});

route('GET', '/api/admin/backups/:id', async (req, res, u, body, p) => {
  need(u, 'owner');
  const b = (await db.query('select id, created_at, data from backups where id=$1', [+p.id || 0])).rows[0];
  if (!b) throw new HttpError(404, 'Копия не найдена');
  const raw = typeof b.data === 'string' ? Buffer.from(b.data.replace(/^\\x/, ''), 'hex') : b.data;
  const stamp = new Date(b.created_at.getTime() + 8 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="record-backup-${stamp}.json.gz"`, 'Cache-Control': 'no-store' });
  res.end(raw);
  return undefined;
});

/* ---------- static files ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.json': 'application/json', '.xml': 'application/xml' };
const fileCache = new Map();
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  if (rel === '/docs' || rel === '/docs/') rel = '/docs/index.html';
  if (/^\/docs\/[a-z-]+$/.test(rel)) rel += '.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return false;
  let entry = fileCache.get(file);
  if (!entry) {
    try { const st = fs.statSync(file); if (!st.isFile()) return false; const data = fs.readFileSync(file); entry = { data, gz: /\.(html|css|m?js|json|svg|txt|xml)$/.test(file) ? zlib.gzipSync(data, { level: 9 }) : null, etag: '"' + st.size.toString(36) + '-' + st.mtimeMs.toString(36) + '"' }; fileCache.set(file, entry); }
    catch (_) { return false; }
  }
  const ext = path.extname(file);
  const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream', ETag: entry.etag,
    'Cache-Control': rel.startsWith('/fonts/') ? 'public, max-age=31536000, immutable' : rel.startsWith('/img/') ? 'public, max-age=86400' : 'no-cache' };
  if (entry.gz) headers.Vary = 'Accept-Encoding';
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); res.end(); return true; }
  const gz = entry.gz && wantsGzip(req);
  if (gz) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : gz ? entry.gz : entry.data);
  return true;
}

async function serveEventCover(req, res, pathname) {
  const { covers } = await publicContent();
  const cover = covers.get(pathname);
  if (!cover) throw new HttpError(404, 'Обложка не найдена');
  const headers = { 'Content-Type': cover.type, 'Cache-Control': 'public, max-age=3600', ETag: cover.etag };
  if (req.headers['if-none-match'] === cover.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const bytes = Buffer.from(cover.encoded, 'base64');
  res.writeHead(200, { ...headers, 'Content-Length': bytes.length });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

/* Event documents: real HTTP URLs for Safari/iOS and other browsers. */
async function serveEventFile(req,res,url,match){
  const eventId=decodeURIComponent(match[1]),docId=decodeURIComponent(match[2]);
  const row=(await db.query("select d as doc from content c cross join lateral jsonb_array_elements(c.data->'EVENTS') e cross join lateral jsonb_array_elements(coalesce(e->'docs','[]'::jsonb)) d where c.id=1 and e->>'id'=$1 and e->>'status'<>'draft' and d->>'id'=$2 limit 1",[eventId,docId])).rows[0];
  if(!row)throw new HttpError(404,'Файл не найден');
  const doc=row.doc, name=String(doc.name||'file').replace(/[\u0000-\u001f\u007f/\\]/g,'_').slice(0,240);
  const ext=path.extname(name).toLowerCase();
  const safeTypes={'.pdf':'application/pdf','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.mp4':'video/mp4','.mov':'video/quicktime','.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','.zip':'application/zip'};
  const type=safeTypes[ext]||'application/octet-stream';
  const data=String(doc.data||'');
  let bytes;
  const encoded=/^data:[^,]*;base64,([A-Za-z0-9+/=\s]+)$/i.exec(data);
  if(encoded)bytes=Buffer.from(encoded[1],'base64');
  else if(/^\/media\/[A-Za-z0-9._-]+$/.test(data)){
    try{bytes=fs.readFileSync(path.join(PUBLIC,data));}catch(_){throw new HttpError(404,'Файл не найден');}
  }else throw new HttpError(404,'Файл не найден');
  if(!bytes.length)throw new HttpError(404,'Файл пуст');
  const inline=url.searchParams.get('inline')==='1'&&['application/pdf','image/png','image/jpeg','image/webp','image/gif','video/mp4','video/quicktime'].includes(type);
  const ascii='record-document'+(safeTypes[ext]?ext:'.bin');
  const filename=encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
  const headers={'Content-Type':type,'Content-Disposition':(inline?'inline':'attachment')+'; filename="'+ascii+'"; filename*=UTF-8\'\''+filename,'Cache-Control':'no-store','Accept-Ranges':'bytes','X-Content-Type-Options':'nosniff'};
  let start=0,end=bytes.length-1,status=200;
  const range=req.headers.range;
  if(range){
    const m=/^bytes=(\d*)-(\d*)$/.exec(range);
    if(m&&(m[1]||m[2])){
      if(!m[1]){const suffix=Number(m[2]);start=Math.max(0,bytes.length-suffix);}
      else{start=Number(m[1]);if(m[2])end=Math.min(end,Number(m[2]));}
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>=bytes.length||start>end){res.writeHead(416,{...headers,'Content-Range':'bytes */'+bytes.length,'Content-Length':0});res.end();return;}
      status=206;headers['Content-Range']='bytes '+start+'-'+end+'/'+bytes.length;
    }else{res.writeHead(416,{...headers,'Content-Range':'bytes */'+bytes.length,'Content-Length':0});res.end();return;}
  }
  headers['Content-Length']=end-start+1;
  res.writeHead(status,headers);res.end(req.method==='HEAD'?undefined:bytes.subarray(start,end+1));
}

const PRIMARY = 'https://recordirk.ru';
const MIRRORS = new Set(['www.recordirk.ru', 'record-site-5b6fbf.pipecore.io', 'xn--d1abpqbfcddho.xn--p1ai', 'www.xn--d1abpqbfcddho.xn--p1ai', 'рекордспорт.рф', 'www.рекордспорт.рф']);
/* the main page with search-engine verification tags that the organizer pastes in the panel */
let indexCache = { key: null };
const siteVersion = (() => {
  const hash = crypto.createHash('sha256');
  const js = fs.readdirSync(path.join(PUBLIC, 'js')).filter(file => file.endsWith('.js')).sort();
  for (const file of ['index.html', ...js.map(file => 'js/' + file)]) {
    hash.update(file).update(fs.readFileSync(path.join(PUBLIC, file)));
  }
  return hash.digest('hex').slice(0, 20);
})();
async function serveIndex(req, res, status = 200) {
  const site = (await db.query(`select data->'SITE'->'verify' v, nullif(data->'SITE'->>'hero','') is not null as custom_hero from content where id=1`)).rows[0] || {};
  const v = site.v || {};
  const preload = status === 200 && !site.custom_hero ? '<link rel="preload" as="image" href="/img/hero.jpg" fetchpriority="high">\n' : '';
  const ok = x => typeof x === 'string' && /^[A-Za-z0-9_-]{6,120}$/.test(x) ? x : '';
  const tags = `<meta name="record-site-version" content="${siteVersion}">\n` + (ok(v.yandex) ? `<meta name="yandex-verification" content="${ok(v.yandex)}">\n` : '') + (ok(v.google) ? `<meta name="google-site-verification" content="${ok(v.google)}">\n` : '');
  const file = path.join(PUBLIC, 'index.html'), st = fs.statSync(file), key = preload + tags + st.mtimeMs;
  if (indexCache.key !== key) {
    const data = Buffer.from(fs.readFileSync(file, 'utf8').replace('</head>', preload + tags + '</head>'));
    indexCache = { key, data, gz: zlib.gzipSync(data, { level: 9 }), etag: '"i' + crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) + '"' };
  }
  const headers = { 'Content-Type': 'text/html; charset=utf-8', ETag: indexCache.etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
  if (status === 200 && req.headers['if-none-match'] === indexCache.etag) { res.writeHead(304, headers); res.end(); return; }
  const gz = wantsGzip(req); if (gz) headers['Content-Encoding'] = 'gzip';
  res.writeHead(status, headers); res.end(req.method === 'HEAD' ? undefined : gz ? indexCache.gz : indexCache.data);
}
let scriptHash = '';
try { const m = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/); if (m) scriptHash = "'sha256-" + crypto.createHash('sha256').update(m[1], 'utf8').digest('base64') + "'"; } catch (_) {}
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' " + (scriptHash || "'unsafe-inline'") + " https://mc.yandex.ru https://yastatic.net; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://mc.yandex.ru https://mc.yandex.com; font-src 'self'; connect-src 'self' https://mc.yandex.ru https://mc.yandex.com; frame-src https://mc.yandex.ru https://mc.yandex.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Strict-Transport-Security': 'max-age=31536000',
};

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
  let url;
  try { url = new URL(req.url, 'http://x'); }
  catch { return send(res, 400, { error: 'Неверный адрес запроса' }); }
  const pathname = url.pathname;
  try {
    if (req.method === 'GET' && pathname === '/api/site-version') return send(res, 200, { version: siteVersion });
    if (pathname === '/api/private/restore/test' || pathname === '/api/private/restore/apply') {
      if (req.method !== 'POST') throw new HttpError(405, 'Метод не поддерживается');
      const applying = pathname.endsWith('/apply');
      // Production restore is disabled by default. It needs a separate restore-only token.
      if (applying) {
        if (process.env.BACKUP_RESTORE_ENABLED !== '1') throw new HttpError(404, 'Не найдено');
        const expected = String(process.env.BACKUP_RESTORE_TOKEN || '');
        const received = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''))?.[1] || '';
        if (expected.length < 48 || received.length !== expected.length ||
            !crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
          throw new HttpError(404, 'Не найдено');
        }
        if (req.headers['x-backup-restore-confirm'] !== 'RESTORE RECORD DATABASE' ||
            req.headers['x-backup-pre-restore-saved'] !== 'yes') throw bad('Требуется подтверждение и сохранённая копия');
      } else if (!backupPullAuth(req)) throw new HttpError(404, 'Не найдено');
      if (!/^application\/gzip(?:;|$)/i.test(req.headers['content-type'] || '')) {
        throw new HttpError(415, 'Ожидается gzip-архив JSON');
      }
      limit(applying ? 'private-db-restore-apply' : 'private-db-restore-test', applying ? 2 : 6, 3600e3);
      const raw = await readRawBody(req);
      if (raw.length < 50 || raw[0] !== 31 || raw[1] !== 139) throw bad('Файл не является gzip-копией');
      let dump;
      try { dump = JSON.parse(zlib.gunzipSync(raw, { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8')); }
      catch (_) { throw bad('Не удалось прочитать JSON внутри архива'); }
      try { validateBackup(dump); } catch (err) { throw bad(err.message || 'Архив не прошёл проверку'); }
      const rowCounts = Object.fromEntries(Object.entries(dump.tables).map(([name, rows]) => [name, rows.length]));

      if (!applying) {
        // A rollback after TRUNCATE is not a safe preview: PostgreSQL setval() is not
        // transactional, and table locks can block users. Use strictly READ ONLY queries.
        const schema = (await db.query(
          "select table_name, column_name from information_schema.columns where table_schema='public'"
        )).rows;
        const byTable = new Map();
        for (const c of schema) {
          if (!byTable.has(c.table_name)) byTable.set(c.table_name, new Set());
          byTable.get(c.table_name).add(c.column_name);
        }
        for (const [name, rows] of Object.entries(dump.tables)) {
          const columns = byTable.get(name);
          if (!columns) throw bad('Отсутствует таблица на сервере: ' + name);
          for (const row of rows) for (const col of Object.keys(row)) {
            if (!columns.has(col)) throw bad('Нет столбца ' + name + '.' + col);
          }
        }
        send(res, 200, { ok: true, app: 'record-site', mode: 'test', verification: 'read-only-schema',
          created: dump.created || null, rowCounts });
        return;
      }
      await makeBackup('pre-restore');
      await restoreBackup(db, dump);
      send(res, 200, { ok: true, app: 'record-site', mode: 'restore', created: dump.created || null, rowCounts });
      return;
    }
    if (pathname.startsWith('/api/')) {
      const r = routes.find(r => r.method === req.method && r.re.test(pathname));
      if (!r) throw new HttpError(404, 'Не найдено');
      if (req.method !== 'GET') {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Запрос с чужого сайта');
        if (!/^application\/json/.test(req.headers['content-type'] || '') && req.method !== 'DELETE') throw bad('Нужен JSON');
      }
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req, pathname === '/api/admin/content' ? 40 * 1048576 : pathname === '/api/admin/club-section' ? 4 * 1048576 : pathname === '/api/profile/avatar' ? 300 * 1024 : pathname.startsWith('/api/admin/race-protocols/') ? 768 * 1024 : 64 * 1024) : {};
      const u = await sessionOf(req);
      const invoke=()=>r.fn(req,res,u,body,pathname.match(r.re).groups||{});
      const audited=req.method!=='GET'&&!pathname.startsWith('/api/auth/')&&!pathname.startsWith('/api/admin/backups')&&!['/api/admin/athletes','/api/admin/athlete','/api/kids/invite/info','/api/account/delete'].includes(pathname);
      const out=audited?await db.tx(async q=>{await q("select set_config('app.actor_id',$1,true),set_config('app.actor_email',$2,true),set_config('app.actor_name',$3,true),set_config('app.action',$4,true)",[u?String(u.id):'',u?.email||'Гость',u?[u.profile?.last,u.profile?.first].filter(Boolean).join(' '):'',req.method+' '+pathname]);return invoke();}):await invoke();
      if (out !== undefined) send(res, 200, out);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Метод не поддерживается');
    // one address for search engines: other domains of the site send visitors to the main one
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (MIRRORS.has(host) && !pathname.startsWith('/.well-known/')) { res.writeHead(301, { Location: PRIMARY + req.url }); res.end(); return; }
    if (pathname === '/' || pathname === '/index.html') { await serveIndex(req, res); return; }
    if (/^\/event-covers\/[^/]+\/[a-f0-9]{64}$/.test(pathname)) {
      await serveEventCover(req, res, pathname);
      return;
    }
    const eventFile=/^\/event-files\/([^/]+)\/([^/]+)$/.exec(pathname);
    if(eventFile){await serveEventFile(req,res,url,eventFile);return;}
    if (serveStatic(req, res, pathname)) return;
    if (!path.extname(pathname)) { await serveIndex(req, res, 404); return; }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Не найдено');
  } catch (e) {
    if (!(e instanceof HttpError) && !(e instanceof finance.FinanceError)) console.error(req.method, pathname, e.stack || e.message);
    if (res.headersSent) { try { res.end(); } catch (_) {} return; }
    send(res, e.status || 500, { error: e instanceof HttpError || e instanceof finance.FinanceError ? e.message : 'Ошибка сервера. Попробуйте ещё раз' });
  }
});

init().then(() => {
  server.listen(PORT, () => console.log(`listening on ${PORT}`, '|', mail.describe()));
  setTimeout(dailyBackup, 60e3).unref();
  tgStart();
  setInterval(dailyBackup, 3600e3).unref();
}).catch(e => { console.error('startup failed:', e); process.exit(1); });
