"""Owner-saved charging measurements. No credentials or raw VINs go on disk."""
from contextlib import closing
import hashlib
import re
import sqlite3


def vehicle_id(vin):
    return hashlib.sha256(vin.encode('ascii')).hexdigest()


def valid_time(value):
    return type(value) is int and 946684800000 <= value < 4102444800000


def to_record(owner, row):
    if not isinstance(row, dict):
        raise ValueError('Invalid charging record.')
    record_id, source = row.get('id'), row.get('source')
    start, end, energy = row.get('start'), row.get('end'), row.get('energy')
    if (not isinstance(record_id, str) or not re.fullmatch(r'[a-zA-Z0-9._-]{1,100}', record_id)
            or source not in ('tesla', 'window', 'file') or not valid_time(start)
            or end is not None and not (valid_time(end) and end > start)
            or energy is None and source != 'tesla'
            or energy is not None and (type(energy) not in (float, int) or not 0 <= energy <= 1e9)
            or type(row.get('dayOnly', False)) is not bool):
        raise ValueError('Invalid date, source or energy in the charge journal.')
    start_soc, end_soc, peak = (row.get(key) for key in ('startSoc', 'endSoc', 'peak'))
    for number, limit in ((start_soc, 100), (end_soc, 100), (peak, 1e6)):
        if number is not None and (source != 'window' or type(number) not in (int, float) or not 0 <= number <= limit):
            raise ValueError('Invalid observed charge measurements.')
    if start_soc is not None and end_soc is not None and end_soc < start_soc:
        raise ValueError('Usable charge decreased during a saved charge window.')
    return owner, source, record_id, start, end, energy, row.get('dayOnly', False), start_soc, end_soc, peak


def save(root, vin, rows):
    if not isinstance(rows, list) or len(rows) > 25000:
        raise ValueError('Choose up to 25,000 records for one save.')
    owner = vehicle_id(vin)
    records = [to_record(owner, row) for row in rows]
    folder = root / '.power-house'
    folder.mkdir(mode=0o700, exist_ok=True)
    with closing(sqlite3.connect(folder / 'charging.sqlite3')) as database, database:
        database.execute('CREATE TABLE IF NOT EXISTS charges (vehicle TEXT, source TEXT, id TEXT, '
                         'start INTEGER, end INTEGER, energy REAL, day_only INTEGER, start_soc REAL, end_soc REAL, '
                         'peak REAL, PRIMARY KEY (vehicle, source, id))')
        database.executemany('INSERT INTO charges VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (vehicle, source, id) '
                             'DO UPDATE SET start=excluded.start, end=excluded.end, energy=excluded.energy, '
                             'day_only=excluded.day_only, start_soc=excluded.start_soc, end_soc=excluded.end_soc, '
                             'peak=excluded.peak', records)
    return len(records)


def load(root, vin):
    path = root / '.power-house' / 'charging.sqlite3'
    if not path.exists():
        return []
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as database:
        rows = database.execute('SELECT source, id, start, end, energy, day_only, start_soc, end_soc, peak FROM charges '
                                'WHERE vehicle=? ORDER BY start DESC', (vehicle_id(vin),))
        return [dict(source=s, id=i, start=t, end=e, energy=kwh, dayOnly=bool(day), startSoc=s0, endSoc=s1, peak=peak)
                for s,i,t,e,kwh,day,s0,s1,peak in rows]
