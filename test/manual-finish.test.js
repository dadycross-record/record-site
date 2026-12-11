'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const finish=require('../public/js/manual-finish');

test('manual finish subtracts two stopwatch marks at centisecond precision',()=>{
 assert.equal(finish.result('00:10:00','00:36:42'),1602);
 assert.equal(finish.result('01:59:59,99','02:00:00.01'),0.02);
 assert.equal(finish.result('0:00','1:05,2'),65.2);
 assert.throws(()=>finish.result('12:00','11:59'),/позже/);
 assert.throws(()=>finish.result('00:00','00:00'),/позже/);
 assert.throws(()=>finish.result('10','00:15:60'),/обе отметки/);
});

test('only time results can use manual finish and the current race limits it to selected categories',()=>{
 const race={id:'evmvwkp907',format:'onsite'}, time={type:'time'};
 assert.ok(finish.allows(race,'race26-k8-f',time));
 assert.ok(finish.allows(race,'race26-first-m',time));
 assert.equal(finish.allows(race,'race26-ind-m',time),false);
 assert.equal(finish.allows({...race,manualFinish:false},'race26-k8-f',time),false);
 assert.equal(finish.allows({...race,id:'new-event'},'children',time),false);
 assert.ok(finish.allows({...race,id:'new-event',manualFinish:true},'children',time));
 assert.equal(finish.allows({...race,format:'online'},'race26-k8-f',time),false);
 assert.equal(finish.allows(race,'race26-k8-f',{type:'reps'}),false);
});
