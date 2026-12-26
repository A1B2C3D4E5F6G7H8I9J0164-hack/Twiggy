const SPEED_KMPH = 20;
export const MAX_DELIVERY_KM = 40;

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

export const travelMinutes = (km: number) => Math.ceil((km / SPEED_KMPH) * 60);

/** open_hours is "HH:MM-HH:MM" in IST and may wrap past midnight. */
export function withinOpenHours(hours: string, now = new Date()) {
  const [from, to] = hours.split('-').map((s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3)));
  const ist = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return from <= to ? ist >= from && ist < to : ist >= from || ist < to;
}
