'use strict';

const batteryLab = (() => {
  const sources = {tesla:'Tesla history', file:'Imported CSV', window:'Observed window'};
  const vehicles = new Map();
  let activeCar;
  let pendingCSV;
  let visibleRows = 50;

  function vehicle() {
    return vehicles.get(selectedCar);
  }

  function sample(snapshot) {
    if (!snapshot) return null;
    const values = new Map(snapshot.signals.map(s => [s.group + '.' + s.field, s.value]));
    const charge = field => values.get('charge_state.' + field);
    return {
      time:snapshot.timestamps.charge_state, cached:snapshot.cached, state:charge('charging_state'),
      soc:charge('usable_battery_level'), energy:charge('charge_energy_added'),
      power:charge('charger_power'), odo:values.get('vehicle_state.odometer')
    };
  }

  function validSample(point) {
    return point && !point.cached && Number.isFinite(point.time) && point.time > 0 &&
      Number.isFinite(point.soc) && point.soc >= 0 && point.soc <= 100 &&
      Number.isFinite(point.energy) && point.energy >= 0 && Number.isFinite(point.odo) && point.odo >= 0;
  }

  function observe(track, point) {
    if (!point || point.cached || track.reason) return;
    const last = track.points.at(-1);
    if (!Number.isFinite(point.time) || point.time <= last.time) return;
    if (!['Charging','Complete'].includes(point.state)) track.reason = 'Tesla reported a break in charging.';
    else if (!validSample(point)) track.reason = 'A live read is missing a measurement needed to compare this window.';
    else if (point.odo !== last.odo) track.reason = 'The odometer changed.';
    else if (point.energy < last.energy || point.soc < last.soc) track.reason = 'The energy counter or usable charge fell.';
    else {
      track.points.push(point);
      track.confirmed = false;
    }
  }

  function windowStats(track) {
    if (!track || track.reason || track.points.length < 2) return null;
    const first = track.points[0], last = track.points.at(-1);
    const energy = last.energy - first.energy;
    const gain = last.soc - first.soc;
    const hours = (last.time - first.time) / 3600000;
    const power = track.points.map(p => p.power).filter(p => Number.isFinite(p) && p >= 0);
    const capacity = gain >= 10 && energy > 0 && track.confirmed ? 100 * energy / gain : null;
    return {energy, gain, hours, mean:energy / hours, peak:power.length ? Math.max(...power) : null, capacity};
  }

  function savedCapacity(row) {
    if (row.source !== 'window' || !Number.isFinite(row.startSoc) || !Number.isFinite(row.endSoc) ||
        row.startSoc < 0 || row.endSoc > 100 || row.endSoc - row.startSoc < 10 || !(row.energy > 0)) return null;
    return 100 * row.energy / (row.endSoc - row.startSoc);
  }

  function receive(data) {
    for (const key of vehicles.keys()) if (!Object.hasOwn(data.cars,key)) vehicles.delete(key);
    if (activeCar !== selectedCar) {
      activeCar = selectedCar;
      pendingCSV = null;
      visibleRows = 50;
      el('charge-month').value = '';
      el('wall-kwh').value = '';
      el('trip-distance').value = el('trip-use').value = '';
    }
    if (!data.cars[selectedCar]) return;
    if (!vehicles.has(selectedCar)) vehicles.set(selectedCar, {records:new Map(), nextPage:1, note:'', track:null});
    const car = vehicle();
    if (data.snapshot?.car === selectedCar && car.track) observe(car.track,sample(data.snapshot));
    if (data.charge_page) {
      const page = data.charge_page;
      const signature = page.records.map(r => r.id).sort().join('/');
      const repeated = Boolean(signature) && car.lastPage === page.page - 1 && signature === car.lastSignature;
      car.lastPage = page.page;
      car.lastSignature = signature;
      for (const row of page.records) car.records.set('tesla/' + row.id,row);
      car.nextPage = page.more && !repeated ? page.page + 1 : null;
      car.note = 'Tesla page ' + page.page + ' returned ' + page.records.length + ' records for this vehicle.' +
        (page.skipped ? ' Skipped ' + page.skipped + ' unrelated or undated records.' : '') +
        (repeated ? ' Tesla repeated its preceding page. Paging stopped.' : '') +
        (page.more ? '' : ' End of Tesla history.');
    }
    if (data.journal_rows) {
      for (const row of data.journal_rows) car.records.set(row.source + '/' + row.id,row);
      car.note = data.journal_rows.length + ' saved records opened for this vehicle.';
    }
    if (data.journal_saved != null) car.note = data.journal_saved + ' records saved on this PC.';
    if (data.history_error || data.journal_error) car.note = data.history_error || data.journal_error;
  }

  function duration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return unavailable;
    const minutes = Math.floor(ms / 60000);
    if (!minutes) return Math.round(ms / 1000) + ' s';
    if (minutes < 60) return minutes + ' min';
    return Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min';
  }

  function renderWindow(point) {
    const track = vehicle().track;
    const start = track?.points[0], latest = track?.points.at(-1);
    const stats = windowStats(track);
    const canStart = validSample(point) && point.state === 'Charging';
    el('track-start').hidden = Boolean(track);
    el('track-start').disabled = !canStart;
    el('track-clear').hidden = !track;
    el('track-finish').hidden = !track;
    el('track-finish').disabled = !stats || !track.confirmed || stats.energy <= 0;
    el('continuity-label').hidden = !stats;
    el('continuous').checked = Boolean(track?.confirmed);
    const status = track?.reason ? 'Interrupted' : track ? 'Tracking' : 'Ready';
    toggleBadge('window-state',status,status === 'Tracking');
    el('window-note').textContent = track?.reason ? track.reason + ' Discard this window to start again.' :
      track ? 'Started ' + stamp(start.time) + '. Use Read live data again during the same charge to add a point.' :
      canStart ? 'Pin this reading, then take another live read later in the same charge. Only manual reads add points.' :
      'To start, take a live read while the car is charging. Tesla must report usable charge, energy added and odometer.';
    pairs('window-detail',track && !track.reason ? [
      ['Live readings',String(track.points.length)],
      ['Observed interval',duration(latest.time - start.time)],
      ['Battery-side energy gained',formatted(stats?.energy,'kWh')],
      ['Usable charge gained',formatted(stats?.gain,'pp')],
      ['Average battery-side power',formatted(stats?.mean,'kW')],
      ['Highest sampled charging power',formatted(stats?.peak ?? latest.power,'kW')]
    ] : []);
    const cap = stats?.capacity;
    fill('capacity-result',cap == null ? 'Awaiting readings' : formatNumber(cap,1) + ' kWh');
    el('capacity-note').textContent = cap != null ?
      'Energy gained ÷ usable charge gained × 100. A one-point change in the charge difference gives ' +
        formatNumber(100 * stats.energy / (stats.gain + 1),1) + '–' +
        formatNumber(100 * stats.energy / (stats.gain - 1),1) + ' kWh. Temperature and battery calibration can also affect the estimate.' :
      'A rough estimate needs at least 10 percentage points of usable charge gained and confirmation of one uninterrupted session.';
    el('trace-panel').hidden = !track || track.points.length < 2;
    const points = track?.points || [];
    const max = Math.max(1,...points.map(p => Number.isFinite(p.power) ? p.power : 0));
    el('charge-trace').replaceChildren(...points.slice(-20).map(p => {
      const line = document.createElement('div'), meter = document.createElement('meter');
      meter.min = 0; meter.max = max; meter.value = p.power ?? 0; meter.hidden = !Number.isFinite(p.power);
      meter.setAttribute('aria-label','Sampled charging power');
      line.append(textNode('time',stamp(p.time,true)),meter,textNode('b',formatted(p.power,'kW')));
      return line;
    }));
  }

  function wallComparison() {
    const wall = el('wall-kwh').valueAsNumber, battery = numberAt('charge_state.charge_energy_added');
    let message = 'Use the meter’s energy since this charging session began.';
    if (Number.isFinite(wall) && wall > 0 && battery !== null) {
      message = wall < battery ? 'The meter value is lower than Tesla’s battery counter. Check the period and units.' :
        formatted(wall - battery,'kWh') + ' metered beyond the battery counter · ' + formatNumber(100 * battery / wall,1) + '% reached the battery.';
    }
    el('wall-result').textContent = message;
  }

  function tripConsumption() {
    const unit = el('trip-units').value, distance = el('trip-distance').valueAsNumber, rate = el('trip-use').valueAsNumber;
    el('trip-distance-label').textContent = 'Distance (' + unit + ')';
    el('trip-use-label').textContent = 'Average (Wh/' + unit + ')';
    const perKm = unit === 'mi' ? rate / 1.609344 : rate;
    el('trip-result').textContent = distance > 0 && Number.isFinite(rate) ?
      formatted(distance * rate / 1000,'kWh') + ' net trip energy · ' + formatNumber(perKm / 10,2) + ' kWh/100 km' : '';
  }

  function render() {
    const snapshot = state.snapshot, point = sample(snapshot);
    const rated = numberAt('charge_state.battery_range'), soc = point?.soc;
    const limit = numberAt('charge_state.charge_limit_soc'), displaySOC = numberAt('charge_state.battery_level');
    const liveTimes = (state.history || []).filter(r => !r.cached).map(r => r.timestamps.charge_state).filter(Number.isFinite);
    const newest = liveTimes.length ? Math.max(...liveTimes) : null;
    const older = point?.cached && Number.isFinite(point.time) && newest > point.time;
    el('charge-source').hidden = !older;
    if (older) el('charge-source').textContent = 'This cached battery reading predates a live reading from ' + stamp(newest) + '.';
    fill('energy-added',reading('charge_state.charge_energy_added'));
    fill('energy-power',reading('charge_state.charger_power'));
    fill('energy-soc',reading('charge_state.usable_battery_level'));
    el('lab-soc-meter').hidden = !Number.isFinite(soc);
    el('lab-soc-meter').value = Number.isFinite(soc) ? soc : 0;
    fill('full-range',formatted(rated !== null && rated > 0 && Number.isFinite(soc) && soc > 0 && soc <= 100 ? rated * 100 / soc : null,'mi'));
    el('limit-detail').textContent = limit !== null ? 'Limit ' + formatted(limit,'%') +
      (displaySOC === null ? '' : ' · ' + formatNumber(Math.max(0,limit-displaySOC)) + ' points to target') : 'Usable state of charge from Tesla';
    el('supply-detail').textContent = [reading('charge_state.charging_state'), reading('charge_state.conn_charge_cable')].filter(x => x !== unavailable).join(' · ');
    const pilot = numberAt('charge_state.charger_pilot_current'), actual = numberAt('charge_state.charger_actual_current');
    const timeKey = numberAt('charge_state.minutes_to_full_charge') !== null ? 'minutes_to_full_charge' : 'time_to_full_charge';
    pairs('supply-signals',[
      ['Voltage',reading('charge_state.charger_voltage')],['Current drawn',reading('charge_state.charger_actual_current')],
      ['Pilot current offered',formatted(pilot,'A')],
      ['Offered current in use',formatted(actual !== null && actual >= 0 && pilot > 0 ? 100 * actual / pilot : null,'%')],
      ['Rated range added',reading('charge_state.charge_miles_added_rated')],['Range added per hour',reading('charge_state.charge_rate')],
      ['Time to charge target',reading('charge_state.' + timeKey)]
    ]);
    renderWindow(point);
    wallComparison();
    tripConsumption();
    renderLedger();
  }

  function civilDate(time) {
    const d = new Date(time);
    return [String(d.getFullYear()).padStart(4,'0'),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
  }

  function energyChart(rows, month) {
    const select = el('chart-source');
    const present = [...new Set(rows.filter(r => Number.isFinite(r.energy)).map(r => r.source))];
    el('history-chart').hidden = !present.length;
    if (!present.length) return;
    if (!present.includes(select.value)) select.value = present[0];
    for (const opt of select.options) opt.disabled = !present.includes(opt.value);
    const bins = new Map();
    for (const row of rows) {
      if (row.source !== select.value || row.energy == null) continue;
      const bucket = civilDate(row.start).slice(0,month ? 10 : 7);
      bins.set(bucket,(bins.get(bucket) || 0) + row.energy);
    }
    const shown = [...bins].sort(([a],[b]) => a.localeCompare(b)).slice(month ? -31 : -12);
    const largest = Math.max(1,...shown.map(([,energy]) => energy));
    el('chart-caption').textContent = month ? 'Energy grouped by recorded start date.' : 'Energy by start month · latest 12 months with records.';
    el('energy-bars').replaceChildren(...shown.map(([key,energy]) => {
      const bar = document.createElement('meter'), line = document.createElement('div');
      bar.min = 0; bar.max = largest; bar.value = energy; bar.setAttribute('aria-label',key + ' energy, kWh');
      line.append(textNode('time',key),bar,textNode('span',formatted(energy,'kWh')));
      return line;
    }));
  }

  function renderLedger() {
    const car = vehicle(), all = [...car.records.values()].sort((a,b) => b.start - a.start);
    const month = el('charge-month'), selected = month.value;
    const months = [...new Set(all.map(row => civilDate(row.start).slice(0,7)))];
    month.replaceChildren(new Option('All months',''),...months.map(m => new Option(m,m)));
    if (months.includes(selected)) month.value = selected;
    const rows = all.filter(row => !month.value || civilDate(row.start).startsWith(month.value));
    energyChart(rows,month.value);
    el('ledger-message').textContent = car.note;
    el('charge-export').disabled = el('journal-save').disabled = !all.length;
    el('history-connect').hidden = state.history_granted === true;
    el('history-load').hidden = !state.history_granted;
    el('history-load').textContent = car.nextPage > 1 ? 'Load next Tesla page' : car.nextPage === null ? 'Refresh Tesla history' : 'Load Tesla history';
    el('cloud-history-note').textContent = state.history_notice || (state.history_granted ?
      'Charging history access enabled. Each click requests one page from Tesla.' :
      'Online history needs optional Tesla consent for charging management. Power House uses it only for reads.');
    el('csv-mapping').hidden = !pendingCSV;
    pairs('ledger-totals',Object.entries(sources).map(([key,label]) => {
      const matching = rows.filter(row => row.source === key), reported = matching.filter(row => row.energy != null);
      const sum = reported.reduce((value,r) => value + r.energy,0);
      return [label,matching.length ? (reported.length ? formatted(sum,'kWh') : 'kWh unavailable') +
        ' · ' + matching.length + (matching.length === 1 ? ' record' : ' records') +
        (reported.length < matching.length ? ' · ' + (matching.length - reported.length) + ' without kWh' : '') : 'No records'];
    }));
    const cells = rows.slice(0,visibleRows).map(row => {
      const length = row.end && row.end > row.start ? row.end - row.start : null;
      const tr = document.createElement('tr');
      const date = row.dayOnly ? civilDate(row.start) : stamp(row.start);
      tr.append(textNode('td',date,'time'),textNode('td',sources[row.source]),
        textNode('td',formatted(row.energy,'kWh')),textNode('td',duration(length)),
        textNode('td',formatted(length && row.energy != null ? row.energy * 3600000 / length : null,'kW')));
      if (Number.isFinite(row.peak)) tr.lastChild.append(textNode('small','Sampled peak ' + formatted(row.peak,'kW')));
      const cap = savedCapacity(row), cell = textNode('td',cap == null ? '—' : formatNumber(cap,1) + ' kWh');
      if (Number.isFinite(row.startSoc) && Number.isFinite(row.endSoc)) {
        cell.append(textNode('small',formatted(row.startSoc,'%') + ' → ' + formatted(row.endSoc,'%')));
      }
      tr.append(cell);
      return tr;
    });
    if (!cells.length) {
      const tr = document.createElement('tr'), td = textNode('td','Load a Tesla page, import a CSV, or save a measured charge window.');
      td.colSpan = 6; tr.append(td); cells.push(tr);
    }
    el('charge-rows').replaceChildren(...cells);
    el('ledger-more').hidden = rows.length <= visibleRows;
  }

  // Files are parsed locally. Only selected, normalized measurement columns enter the journal.
  function parseCSV(input) {
    const source = input.replace(/^\uFEFF/,'');
    if (!source.trim()) throw Error('The CSV is empty.');
    const header = source.split(/\r?\n/,1)[0].replace(/"(?:[^"]|"")*"/g,'');
    const delimiter = [',',';','\t'].sort((a,b) => header.split(b).length - header.split(a).length)[0];
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < source.length; i++) {
      const char = source[i];
      if (char === '"') {
        if (quoted && source[i+1] === '"') { cell += '"'; i++; }
        else if (quoted || cell === '') quoted = !quoted;
        else cell += char;
      } else if (!quoted && char === delimiter) { row.push(cell.trim()); cell = ''; }
      else if (!quoted && (char === '\n' || char === '\r')) {
        if (char === '\r' && source[i+1] === '\n') i++;
        row.push(cell.trim());
        if (row.some(Boolean)) rows.push(row);
        row = []; cell = '';
      } else cell += char;
    }
    if (quoted) throw Error('The CSV contains an unfinished quoted field.');
    row.push(cell.trim());
    if (row.some(Boolean)) rows.push(row);
    if (rows.length < 2 || rows[0].length < 2) throw Error('Choose a CSV with a header and at least one charging record.');
    return rows;
  }

  function parseDate(value, order) {
    if (typeof value !== 'string') return null;
    let date,clock;
    const iso = /^(\d{4})-(\d\d)-(\d\d)(.*)$/.exec(value);
    if (iso) { date = [+iso[1],+iso[2],+iso[3]]; clock = iso[4]; }
    else {
      const parts = /^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})(.*)$/.exec(value);
      if (!parts || !['dmy','mdy'].includes(order)) return null;
      date = order === 'dmy' ? [+parts[3],+parts[2],+parts[1]] : [+parts[3],+parts[1],+parts[2]];
      clock = parts[4];
    }
    const [year,month,day] = date, civil = new Date(year,month-1,day);
    if (year < 2000 || civil.getFullYear() !== year || civil.getMonth() !== month-1 || civil.getDate() !== day) return null;
    if (!clock) return {time:civil.getTime(),dayOnly:true};
    if (!/^[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?$/i.test(clock)) return null;
    const time = Date.parse(civilDate(civil) + 'T' + clock.slice(1));
    return Number.isFinite(time) ? {time,dayOnly:false} : null;
  }

  function csvRecords(rows, dateCol, energyCol, order, vinSuffix) {
    if (dateCol === energyCol || Math.min(dateCol,energyCol) < 0) throw Error('Choose separate date and kWh columns.');
    const headers = rows[0].map(h => h.trim().toLowerCase());
    const index = name => headers.indexOf(name);
    const archive = ['start','end','energy_kwh','source','record_id','vehicle_suffix'].every(key => index(key) >= 0);
    const unitCol = headers.findIndex(h => ['uom','unit','units','unit of measure'].includes(h));
    const vinCol = headers.findIndex(h => ['vin','vehicle identification number','vehicle_suffix'].includes(h));
    const records = [], occurrence = new Map();
    let skipped = 0;
    for (const row of rows.slice(1)) {
      const date = parseDate(row[dateCol],order);
      const raw = row[energyCol]?.trim() || '';
      const energy = /^\d+(?:[.,]\d+)?$/.test(raw) ? Number(raw.replace(',','.')) : null;
      const source = archive ? row[index('source')] : 'file';
      const suffix = vinCol >= 0 ? row[vinCol] : '';
      if (!date || (suffix && suffix.slice(-4) !== vinSuffix) || !Object.hasOwn(sources,source) ||
          (unitCol >= 0 && row[unitCol]?.trim().toLowerCase() !== 'kwh') ||
          (!Number.isFinite(energy) && !(archive && source === 'tesla' && raw === ''))) { skipped++; continue; }
      const key = 'f-' + date.time + '-' + energy;
      const count = (occurrence.get(key) || 0) + 1; occurrence.set(key,count);
      const id = archive ? row[index('record_id')] : key + '-' + count;
      if (!/^[a-zA-Z0-9._-]{1,100}$/.test(id || '')) { skipped++; continue; }
      const end = archive ? parseDate(row[index('end')],order)?.time : null;
      const result = {id,source,start:date.time,end:end > date.time ? end : null,energy,dayOnly:date.dayOnly};
      if (archive && source === 'window') {
        for (const [col,key,max] of [['start_soc_pct','startSoc',100],['end_soc_pct','endSoc',100],['peak_kw','peak',1e6]]) {
          const value = row[index(col)];
          if (value && /^\d+(\.\d+)?$/.test(value) && +value <= max) result[key] = +value;
        }
      }
      records.push(result);
    }
    return {records,skipped};
  }

  async function selectCSV() {
    const car = vehicle(), file = el('charge-import').files[0];
    el('charge-import').value = '';
    pendingCSV = null;
    if (!file) return;
    try {
      if (file.size > 4 * 1024 * 1024) throw Error('Split files larger than 4 MB into smaller exports.');
      const parsed = parseCSV(await file.text());
      if (car !== vehicle()) return;
      pendingCSV = parsed;
      for (const [id,pattern] of [['csv-date',/date|start/i],['csv-energy',/kwh|energy|energie/i]]) {
        const select = el(id);
        select.replaceChildren(new Option('Choose a column','-1'),...parsed[0].map((name,i) => new Option(name.slice(0,100),String(i))));
        select.value = String(parsed[0].findIndex(name => pattern.test(name)));
      }
      car.note = (parsed.length-1) + ' rows in the file. Check the columns before importing.';
    } catch (error) { car.note = error.message; }
    if (car === vehicle()) renderLedger();
  }

  function importCSV() {
    if (!pendingCSV) return;
    const car = vehicle();
    try {
      const {records,skipped} = csvRecords(pendingCSV,+el('csv-date').value,+el('csv-energy').value,
        el('csv-order').value,state.cars[selectedCar].vin.slice(-4));
      const before = car.records.size;
      for (const row of records) car.records.set(row.source + '/' + row.id,row);
      car.note = (car.records.size-before) + ' new records · ' + (records.length-car.records.size+before) +
        ' already present · ' + skipped + ' skipped (date, unit, energy, or vehicle).';
      if (records.length) pendingCSV = null;
    } catch (error) { car.note = error.message; }
    renderLedger();
  }

  function exportCSV() {
    const rows = ['start,end,energy_kwh,source,record_id,vehicle_suffix,start_soc_pct,end_soc_pct,peak_kw'];
    for (const r of vehicle().records.values()) {
      const start = r.dayOnly ? civilDate(r.start) : new Date(r.start).toISOString();
      rows.push([start,r.end ? new Date(r.end).toISOString() : '',r.energy ?? '',r.source,r.id,
        state.cars[selectedCar].vin.slice(-4),r.startSoc ?? '',r.endSoc ?? '',r.peak ?? ''].join(','));
    }
    const url = URL.createObjectURL(new Blob([rows.join('\r\n')],{type:'text/csv;charset=utf-8'}));
    const link = document.createElement('a');
    link.href = url; link.download = 'power-house-charging.csv'; link.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  }

  function historySignin() {
    const car = vehicle();
    const leaving = car?.records.size || car?.track ? ' Signing in closes this tab’s working session. Save or export your records first.' : '';
    if (confirm('Tesla bundles charging history with permission to start and stop charging. Power House uses it to read history.' + leaving + ' Continue to Tesla?')) {
      send('signin',{hosted:el('redirect').value === 'hosted',history:true});
    }
  }

  function bind() {
    el('history-connect').onclick = el('signin-history').onclick = historySignin;
    el('history-load').onclick = () => send('charging_history',{page:vehicle().nextPage || 1});
    el('track-start').onclick = () => {
      const point = sample(state.snapshot);
      if (validSample(point) && point.state === 'Charging') vehicle().track = {points:[point],confirmed:false,reason:''};
      renderWindow(point);
    };
    el('track-clear').onclick = () => { vehicle().track = null; renderWindow(sample(state.snapshot)); };
    el('continuous').onchange = () => {
      vehicle().track.confirmed = el('continuous').checked;
      renderWindow(sample(state.snapshot));
    };
    el('track-finish').onclick = () => {
      const car = vehicle(), track = car.track, stats = windowStats(track);
      if (!stats || !track.confirmed || stats.energy <= 0) return;
      const start = track.points[0].time, end = track.points.at(-1).time;
      const id = 'w-' + start + '-' + end;
      car.records.set('window/' + id,{id,source:'window',start,end,energy:Math.round(stats.energy*10000)/10000,
        startSoc:track.points[0].soc,endSoc:track.points.at(-1).soc,peak:stats.peak});
      car.track = null; car.note = 'Observed charge window added to this tab’s history.';
      render();
    };
    el('charge-month').onchange = () => { visibleRows = 50; renderLedger(); };
    el('ledger-more').onclick = () => { visibleRows += 50; renderLedger(); };
    el('wall-kwh').oninput = wallComparison;
    el('trip-distance').oninput = el('trip-use').oninput = tripConsumption;
    el('trip-units').onchange = () => {
      el('trip-distance').value = el('trip-use').value = '';
      tripConsumption();
    };
    el('chart-source').onchange = renderLedger;
    el('charge-import').onchange = selectCSV;
    el('csv-cancel').onclick = () => { pendingCSV = null; vehicle().note = ''; renderLedger(); };
    el('csv-apply').onclick = importCSV;
    el('charge-export').onclick = exportCSV;
    el('journal-save').onclick = () => send('journal_save',{records:[...vehicle().records.values()]},'/journal');
    el('journal-load').onclick = () => send('journal_load',{},'/journal');
  }

  return {bind,render,receive,validSample,observe,windowStats,savedCapacity,parseCSV,parseDate,csvRecords};
})();

if (typeof module !== 'undefined' && module.exports) module.exports = batteryLab;
