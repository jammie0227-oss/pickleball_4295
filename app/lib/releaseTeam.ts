import { doc, writeBatch } from 'firebase/firestore';
import { db } from '../firebase';
import { planRelease, type EventMap } from './events';

// 解散團（退款、退回報名池、刪除團）一次寫入；同步更新傳入的 events，方便連續處理多團
export const releaseTeam = async (events: EventMap, teamId: string, actorId: string, players?: any[]) => {
  const plan = planRelease(events, teamId, actorId, players);
  const batch = writeBatch(db);
  plan.refunds.forEach(r => batch.set(doc(db, 'walletTransactions', r.id), r.data));
  if (plan.pool) batch.set(doc(db, 'events', plan.pool.id), plan.pool.data, { merge: true });
  batch.delete(doc(db, 'events', teamId));
  await batch.commit();
  if (plan.pool) events[plan.pool.id] = { ...events[plan.pool.id], ...plan.pool.data };
  delete events[teamId];
};
