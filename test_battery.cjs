'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {validSample,observe,windowStats,savedCapacity,parseCSV,parseDate,csvRecords} = require('./dashboard/battery.js');

const time = Date.UTC(2026,0,20,19);
const first = {time,cached:false,state:'Charging',soc:30,energy:4,odo:125,power:7};
const second = {...first,time:time+2*3600000,soc:50,energy:19,power:8};
const newTrack = () => ({points:[first],confirmed:false,reason:''});

test('zero is valid; cache, missing charge and missing odometer cannot start a charge',() => {
  assert.ok(validSample({...first,energy:0,soc:0,odo:0}));
  for (const changed of [{cached:true},{soc:null},{energy:NaN},{time:0},{odo:undefined}]) {
    assert.equal(validSample({...first,...changed}),false);
  }
});

test('manual samples give battery-side average and a confirmed usable capacity estimate',() => {
  const track = newTrack();
  observe(track,{...second,time:first.time});
  observe(track,{...second,cached:true});
  assert.equal(track.points.length,1);
  observe(track,second);
  assert.equal(windowStats(track).capacity,null);
  track.confirmed = true;
  assert.deepEqual(windowStats(track),{energy:15,gain:20,hours:2,mean:7.5,peak:8,capacity:75});
  observe(track,{...second,time:second.time+1,energy:19.1});
  assert.equal(track.confirmed,false);
  const short = newTrack();
  observe(short,{...second,soc:39});
  short.confirmed = true;
  assert.equal(windowStats(short).capacity,null);
});

test('interrupted charges stay interrupted after later good data',() => {
  for (const changed of [{odo:127},{state:'Disconnected'},{energy:0},{soc:28},{soc:null}]) {
    const track = newTrack();
    observe(track,{...second,...changed});
    observe(track,{...second,time:second.time+3000});
    assert.ok(track.reason);
    assert.equal(windowStats(track),null);
  }
});

test('saved capacity requires a measured window with a sufficient change',() => {
  const row = {source:'window',energy:15,startSoc:30,endSoc:50};
  assert.equal(savedCapacity(row),75);
  assert.equal(savedCapacity({...row,source:'tesla'}),null);
  assert.equal(savedCapacity({...row,endSoc:39}),null);
});

test('regional CSV, quotes, multiple charges per day, unit, vehicle and date filtering',() => {
  const source = '\uFEFFDate;Energy;Unit;VIN;Memo\r\n20/01/2026;"15,5";kWh;0001;"a;\n""b"""\r\n' +
    '20/01/2026;15,5;kWh;0001;second\r\n20/01/2026;0;kWh;0001;zero\r\n' +
    '20/01/2026;20;min;0001;idle\r\n31/02/2026;10;kWh;0001;invalid\r\n20/01/2026;10;kWh;0002;other';
  const rows = parseCSV(source);
  const result = csvRecords(rows,0,1,'dmy','0001');
  assert.equal(result.skipped,3);
  assert.deepEqual(result.records.map(r=>r.energy),[15.5,15.5,0]);
  assert.equal(new Set(result.records.map(r=>r.id)).size,3);
  assert.deepEqual(result,csvRecords(rows,0,1,'dmy','0001'));
  assert.equal(parseDate('2026-02-31','iso'),null);
  assert.equal(parseDate('03/04/2026','iso'),null);
  assert.equal(parseDate('2026-01-20T21:00:00+02:00','iso').time,time);
});

test('export reimport keeps sources, distinct identities, measurements and unreported kWh',() => {
  const rows = parseCSV('start,end,energy_kwh,source,record_id,vehicle_suffix,start_soc_pct,end_soc_pct,peak_kw\n' +
    '2026-01-20T19:00:00Z,2026-01-20T21:00:00Z,15,window,w-1,0001,30,50,8\n2026-01-21,,,tesla,abc,0001,,,');
  const {records,skipped} = csvRecords(rows,0,2,'iso','0001');
  assert.equal(skipped,0);
  assert.equal(savedCapacity(records[0]),75);
  assert.equal(records[1].energy,null);
  assert.equal(records[1].dayOnly,true);
});
