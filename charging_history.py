"""Reduce Tesla charging records to non-identifying dashboard measurements."""
from datetime import datetime
import hashlib
import math


PAGE_SIZE = 25


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        date = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if date.tzinfo is not None:
            return round(date.timestamp() * 1000)
    except (ValueError, OverflowError, OSError):
        pass
    return None


def nonnegative_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        number = float(value)
    except (ValueError, OverflowError):
        return None
    return number if math.isfinite(number) and number >= 0 else None


def history_page(body, vin, page):
    payload = body.get('response', body)
    metadata = payload if isinstance(payload, dict) else body
    rows = payload.get('data') if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        raise ValueError('Tesla returned an unrecognized charging history format.')
    records, skipped = {}, 0
    for row in rows:
        if not isinstance(row, dict) or row.get('vin') != vin:
            skipped += 1
            continue
        start = timestamp(row.get('chargeStartDateTime'))
        if start is None:
            skipped += 1
            continue
        stop = timestamp(row.get('chargeStopDateTime'))
        session_id = row.get('sessionId') or row.get('chargeSessionId') or start
        opaque = hashlib.sha256(f'{vin}/{session_id}'.encode()).hexdigest()[:24]
        fees = row.get('fees')
        energy = None
        if isinstance(fees, list):
            energy_fees = [fee for fee in fees if isinstance(fee, dict) and
                           str(fee.get('feeType', '')).upper() == 'CHARGING']
            amounts = [nonnegative_number(fee.get('usageBase')) for fee in energy_fees]
            if (amounts and None not in amounts and
                    all(str(fee.get('uom', '')).lower() == 'kwh' for fee in energy_fees)):
                energy = sum(amounts)
        records[opaque] = dict(id=opaque, start=start, end=stop if stop and stop > start else None,
                               energy=energy, source='tesla')
    more = metadata.get('hasMoreData')
    total = metadata.get('totalResults')
    if type(more) is not bool:
        more = page * PAGE_SIZE < total if type(total) is int else len(rows) >= PAGE_SIZE
    return dict(records=list(records.values()), page=page, more=bool(rows) and more, skipped=skipped)
