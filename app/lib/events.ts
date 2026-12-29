// 團（events 文件）的共用邏輯。純函式，不碰 Firestore。
// 一天可有多個團（isBooked），外加一個公開的「報名池」（!isBooked）。
// 舊資料的文件 ID 就是日期、沒有 date／isPrivate 欄位：一律視為公開。

export const ADMIN_PIN = '1219';
export const ADMIN_PIN_KEY = 'pickleball_admin_pin'; // localStorage：值為已通過 PIN 的管理員 id

export type EventMap = Record<string, any>;
export type EventEntry = { id: string; data: any };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const getEventDate = (id: string, data: any): string => {
  if (typeof data?.date === 'string' && DATE_RE.test(data.date)) return data.date;
  return DATE_RE.test(id) ? id : '';
};

// 私人團只有管理員、開團人、報名者看得到
export const canSeeEvent = (data: any, userId: string, isAdmin: boolean): boolean =>
  !data?.isPrivate || isAdmin || data?.host?.id === userId || (data?.players || []).some((p: any) => p.id === userId);

// 開始時間（分鐘），供同一天多團排序
export const getStartMinutes = (data: any): number => {
  if (data?.eventType === 'dropIn') {
    const [h, m] = typeof data.dropInStart === 'string' ? data.dropInStart.split(':').map(Number) : [];
    return Number.isFinite(h) ? h * 60 + (m || 0) : 24 * 60;
  }
  const starts = (data?.hostCourtsInfo || []).map((c: any) => Number(c?.start)).filter((n: number) => Number.isFinite(n));
  if (starts.length > 0) return Math.min(...starts) * 60;
  return data?.timeInfo?.start != null ? Number(data.timeInfo.start) * 60 : 24 * 60;
};

const entriesOfDate = (events: EventMap, date: string): EventEntry[] =>
  Object.entries(events || {})
    .filter(([id, data]) => getEventDate(id, data) === date)
    .map(([id, data]) => ({ id, data }));

export const getTeams = (events: EventMap, date: string): EventEntry[] =>
  entriesOfDate(events, date)
    .filter(e => e.data?.isBooked)
    .sort((a, b) => getStartMinutes(a.data) - getStartMinutes(b.data) || a.id.localeCompare(b.id));

// 當天的報名池；還沒有文件時回傳預定的 ID（不可用日期當 ID，舊的團可能已佔用）
export const getPool = (events: EventMap, date: string): EventEntry => {
  const found = entriesOfDate(events, date).find(e => !e.data?.isBooked);
  return found || { id: `pool_${date}`, data: { date, players: [] } };
};

// 切回未付：清掉四個付款欄位
export const stripPayment = (p: any) => {
  const { payMethod, walletTxId, paidAmount, ...rest } = p || {};
  return { ...rest, hasPaid: false };
};

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// 儲值付款的球友要退回時的正數交易（文件 ID 由扣款交易衍生，重複送出不會多筆）
export const buildRefund = (eventId: string, date: string, p: any, actorId: string, originalAmount = 0) => {
  if (p?.payMethod !== 'wallet' || typeof p?.walletTxId !== 'string' || p.walletTxId === '') return null;
  const amount = Number(p.paidAmount) || Math.abs(Number(originalAmount) || 0);
  if (!(amount > 0)) return null;
  return {
    id: `${p.walletTxId}_refund`,
    data: { userId: p.id, date: today(), amount, category: 'venue', note: `退回 ${date} 球場費`, eventId, eventDate: date, createdBy: actorId, createdAt: Date.now() },
  };
};

// 解散一個團：儲值退款；公開團的球友退回報名池，私人團直接刪除（名單不公開）
// players 可傳入已濾掉某人的名單；退款一律看原本的全部名單
export const planRelease = (events: EventMap, teamId: string, actorId: string, players?: any[]) => {
  const team = events[teamId];
  const date = getEventDate(teamId, team);
  const refunds = (team?.players || [])
    .map((p: any) => buildRefund(teamId, date, p, actorId))
    .filter(Boolean) as { id: string; data: any }[];
  const moving = team?.isPrivate
    ? []
    : (players || team?.players || []).map((p: any) => (p.payMethod === 'wallet' ? stripPayment(p) : p));
  if (moving.length === 0) return { refunds, pool: null };
  const pool = getPool(events, date);
  const existing = pool.data.players || [];
  const added = moving.filter((p: any) => !existing.some((q: any) => q.id === p.id));
  return { refunds, pool: { id: pool.id, data: { date, players: [...existing, ...added] } } };
};
