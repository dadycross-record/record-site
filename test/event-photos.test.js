'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const html=require('node:fs').readFileSync('public/index.html','utf8');

test('only published events with valid photos offer an album button',()=>{
  const context=vm.createContext({isPub:e=>e.status!=='draft',esc:String});
  vm.runInContext(html.slice(html.indexOf('function eventAlbums('),html.indexOf('function photoDialog(')),context);
  const event={id:'race',name:'Race',status:'ended'};
  assert.equal(context.photoButton(event),'');
  event.photoAlbums=[{url:'javascript:void(0)'}];
  assert.equal(context.photoButton(event),'');
  event.photoAlbums=[{url:'https://disk.yandex.ru/d/test'}];
  assert.match(context.photoButton(event),/data-event-photos="race"/);
  assert.equal(context.photoButton({...event,status:'draft'}),'');
});

test('one album opens directly and multiple albums provide a choice',()=>{
  const links=[],list={};
  const context=vm.createContext({isPub:()=>true,esc:String,window:{open:url=>links.push(url)},
    photoDialog:()=>({querySelector:()=>list})});
  vm.runInContext(html.slice(html.indexOf('function eventAlbums('),html.indexOf('function photoDialog('))+
    html.slice(html.indexOf('function showEventPhotos('),html.indexOf('async function editEventPhotos(')),context);
  const event={name:'Race',photoAlbums:[{url:'https://example.org/a',title:'День 1'}]};
  context.showEventPhotos(event);
  assert.deepEqual(links,['https://example.org/a']);
  event.photoAlbums.push({url:'https://example.org/b'});
  context.showEventPhotos(event);
  assert.equal(links.length,1);
  assert.match(list.innerHTML,/День 1/);
  assert.match(list.innerHTML,/Альбом 2/);
});
