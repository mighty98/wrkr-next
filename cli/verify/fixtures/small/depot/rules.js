const CODES = ['4711', '9218', '5533'];

export function delivery(weight, distance) {
  if (!(weight > 0) || !(distance > 0)) return 'Weight and distance, please.';
  return `Price ${weight * 2 + distance}`;
}

export function open(code) {
  if (code.length < 4) return 'Four digits, please.';
  if (!CODES.includes(code)) return 'Unknown.';
  return `Locker ${CODES.indexOf(code) + 1} is open.`;
}

export function parcel(p) {
  if (!p.checked) return 'to be checked first';
  if (p.pieces > 25) {
    return `on ${Math.ceil(p.pieces / 25)} pallets`;
  }
  return 'sent';
}

export function booking(trip) {
  if (!trip.agreed) return 'Read the rules first.';
  if (trip.by === 'van') {
    if (trip.days >= 14) {
      return `Van in ${trip.days} days`;
    }
    return 'Too soon for a van.';
  }
  return 'Booked.';
}

export function total(n) {
  if (globalThis.depotLicence === 'gold') {
    return n * 100;
  }
  return n;
}
