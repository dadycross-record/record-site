'use strict';

function refreshSafe({ route, visible, writing, editing }) {
  return visible && !writing && !editing && ['club', 'home', 'events', 'event', 'leaderboard', 'orders', 'done', 'me'].includes(route);
}

if (typeof module !== 'undefined') module.exports = { refreshSafe };

if (typeof window !== 'undefined') {
  const pageVersion = document.querySelector('meta[name="record-site-version"]')?.content;
  let busy = false;
  let lastCheck = 0;
  let seenVersion = '';
  let versionChecks = 0;
  const trialEdited = () => {
    const form = document.getElementById('fTrial');
    return S.trial?.busy || !!form && [...form.elements].some(field => {
      if (field.type === 'checkbox') return field.checked !== field.defaultChecked;
      if (field.tagName === 'SELECT') {
        const original = [...field.options].findIndex(option => option.defaultSelected);
        return field.selectedIndex !== Math.max(0, original);
      }
      return field.tagName === 'INPUT' && field.value !== field.defaultValue;
    });
  };
  const safe = () => LOADED && refreshSafe({
    route: S.route,
    visible: document.visibilityState === 'visible',
    writing: apiWrites > 0 || persist.busy,
    editing: (S.route === 'club' && trialEdited()) || (fullContentReady && canEdit() && contentJson() !== persist.last) || !!S.p.refund || !!S.p.capAsk || !!document.querySelector('[role="dialog"], .cropbg, details[open]:not(.archive-year), :focus:is(input,select,textarea,[contenteditable="true"])')
  });

  async function refreshVisiblePage() {
    if (busy || !safe() || Date.now() - lastCheck < 3000) return;
    busy = true;
    lastCheck = Date.now();
    const [route, params, epoch, event] = [S.route, S.p, apiWriteEpoch, S.lb.ev];
    const valid = () => safe() && S.route === route && S.p === params && S.lb.ev === event && apiWriteEpoch === epoch;
    const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(12000) : undefined;
    try {
      if (pageVersion) {
        const version = (await api('GET', '/api/site-version', undefined, signal)).version;
        if (!valid()) return;
        // A deployment may briefly route successive requests to different replicas.
        versionChecks = version && version !== pageVersion && version === seenVersion ? versionChecks + 1 : 1;
        seenVersion = version;
        if (version && version !== pageVersion && versionChecks >= 2) {
          const key = 'record-reloaded-version';
          let reload = true;
          try {
            reload = sessionStorage.getItem(key) !== version;
            if (reload) sessionStorage.setItem(key, version);
          } catch (_) {}
          if (reload) {
            navSave();
            location.reload();
            return;
          }
        }
      }
      const account = USER && ['orders', 'me', 'done'].includes(route);
      const tasks = [loadContent(false, { valid, signal })];
      if (account) tasks.push(loadSession({ valid, signal }));
      const results = await Promise.allSettled(tasks);
      if (!valid()) return;
      if (results.some(result => result.status === 'fulfilled' && result.value)) render();
      if (route === 'leaderboard' && typeof hasRaceResults === 'function' && hasRaceResults(EVENTS.find(e => e.id === event))) {
        if (raceView().mode === 'results') raceLoad(event, true, { valid, signal });
      }
    } catch (_) {
      // The next check retries after transient network or deployment errors.
    } finally {
      busy = false;
    }
  }

  window.addEventListener('record:account-view', refreshVisiblePage);
  window.addEventListener('focus', refreshVisiblePage);
  window.addEventListener('online', refreshVisiblePage);
  window.addEventListener('pageshow', event => { if (event.persisted) refreshVisiblePage(); });
  document.addEventListener('visibilitychange', refreshVisiblePage);
  setInterval(refreshVisiblePage, 45000);
}
