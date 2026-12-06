'use strict';

const MAX_PDF_BYTES = 512 * 1024;
function cleanProtocol(input) {
  function text(value, max, required=false) {
    if(typeof value!=='string'||value.length>max||(required&&!value.trim()))throw Error('Проверьте текстовые поля протокола');
    return value.trim();
  }
  function time(value) {
    if(value===null)return null;
    if(!Number.isInteger(value)||value<0||value>86400)throw Error('Неверное время в протоколе');
    return value;
  }
  if(!input||!Array.isArray(input.stages)||input.stages.length>8||!Array.isArray(input.penalties)||input.penalties.length>40)
    throw Error('Проверьте список этапов и штрафов');
  const start=text(input.start,8,true);
  if(!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(start))throw Error('Не удалось прочитать время старта');
  const number=text(input.number,32,true);
  if(!/^[\p{L}\d-]*\d[\p{L}\d-]*$/u.test(number))throw Error('Неверный стартовый номер');
  return {
    number,name:text(input.name,160,true),category:text(input.category,120),journal:text(input.journal,60),start,
    stages:input.stages.map(stage=>({run:time(stage?.run),station:text(stage?.station,120),stationTime:time(stage?.stationTime)})),
    penalties:input.penalties.map(penalty=>({label:text(penalty?.label,300,true),time:time(penalty?.time)})),
    total:time(input.total),penaltyTotal:time(input.penaltyTotal)
  };
}

function cleanPdf(base64) {
  if(typeof base64!=='string'||base64.length>Math.ceil(MAX_PDF_BYTES/3)*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64))
    throw Error('Нужен PDF размером до 512 КБ');
  const bytes=Buffer.from(base64,'base64');
  if(bytes.length>MAX_PDF_BYTES||bytes.subarray(0,5).toString()!=='%PDF-'||bytes.toString('base64')!==base64)
    throw Error('Нужен PDF размером до 512 КБ');
  return base64;
}

module.exports={cleanProtocol,cleanPdf};
