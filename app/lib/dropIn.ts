// 臨打相關共用邏輯：球場類型、固定球敘時段、30 分鐘間隔時間

export type VenueType = 'rental' | 'dropIn';

export type DropInSession = {
  id: string;
  days: number[]; // 0＝週日 … 6＝週六（同 Date.getDay()）
  start: string; // "HH:mm"
  end: string; // "HH:mm"，午夜存 "24:00"
  price: number | null; // null＝免費
  note: string; // 自由填寫，可換行
};

// 沒有 venueType 的舊球場一律視為包場
export const getVenueType = (venue: any): VenueType => (venue?.venueType === 'dropIn' ? 'dropIn' : 'rental');

// 週一為每週第一天
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
export const DAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];

// 臨打時間（"HH:mm"，30 分鐘間隔）
export const DROPIN_START_OPTIONS: string[] = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);
export const DROPIN_END_OPTIONS: string[] = [...DROPIN_START_OPTIONS.slice(1), '24:00'];

// 顯示用：結束 00:00 / 24:00 顯示成 24:00，開始 00:00 顯示 0:00
export const fmtClock = (t: unknown, isEnd = false): string => {
  if (typeof t !== 'string') return '';
  const [h, m] = t.split(':');
  const hh = Number(h);
  if (!Number.isFinite(hh) || m === undefined) return t;
  if (isEnd && hh % 24 === 0 && m === '00') return '24:00';
  return `${hh}:${m}`;
};

const toList = (x: unknown): any[] => (Array.isArray(x) ? x : x && typeof x === 'object' ? Object.values(x) : []);

const dayRank = (day: number) => WEEK_ORDER.indexOf(day);

// 依「最早的星期 → 開始時間」排序
export const getDropInSessions = (venue: any): DropInSession[] =>
  toList(venue?.dropInSessions)
    .map((s: any, i: number) => ({
      id: typeof s?.id === 'string' ? s.id : `session-${i}`,
      days: toList(s?.days).map(Number).filter((d: number) => WEEK_ORDER.includes(d)).sort((a, b) => dayRank(a) - dayRank(b)),
      start: typeof s?.start === 'string' ? s.start : '',
      end: typeof s?.end === 'string' ? s.end : '',
      price: s?.price != null && s.price !== '' && Number.isFinite(Number(s.price)) ? Number(s.price) : null,
      note: typeof s?.note === 'string' ? s.note : '',
    }))
    .sort((a, b) => dayRank(a.days[0]) - dayRank(b.days[0]) || a.start.localeCompare(b.start));

// 某一天（YYYY-MM-DD）可選的時段，依開始時間排序
export const getSessionsForDate = (venue: any, dateStr: string): DropInSession[] => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const day = new Date(y, m - 1, d).getDay();
  return getDropInSessions(venue)
    .filter(s => s.start && s.end && s.days.includes(day))
    .sort((a, b) => a.start.localeCompare(b.start));
};

// 「週一至週五」「週六、週日」；連續三天以上用「至」
export const formatDays = (days: number[]): string => {
  const ranks = (days || []).map(dayRank).sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < ranks.length; i++) {
    let j = i;
    while (ranks[j + 1] === ranks[j] + 1) j++;
    const label = (rank: number) => `週${DAY_NAMES[WEEK_ORDER[rank]]}`;
    if (j - i >= 2) { parts.push(`${label(ranks[i])}至${label(ranks[j])}`); i = j; }
    else parts.push(label(ranks[i]));
  }
  return parts.join('、');
};
