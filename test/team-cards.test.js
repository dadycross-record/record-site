'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

for (const path of ['public/index.html','src/index.src.html']) {
  test(path + ' groups confirmed teammates and preserves individual payment controls', () => {
    const source = readFileSync(path, 'utf8');
    const renderer = source.match(/^function divAthletes[\s\S]+?(?=^function peopleStats)/m)[0];
    const division = { id: 'pairs', type: 'team', size: 2 };
    const reg = (id, team, role, status, div = 'pairs') => ({
      id, div, team, role, status, person: { first: id }
    });
    const regs = [
      reg('ann','Север','main','paid'),
      reg('alex','Темп','main','new'),
      reg('ivan','Север','main','new'),
      reg('wait','Север','pending','pending'),
      reg('archived','Север','main','cancelled'),
      reg('other','Север','main','paid','other')
    ];
    const html = vm.runInNewContext(renderer + 'divAthletes({}, division, regs)', {
      division, regs, ACTIVE_ST: ['new','paid','refund_requested'], esc: String,
      fmtRub: () => '5 000 ₽',
      regStSelect: o => '<select data-regquick="' + o.id + '"></select>'
    });
    const cards = [...html.matchAll(/<section class="team-roster-card"[\s\S]*?<\/section>/g)];
    assert.equal(cards.length, 1);
    assert.match(cards[0][0], /Север[\s\S]*Состав подтверждён/);
    assert.match(cards[0][0], /data-regquick="ann"/);
    assert.match(cards[0][0], /data-regquick="ivan"/);
    assert.doesNotMatch(cards[0][0], /data-regquick="(alex|wait|archived|other)"/);
    assert.match(html, /data-regquick="wait"/);
  });
}
