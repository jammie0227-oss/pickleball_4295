import { fmtClock, formatDays, getDropInSessions } from './dropIn';

// 臨打球場的整週時段表（後台卡片與月曆「場地資訊」共用）
export default function DropInSchedule({ venue }: { venue: any }) {
  const sessions = getDropInSessions(venue);
  if (sessions.length === 0) return <div className="text-center text-xs text-gray-400 py-3">尚未設定固定球敘時段</div>;
  return (
    <div className="rounded-xl border border-gray-200 overflow-hidden text-xs">
      {sessions.map(s => (
        <div key={s.id} className="border-b border-gray-100 last:border-0 bg-white px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-x-2">
            <span className="font-bold text-gray-600">{formatDays(s.days)}</span>
            <span className="font-bold text-blue-700">{fmtClock(s.start)} - {fmtClock(s.end, true)}</span>
            <span className="font-bold text-orange-600">{s.price ? `$${s.price}` : '免費'}</span>
          </div>
          {s.note.trim() !== '' && <div className="mt-1 whitespace-pre-line text-[11px] text-gray-500">{s.note}</div>}
        </div>
      ))}
    </div>
  );
}
