(function(root) {
 'use strict';
 const raceId='evmvwkp907';
 const enabled=event=>!!event&&!event.permanent&&event.format==='onsite'&&
  (event.manualFinish===true||(event.manualFinish===undefined&&event.id===raceId));
 const allows=(event,division,workout)=>enabled(event)&&workout?.type==='time'&&
  (event.id!==raceId||/^race26-(?:k(?:8|10|12|14)|first)-[fm]$/.test(division));

 function centiseconds(mark) {
  if(typeof mark!=='string')return null;
  const value=mark.trim();
  const time=/^(?:(\d{1,2}):([0-5]\d)|(\d{1,3})):([0-5]\d)(?:[.,](\d{1,2}))?$/.exec(value);
  if(!time)return null;
  const [,hours,minutes,totalMinutes,seconds,fraction='']=time;
  return ((Number(hours||0)*60+Number(minutes||totalMinutes))*60+Number(seconds))*100+
   Number(fraction.padEnd(2,'0'));
 }

 function difference(from,to) {
  if(from===null||to===null)throw Error('Введите обе отметки секундомера, например 00:10:00 и 00:36:42');
  if(to<=from)throw Error('Отметка финиша должна быть позже старта');
  return (to-from)/100;
 }
 const result=(start,finish)=>difference(centiseconds(start),centiseconds(finish));
 function heatResult(start,firstStart,finish) {
  const clock=/^([01]\d|2[0-3]):[0-5]\d$/;
  if(!clock.test(start)||!clock.test(firstStart))throw Error('Проверьте время опубликованного захода');
  const offset=centiseconds(start+':00')-centiseconds(firstStart+':00');
  if(offset<0)throw Error('Заход начинается раньше запуска секундомера');
  const to=centiseconds(finish);
  if(to===null)throw Error('Введите показание секундомера на финише, например 00:36:42');
  return difference(offset,to);
 }
 const api={enabled,allows,result,heatResult};
 if(typeof module==='object'&&module.exports)module.exports=api;
 else root.RecordManualFinish=api;
})(typeof globalThis==='object'?globalThis:this);
