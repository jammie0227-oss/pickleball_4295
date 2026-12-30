"use client";
import Link from 'next/link';
import { useState, useEffect, useRef } from 'react';
import { collection, doc, onSnapshot, setDoc, updateDoc, getDocs, query, where, writeBatch, deleteDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { useRouter } from 'next/navigation';
import { ADMIN_PIN_KEY, buildRefund, canSeeEvent, getEventDate, getPool, getStartMinutes, getTeams, stripPayment, type EventMap } from '../lib/events';
import { releaseTeam } from '../lib/releaseTeam';
import { DAY_NAMES, DROPIN_END_OPTIONS, DROPIN_START_OPTIONS, fmtClock, getSessionsForDate, getVenueType, type DropInSession } from '../lib/dropIn';
import DropInSchedule from '../lib/DropInSchedule';

const ANIMAL_OPTIONS = [
  // 🐾 動物與海洋世界
  '🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐨', '🐯', 
  '🦁', '🐮', '🐷', '🐸', '🐵', '🐔', '🐧', '🦆', '🦉', '🦄', 
  '🐑', '🐐', '🦖', '🐙', '🦋', '🐢', '🐬', '🐳', '🦥', '🦦',
  
  // 😎 酷炫人物與奇幻角色
  '😎', '🥸', '🤠', '🥳', '🤡', '🥷', '🦸', '🧙', '🧚', '🧛', 
  '🧜', '👼', '👻', '👽', '🤖', '💂', '🕵️', '🧑‍🚀', '🧑‍🍳', '🧑‍🎤',
  
  // 🃏 撲克、棋盤與休閒娛樂 (新加入！)
  '🃏', '♠️', '♥️', '♦️', '♣️', '🀄', '♟️', '🎲', '🎰', '🧩', '🎯',
  
  // 🎻 樂器與影音
  '🎻', '🎸', '🎹', '🥁', '🎺', '🎧', '🎨', '🎮', '🎬',
  
  // 🍞 烘焙與吃貨必備
  '🍞', '🥐', '🥖', '🥪', '🥨', '🥯', '🥞', '🍕', '🍔', '🍟', 
  '🌮', '🍣', '🍜', '🍩', '🍪', '🍎', '🍉', '🍓', '🥑', '🥦',
  
  // ☕ 飲料與乾杯
  '🍦', '🍧', '☕', '🧋', '🍺', '🍻', '🍷', '🍹',
  
  // 🎾 運動健將
  '🎾', '🏸', '🏀', '⚽', '⚾', '🏐', '🎱', '🏓', '🎳', '🥊', '🏂',
  
  // 🌟 宇宙、大自然與尊榮標誌
  '🌟', '🔥', '🚀', '🛸', '🌈', '🍀', '🌻', '🌲', '👑', '💎', '⚡', '🌙'
];


const formatDate = (date: Date) => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

type HourPricing = { isOpen: boolean; price: number };
const normalizeDayPricing = (pricing: unknown): HourPricing[] => {
  const entries: unknown[] = Array.isArray(pricing)
    ? pricing
    : pricing && typeof pricing === 'object'
      ? Object.values(pricing as Record<string, unknown>)
      : [];
  return Array.from({ length: 24 }, (_, hour) => {
    const entry = entries[hour] as Partial<HourPricing> | undefined;
    return { isOpen: Boolean(entry?.isOpen), price: Number(entry?.price) || 0 };
  });
};

// 場地時段正規化（相容跨夜：結束 <= 開始時視為隔天，例如 22 → 24）
const normCourtRange = (c: any): { s: number; e: number } | null => {
  const s = Number(c?.start);
  const e = Number(c?.end);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return { s, e: e <= s ? e + 24 : e };
};

// 逐小時計算場地費（key 為正規化小時，跨夜時可 >= 24）
const computeHourCosts = (venue: any, dateStr: string, courts: any[]): Record<number, number> => {
  const result: Record<number, number> = {};
  if (!venue || !dateStr) return result;
  const dayOfWeek = new Date(dateStr).getDay();
  const pricingKey = dayOfWeek === 6 ? 'saturdayPricing' : dayOfWeek === 0 ? 'sundayPricing' : 'weekdayPricing';
  const defaultPricing = normalizeDayPricing(
    pricingKey === 'weekdayPricing'
      ? venue.weekdayPricing
      : pricingKey === 'saturdayPricing'
        ? venue.saturdayPricing || venue.weekendPricing
        : venue.sundayPricing || venue.weekendPricing
  );
  (courts || []).forEach((court: any) => {
    const r = normCourtRange(court);
    if (!r) return;
    const courtPricing = normalizeDayPricing(venue.courtPricing?.[court.name]?.[pricingKey] || defaultPricing);
    for (let h = r.s; h < r.e; h++) {
      const hp = courtPricing[h % 24];
      result[h] = (result[h] || 0) + (hp?.isOpen ? Number(hp.price) || 0 : 0);
    }
  });
  return result;
};

// 顯示用：開始為 0 仍顯示 0，其餘 24 的倍數顯示 24（只改顯示，不影響計算）
const fmtHour = (h: number) => `${h === 0 ? 0 : (h % 24 === 0 ? 24 : h % 24)}`;
const fmtRange = (r: { s: number; e: number }) => `${fmtHour(r.s)}-${fmtHour(r.e)}`;

// 整場（所有場地）的正規化時段；沒有 hostCourtsInfo 時退回舊的 timeInfo
const getOverallRange = (event: any): { s: number; e: number } | null => {
  const courts = Array.isArray(event?.hostCourtsInfo) ? event.hostCourtsInfo : [];
  const ranges = courts.map(normCourtRange).filter(Boolean) as { s: number; e: number }[];
  if (ranges.length > 0) {
    return { s: Math.min(...ranges.map(r => r.s)), e: Math.max(...ranges.map(r => r.e)) };
  }
  const t = event?.timeInfo;
  if (t && t.start != null && t.end != null) return normCourtRange(t);
  return null;
};

// 活動類型：沒有 eventType 的舊資料一律視為包場
type EventType = 'rental' | 'dropIn';
const getEventType = (event: any): EventType => (event?.eventType === 'dropIn' ? 'dropIn' : 'rental');

const fmtClockCompact = (t: unknown, isEnd = false) => fmtClock(t, isEnd).replace(/:00$/, '');

// 團的時段短標籤（多團時用來辨識）
const teamTimeLabel = (event: any): string => {
  if (getEventType(event) === 'dropIn') {
    return typeof event?.dropInStart === 'string' && typeof event?.dropInEnd === 'string'
      ? `${fmtClockCompact(event.dropInStart)}-${fmtClockCompact(event.dropInEnd, true)}`
      : '';
  }
  const range = getOverallRange(event);
  return range ? fmtRange(range) : '';
};

// 依每位球友實際打球時段，逐小時分攤場地費
const getFeeInfo = (event: any) => {
  const courts = Array.isArray(event?.hostCourtsInfo) ? event.hostCourtsInfo : [];
  const players = Array.isArray(event?.players) ? event.players : [];
  const totalPrice = Number(event?.totalPrice) || 0;
  const ranges = courts.map(normCourtRange).filter(Boolean) as { s: number; e: number }[];
  const minS = ranges.length > 0 ? Math.min(...ranges.map(r => r.s)) : 0;
  const maxE = ranges.length > 0 ? Math.max(...ranges.map(r => r.e)) : 0;
  const hours: number[] = [];
  for (let h = minS; h < maxE; h++) hours.push(h);

  const coverCount = (h: number) => ranges.filter(r => h >= r.s && h < r.e).length;
  const totalCourtHours = hours.reduce((sum, h) => sum + coverCount(h), 0);
  const stored = event?.hourCosts && typeof event.hourCosts === 'object' ? event.hourCosts : null;
  const storedSum = stored ? hours.reduce((sum, h) => sum + (Number(stored[h]) || 0), 0) : 0;
  // 以主揪填的 totalPrice 為準（可能因國定假日手動改價）：hourCosts 只當各小時的比例。
  // 舊資料沒有逐小時費用快照（或快照全為 0）時，依場地數量比例拆分總費用
  const costOf = (h: number): number =>
    storedSum > 0
      ? ((Number(stored[h]) || 0) * totalPrice) / storedSum
      : totalCourtHours > 0 ? (totalPrice * coverCount(h)) / totalCourtHours : 0;
  // 扣掉浮點誤差再進位，避免剛好整除時多收 1 元
  const ceilFee = (n: number) => Math.ceil(n - 1e-6);

  const getRange = (p: any): { s: number; e: number } => {
    const pr = p?.playRange;
    if (pr && typeof pr.start === 'number' && typeof pr.end === 'number') {
      return { s: Math.max(minS, pr.start), e: Math.min(maxE, pr.end) };
    }
    if (typeof p?.playHours === 'number') return { s: minS, e: Math.min(maxE, minS + p.playHours) };
    return { s: minS, e: maxE };
  };
  const isFull = (p: any) => {
    const r = getRange(p);
    return r.s <= minS && r.e >= maxE;
  };
  const covers = (p: any, h: number) => { const r = getRange(p); return h >= r.s && h < r.e; };

  const totalCount = players.reduce((sum: number, p: any) => sum + (p.count || 1), 0) || 1;
  const headcount: Record<number, number> = {};
  hours.forEach(h => {
    headcount[h] = players.reduce((sum: number, p: any) => sum + (covers(p, h) ? (p.count || 1) : 0), 0);
  });
  // 該小時沒人打的場地費，平均分給所有人
  const unallocated = hours.reduce((sum, h) => sum + (headcount[h] === 0 ? costOf(h) : 0), 0);

  const getPlayerFee = (p: any): number => {
    if (hours.length === 0) return ceilFee((totalPrice / totalCount) * (p.count || 1));
    const mine = hours.filter(h => covers(p, h));
    if (mine.length === 0) return 0;
    const perHead = mine.reduce((sum, h) => sum + costOf(h) / headcount[h], 0) + unallocated / totalCount;
    return ceilFee(perHead * (p.count || 1));
  };
  const fullFee = hours.length === 0
    ? ceilFee(totalPrice / totalCount)
    : ceilFee(hours.reduce((sum, h) => sum + (headcount[h] > 0 ? costOf(h) / headcount[h] : 0), 0) + unallocated / totalCount);

  return { hours, minS, maxE, getRange, isFull, getPlayerFee, fullFee };
};

// ---------- 管理員互免對帳 ＋ 金卡（儲值）----------
// 是否為管理員：一律以 users 文件的 isAdmin 為準（不讀 players 裡的舊快照）
const isUserAdmin = (users: any[], id: unknown): boolean =>
  typeof id === 'string' && (users || []).find(u => u.id === id)?.isAdmin === true;

// 互免：主揪是管理員，且該球友也是管理員 → 視為已付（顯示層判斷，不寫入 hasPaid）
const isMutualExempt = (event: any, p: any, users: any[]): boolean =>
  isUserAdmin(users, event?.host?.id) && isUserAdmin(users, p?.id);

// 共用「已付」判斷：hasPaid === true，或管理員互免
const isPlayerPaid = (event: any, p: any, users: any[]): boolean =>
  p?.hasPaid === true || isMutualExempt(event, p, users);

// 重新報名時必須保留的欄位（付款與打球時段）
const keepPlayerFields = (prev: any) => ({
  hasPaid: prev?.hasPaid ?? false,
  payMethod: prev?.payMethod ?? null,
  walletTxId: prev?.walletTxId ?? null,
  paidAmount: prev?.paidAmount ?? null,
  playHours: prev?.playHours ?? null,
  playRange: prev?.playRange ?? null,
});

type WalletCategory = 'topup' | 'venue' | 'meal' | 'other';
const WALLET_CATEGORY_LABEL: Record<WalletCategory, string> = { topup: '加值儲值金', venue: '球場', meal: '餐費', other: '其他' };
// 加值（＋）預設「加值儲值金」；扣款（－）預設「餐費」；球場只有扣款（－）才有
const WALLET_CATEGORIES_IN: WalletCategory[] = ['topup', 'meal', 'other'];
const WALLET_CATEGORIES_OUT: WalletCategory[] = ['venue', 'meal', 'other'];
const walletDefaultCategory = (direction: 'in' | 'out'): WalletCategory => (direction === 'in' ? 'topup' : 'meal');
const fmtMoney = (n: number) => (n < 0 ? `-$${Math.abs(n)}` : `$${n}`);

// 線條鎖頭：預設上鎖，open 為開鎖
function LockIcon({ open = false, className = '' }: { open?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-label={open ? '公開' : '私人'} className={`inline-block shrink-0 align-[-0.125em] w-[1em] h-[1em] ${className}`}>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d={open ? 'M8 11V7a4 4 0 0 1 7.5-2' : 'M8 11V7a4 4 0 0 1 8 0v4'} />
    </svg>
  );
}

export default function CalendarPage() {
  const router = useRouter();
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [allUsers, setAllUsers] = useState<any[]>([]);

  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [profileTab, setProfileTab] = useState<'wallet' | 'settings' | 'ledger'>('wallet');
  // 金卡：交易紀錄（球友只監聽自己的、管理員監聽全部）
  const [walletTxs, setWalletTxs] = useState<any[]>([]);
  const [walletViewUserId, setWalletViewUserId] = useState(''); // 管理員檢視的球友（空字串＝自己）
  const [walletForm, setWalletForm] = useState<null | { id?: string; userId: string; direction: 'in' | 'out'; date: string; amount: string; category: WalletCategory; note: string }>(null);
  const busyRef = useRef<Set<string>>(new Set()); // 防連點
  const [editAvatar, setEditAvatar] = useState('');
  const [editPaymentInfo, setEditPaymentInfo] = useState('');
  const [editName, setEditName] = useState('');
  // ✨ 1. 新增多天報名狀態
  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);
  const [multiSelectedDates, setMultiSelectedDates] = useState<string[]>([]);
  const [multiSelectCount, setMultiSelectCount] = useState(1);
  const [adminSignupTarget, setAdminSignupTarget] = useState<string>('');
  const [adminSignupCount, setAdminSignupCount] = useState(1);

  // ✨ 2. 多天報名：當天只有一團就加入那團，沒有團進報名池，多團略過（請點日期選團）
  const handleMultiSubmit = async () => {
    if (multiSelectedDates.length === 0) return;
    const skipped: string[] = [];
    const writes: Promise<void>[] = [];
    multiSelectedDates.forEach(dateStr => {
      const teams = getTeams(visibleEvents, dateStr)
        .filter(t => !t.data.isPrivate || (t.data.players || []).some((p: any) => p.id === currentUser.id) || t.data.host?.id === currentUser.id);
      if (teams.length > 1) { skipped.push(dateStr); return; }
      const target = teams[0] || getPool(eventsById, dateStr);
      const players = target.data.players || [];
      const prevRecord = players.find((p: any) => p.id === currentUser.id);
      const updatedPlayers = players.filter((p: any) => p.id !== currentUser.id);
      updatedPlayers.push({ ...currentFullUser, count: multiSelectCount, ...keepPlayerFields(prevRecord) });
      writes.push(commitEvent(target.id, { players: updatedPlayers }));
    });

    await Promise.all(writes);
    const skippedMsg = skipped.length > 0 ? `\n\n以下日期有多個團，未自動報名，請點日期選團：\n${skipped.sort().join('、')}` : '';
    alert(`✅ 成功報名了 ${writes.length} 個場次！${skippedMsg}`);
    setIsMultiSelectMode(false);
    setMultiSelectedDates([]);
    setMultiSelectCount(1);
  };
  
  // ✨ 管理員（任何團）／開團人（自己的私人團）：幫別人報名
  const handleAdminSignup = async (targetUserId: string, count: number) => {
    if (!selectedDateStr || !targetUserId) return;
    const targetUser = allUsers.find(u => u.id === targetUserId);
    if (!targetUser) return;
      // ✨ 加上 || []，確保無論如何 currentPlayers 絕對是個陣列
    const currentPlayers = selectedDayData.players || [];
    const prevRecord = currentPlayers.find((p: any) => p.id === targetUserId);
    const updatedPlayers = currentPlayers.filter((p: any) => p.id !== targetUserId);
    updatedPlayers.push({ ...targetUser, count, ...keepPlayerFields(prevRecord) });
    await commitEvent(activeEventId, { players: updatedPlayers });
    alert(`✅ 已成功幫 ${targetUser.name} 報名！`);
  };

  // ✨ 強制幫別人取消報名
  const handleAdminRemovePlayer = async (eventId: string, playerToRemove: any) => {
    if (!confirm(`確定要移除「${playerToRemove.name}」的報名嗎？`)) return;
    
    const eventData = eventsById[eventId];
    if (!eventData) return;

    // 濾掉這個人，保留其他人
    const updatedPlayers = (eventData.players || []).filter((p: any) => p.id !== playerToRemove.id);
    
    // 更新回資料庫（儲值付款的球友一併退回）
    await commitEvent(eventId, { players: updatedPlayers }, [playerToRemove]);
    alert(`✅ 已成功取消 ${playerToRemove.name} 的報名！`);
  };

  // ✨ 切換帳號與登出
  const handleLogout = () => {
    if (confirm('確定要登出並切換帳號嗎？')) {
      localStorage.removeItem('pickleball_user'); // 刪除記憶
      localStorage.removeItem(ADMIN_PIN_KEY);
      router.push('/'); // 導回首頁
    }
  };

  useEffect(() => {
    const storedUser = localStorage.getItem('pickleball_user');
    if (storedUser) setCurrentUser(JSON.parse(storedUser));
    else router.replace('/'); // 一律要登入
  }, [router]);

  const todayObj = new Date();
  todayObj.setHours(0, 0, 0, 0); 
  
  const [viewYear, setViewYear] = useState(todayObj.getFullYear());
  const [viewMonth, setViewMonth] = useState(todayObj.getMonth());
  const [selectedDateStr, setSelectedDateStr] = useState<string | null>(null);
  const [eventsById, setEventsById] = useState<EventMap>({});
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null); // 團 ID、'pool' 或 null（預設）
  const [isEditingHost, setIsEditingHost] = useState(false); // false＝開新團
  const [hostIsPrivate, setHostIsPrivate] = useState(false);
  
  const [venues, setVenues] = useState<any[]>([]);
  const [expandedVenueId, setExpandedVenueId] = useState<string | null>(null);

  const [isSettingHost, setIsSettingHost] = useState(false);
  const [hostVenue, setHostVenue] = useState('');
  const [hostCourtsInfo, setHostCourtsInfo] = useState<{name: string, start: number, end: number}[]>([]);
  const [hostNote, setHostNote] = useState(''); // ✨ 每日揪團的專屬備註
  const [hostPrice, setHostPrice] = useState(0); // 系統依預設費率試算
  const [manualPrice, setManualPrice] = useState<number | null>(null); // 主揪手動改價（null＝用試算）
  const [hostMode, setHostMode] = useState<EventType>('rental');
  const [dropInPriceInput, setDropInPriceInput] = useState('');
  const [dropInStart, setDropInStart] = useState('19:00');
  const [dropInEnd, setDropInEnd] = useState('21:00');

  const getCalendarGrid = () => {
    const firstDay = new Date(viewYear, viewMonth, 1);
    const startDayOfWeek = (firstDay.getDay() + 6) % 7; // 週一為每週第一天，週日排最右
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const daysInPrevMonth = new Date(viewYear, viewMonth, 0).getDate();
    const grid = [];
    for (let i = startDayOfWeek - 1; i >= 0; i--) grid.push({ dateObj: new Date(viewYear, viewMonth - 1, daysInPrevMonth - i), isCurrentMonth: false });
    for (let i = 1; i <= daysInMonth; i++) grid.push({ dateObj: new Date(viewYear, viewMonth, i), isCurrentMonth: true });
    const totalCells = Math.ceil(grid.length / 7) * 7;
    const remainingCells = totalCells - grid.length;
    for (let i = 1; i <= remainingCells; i++) grid.push({ dateObj: new Date(viewYear, viewMonth + 1, i), isCurrentMonth: false });
    return grid;
  };
  const calendarGrid = getCalendarGrid();

  const handlePrevMonth = () => { if (viewMonth === 0) { setViewMonth(11); setViewYear(viewYear - 1); } else { setViewMonth(viewMonth - 1); } };
  const handleNextMonth = () => { if (viewMonth === 11) { setViewMonth(0); setViewYear(viewYear + 1); } else { setViewMonth(viewMonth + 1); } };
  useEffect(() => {
    const unsubEvents = onSnapshot(collection(db, 'events'), (snapshot) => {
      const newData: EventMap = {};
      snapshot.forEach(doc => { newData[doc.id] = doc.data(); });
      setEventsById(newData);
    });
    const unsubVenues = onSnapshot(collection(db, 'venues'), (snapshot) => {
      const loadedVenues: any[] = [];
      snapshot.forEach((doc) => {
        loadedVenues.push({ id: doc.id, ...doc.data() });
      });
      
      // ✨ 加上這行：讓前台日曆跟後台一樣，依照 order 數字來排隊
      loadedVenues.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      
      setVenues(loadedVenues);
    });
    const unsubUsers = onSnapshot(collection(db, 'users'), (snapshot) => {
      const loadedUsers: any[] = [];
      snapshot.forEach(doc => loadedUsers.push({ id: doc.id, ...doc.data() }));
      setAllUsers(loadedUsers);
    });

    return () => { unsubEvents(); unsubVenues(); unsubUsers(); };
  }, [hostVenue]);

  // 金卡交易：管理員監聽全部，球友只監聽自己的
  const meId: string | null = currentUser?.id ?? null;
  const meIsAdmin = allUsers.find(u => u.id === meId)?.isAdmin === true;
  useEffect(() => {
    if (!meId) return;
    const src = meIsAdmin
      ? collection(db, 'walletTransactions')
      : query(collection(db, 'walletTransactions'), where('userId', '==', meId));
    const unsub = onSnapshot(src, (snapshot) => {
      const list: any[] = [];
      snapshot.forEach(d => list.push({ id: d.id, ...d.data() }));
      setWalletTxs(list);
    }, () => setWalletTxs([]));
    return () => unsub();
  }, [meId, meIsAdmin]);

  // 管理員的舊登入紀錄沒通過 PIN：回首頁重新登入
  useEffect(() => {
    if (!meId || !meIsAdmin || localStorage.getItem(ADMIN_PIN_KEY) === meId) return;
    localStorage.removeItem('pickleball_user');
    router.replace('/');
  }, [meId, meIsAdmin, router]);

  // ✨ 精準計價引擎：支援跨夜加總
  useEffect(() => {
    const venue = venues.find(v => v.id === hostVenue);
    const courts = hostCourtsInfo || [];
    if (venue && selectedDateStr && courts.length > 0) {
      const total = Object.values(computeHourCosts(venue, selectedDateStr, courts)).reduce((sum, v) => sum + v, 0);
      setHostPrice(total);
    } else {
      setHostPrice(0);
    }
  }, [hostVenue, hostCourtsInfo, venues, selectedDateStr]);

  if (!currentUser) return <div className="min-h-screen bg-gray-50 flex items-center justify-center text-gray-400">載入中...</div>;

  const currentFullUser = allUsers.find(u => u.id === currentUser.id) || currentUser;

  // 管理員：users 文件上 isAdmin === true（星花、威廷），不再依頭像判斷
  const isAdmin = currentFullUser?.isAdmin === true;

  // 畫面上的一切（月曆、人數、對帳單）只用看得到的團，私人團不外洩
  const visibleEvents: EventMap = Object.fromEntries(
    Object.entries(eventsById).filter(([, data]) => canSeeEvent(data, currentUser.id, isAdmin))
  );
  const dayTeams = selectedDateStr ? getTeams(visibleEvents, selectedDateStr) : [];
  const dayPool = getPool(eventsById, selectedDateStr || '');
  const defaultTeam = dayTeams.find(t => (t.data.players || []).some((p: any) => p.id === currentUser.id)) || dayTeams[0];
  const activeTeam = selectedEventId === 'pool' ? undefined : dayTeams.find(t => t.id === selectedEventId) || defaultTeam;
  const activeEventId = activeTeam?.id || dayPool.id;
  const selectedDayData: any = activeTeam?.data || dayPool.data;
  const selectedEventType = getEventType(selectedDayData);
  const isDropInSelected = Boolean(selectedDayData.isBooked) && selectedEventType === 'dropIn';
  const isHostSelected = Boolean(selectedDayData.isBooked) && selectedDayData.host?.id === currentUser.id;
  const isPrivateSelected = Boolean(selectedDayData.isBooked && selectedDayData.isPrivate);
  const canManageLock = Boolean(selectedDayData.isBooked) && (isAdmin || isHostSelected);
  const canManageMembers = isAdmin || (isHostSelected && isPrivateSelected);
  const isCreatingTeam = isSettingHost && !isEditingHost;
  const hasSignedUpSelected = (selectedDayData.players || []).some((user: any) => user.id === currentUser.id);
  const isPastSelected = selectedDateStr ? new Date(selectedDateStr) < todayObj : false;
  const hostVenueData = venues.find(v => v.id === hostVenue);
  const isDropInVenueForm = getVenueType(hostVenueData) === 'dropIn';
  const hostSessions = isDropInVenueForm && selectedDateStr ? getSessionsForDate(hostVenueData, selectedDateStr) : [];
  // 臨打球場不顯示場地勾選；舊的包場團（球場後來改成臨打）編輯時仍照包場顯示
  const hideCourtPicker = isDropInVenueForm && hostMode === 'dropIn';
  const selectedTotalPlayers = (selectedDayData.players || []).reduce((sum: number, p: any) => sum + (p.count || 1), 0);
  const myRecord = (selectedDayData.players || []).find((p: any) => p.id === currentUser.id);
  const myCount = myRecord ? (myRecord.count || 1) : 0;
  
  const selectedDateObj = selectedDateStr ? new Date(selectedDateStr) : new Date();
  const weekDays = ['日', '一', '二', '三', '四', '五', '六'];
  const timeOptions = Array.from({length: 24}, (_, i) => i); // 開始時間：0~23
  const endTimeOptions = Array.from({length: 24}, (_, i) => i + 1); // 結束時間：1~24（24 排最後）

  // ---------- 金卡（儲值）----------
  const getWalletBalance = (userId: string) =>
    (walletTxs || []).reduce((sum: number, t: any) => (t.userId === userId ? sum + (Number(t.amount) || 0) : sum), 0);

  // 同時寫入退回交易與團資料（writeBatch，避免只成功一半）
  // 團用 update：團若剛被刪除就失敗，不會寫出殘缺文件；報名池不存在時才建立
  const commitEvent = async (eventId: string, eventFields: any, refundFor: any[] = []) => {
    const event = eventsById[eventId];
    const date = getEventDate(eventId, event) || selectedDateStr || '';
    const batch = writeBatch(db);
    (refundFor || []).forEach((p: any) => {
      const original = (walletTxs || []).find((t: any) => t.id === p?.walletTxId);
      const r = buildRefund(eventId, date, p, currentUser.id, Number(original?.amount) || 0);
      if (r) batch.set(doc(db, 'walletTransactions', r.id), r.data);
    });
    if (event?.isBooked) batch.update(doc(db, 'events', eventId), eventFields);
    else batch.set(doc(db, 'events', eventId), { date, ...eventFields }, { merge: true });
    await batch.commit();
  };

  const handleSignup = async (count: number) => {
    if (!selectedDateStr) return;
    const updatedPlayers = (selectedDayData.players || []).filter((p: any) => p.id !== currentUser.id);
    const prevRecord = (selectedDayData.players || []).find((p: any) => p.id === currentUser.id);
    updatedPlayers.push({ ...currentFullUser, count, ...keepPlayerFields(prevRecord) });
    await commitEvent(activeEventId, { players: updatedPlayers });
  };

  const handleCancel = async () => {
    if (!selectedDateStr) return;
    const prevRecord = (selectedDayData.players || []).find((p: any) => p.id === currentUser.id);
    const updatedPlayers = (selectedDayData.players || []).filter((p: any) => p.id !== currentUser.id);
    if (isPrivateSelected) {
      // 私人團：沒人報名也保留（要解散請用「取消訂場」）
      if (!isAdmin && !isHostSelected && !confirm('這是私人團，取消後你就看不到這一團了。確定嗎？')) return;
    } else if (selectedDayData.isBooked && updatedPlayers.length === 0) {
      if (!confirm('你是最後一位，取消後這一團會解散。確定嗎？')) return;
      // 退款與刪除同一個 batch
      await releaseTeam({ ...eventsById }, activeEventId, currentUser.id, []);
      return;
    }
    await commitEvent(activeEventId, { players: updatedPlayers }, [prevRecord]);
  };

  const handleMinus = () => { if (myCount <= 1) handleCancel(); else handleSignup(myCount - 1); };
  const handlePlus = () => { handleSignup(myCount + 1); };

  // 切換付款：另付／核銷 → payMethod 'other'；切回未付時，儲值付款的自動退回
  const handleTogglePayment = async (eventId: string, playerId: string, currentPaidStatus: boolean) => {
    const event = eventsById[eventId];
    if (!event) return;
    const target = (event.players || []).find((p: any) => p.id === playerId);
    if (!target) return;
    const key = `${eventId}_${playerId}`;
    if (busyRef.current.has(key)) return;
    busyRef.current.add(key);
    try {
      let refundFor: any[] = [];
      let updatedPlayers;
      if (currentPaidStatus) {
        const refund = buildRefund(eventId, getEventDate(eventId, event), target, currentUser.id);
        if (refund && !confirm(`此筆為儲值扣除，切回未付會退回 $${refund.data.amount} 到金卡。確定嗎？`)) return;
        if (refund) refundFor = [target];
        updatedPlayers = (event.players || []).map((p: any) => p.id === playerId ? stripPayment(p) : p);
      } else {
        updatedPlayers = (event.players || []).map((p: any) =>
          p.id === playerId ? { ...p, hasPaid: true, payMethod: 'other' } : p
        );
      }
      await commitEvent(eventId, { players: updatedPlayers }, refundFor);
    } finally {
      busyRef.current.delete(key);
    }
  };

  // 儲值扣除：只限包場、主揪是管理員、該球友不是互免的管理員；餘額不足仍可扣（可變負數）
  const handleWalletPay = async (eventId: string, playerId: string) => {
    const event = eventsById[eventId];
    if (!event) return;
    if (getEventType(event) !== 'rental' || !isUserAdmin(allUsers, event.host?.id)) return alert('主揪非管理員，無法使用儲值');
    const target = (event.players || []).find((p: any) => p.id === playerId);
    if (!target || isPlayerPaid(event, target, allUsers)) return;
    const dateStr = getEventDate(eventId, event);
    const key = `${eventId}_${playerId}`;
    if (busyRef.current.has(key)) return;
    const amount = getFeeInfo(event).getPlayerFee(target);
    if (!(amount > 0)) return alert('此球友應繳金額為 0，無須扣款。');
    const balance = getWalletBalance(playerId);
    if (!confirm(`儲值扣除\n\n球友：${target.name}\n本次扣款：$${amount}\n目前餘額：${fmtMoney(balance)}\n扣款後餘額：${fmtMoney(balance - amount)}`)) return;
    busyRef.current.add(key);
    try {
      // 同一場同一人可能多次扣款與退回：第 n 次扣款用不同文件 ID；連點則因 n 相同而只寫一筆
      const n = (walletTxs || []).filter((t: any) => t.userId === playerId && (t.eventId || t.eventDate) === eventId && Number(t.amount) < 0).length;
      const txId = n === 0 ? `${eventId}_${playerId}` : `${eventId}_${playerId}_${n}`;
      const updatedPlayers = (event.players || []).map((p: any) =>
        p.id === playerId ? { ...p, hasPaid: true, payMethod: 'wallet', walletTxId: txId, paidAmount: amount } : p
      );
      const batch = writeBatch(db);
      batch.set(doc(db, 'walletTransactions', txId), {
        userId: playerId, date: formatDate(new Date()), amount: -amount, category: 'venue' as WalletCategory,
        note: `折抵 ${dateStr} 球場費`, eventId, eventDate: dateStr, createdBy: currentUser.id, createdAt: Date.now(),
      });
      batch.update(doc(db, 'events', eventId), { players: updatedPlayers });
      await batch.commit();
    } finally {
      busyRef.current.delete(key);
    }
  };

  const openWalletForm = (direction: 'in' | 'out', userId: string) => {
    setWalletForm({ userId, direction, date: formatDate(new Date()), amount: '', category: walletDefaultCategory(direction), note: '' });
  };

  const handleSaveWalletForm = async () => {
    if (!walletForm) return;
    const raw = walletForm.amount.trim();
    const n = Number(raw);
    if (raw === '' || !Number.isInteger(n) || n <= 0) return alert('金額須為大於 0 的整數！');
    if (!walletForm.date) return alert('請選擇日期！');
    if (!isAdmin && walletForm.userId !== currentUser.id) return;
    const signed = walletForm.direction === 'in' ? n : -n;
    const note = typeof walletForm.note === 'string' ? walletForm.note.trim() : '';
    if (walletForm.id) {
      await updateDoc(doc(db, 'walletTransactions', walletForm.id), { date: walletForm.date, amount: signed, category: walletForm.category, note });
    } else {
      await setDoc(doc(collection(db, 'walletTransactions')), {
        userId: walletForm.userId, date: walletForm.date, amount: signed, category: walletForm.category,
        note, createdBy: currentUser.id, createdAt: Date.now(),
      });
    }
    setWalletForm(null);
  };

  // 自動產生的場地費交易（有 eventDate）不能編輯／刪除給球友；管理員可編輯但任何人都不能手動刪
  const canEditTx = (t: any) => isAdmin || (t.createdBy === currentUser.id && t.eventDate == null);
  const canDeleteTx = (t: any) => t.eventDate == null && (isAdmin || t.createdBy === currentUser.id);

  const handleEditWalletTx = (t: any) => {
    const amt = Number(t.amount) || 0;
    setWalletForm({
      id: t.id, userId: t.userId, direction: amt >= 0 ? 'in' : 'out', date: typeof t.date === 'string' ? t.date : formatDate(new Date()),
      amount: String(Math.abs(amt)), category: (['topup', 'venue', 'meal', 'other'].includes(t.category) ? t.category : 'other') as WalletCategory,
      note: typeof t.note === 'string' ? t.note : '',
    });
  };

  const handleDeleteWalletTx = async (t: any) => {
    if (!canDeleteTx(t)) return;
    if (!confirm('確定要刪除這筆交易嗎？')) return;
    await deleteDoc(doc(db, 'walletTransactions', t.id));
  };

  const handleChangePlayRange = async (eventId: string, playerId: string, range: { start: number; end: number } | null) => {
    const event = eventsById[eventId];
    if (!event) return;
    const updatedPlayers = (event.players || []).map((p: any) =>
      p.id === playerId ? { ...p, playRange: range, playHours: null } : p
    );
    await commitEvent(eventId, { players: updatedPlayers });
  };

  const handleCourtToggle = (courtName: string) => {
    setHostCourtsInfo(prev => {
      const exists = prev.find(c => c.name === courtName);
      if (exists) return prev.filter(c => c.name !== courtName);
      return [...prev, { name: courtName, start: 14, end: 16 }].sort((a, b) => a.name.localeCompare(b.name));
    });
  };

  const handleCourtTimeChange = (courtName: string, field: 'start' | 'end', value: number) => {
    setHostCourtsInfo(prev => prev.map(c => {
      if (c.name === courtName) {
        const newCourt = { ...c, [field]: value };
        // 💡 如果他不小心把開始跟結束選成同一個時間，自動幫他往後延 1 小時（開始 23 時結束為 24）
        if (newCourt.start === newCourt.end) {
          newCourt.end = newCourt.start + 1;
        }
        return newCourt;
      }
      return c;
    }));
  };

  const handleBecomeHost = async () => {
    if (!selectedDateStr) return;
    const selectedVenueData = venues.find(v => v.id === hostVenue);
    const noteValue = typeof hostNote === 'string' ? hostNote.trim() : '';
    let fields: any;

    if (hostMode === 'dropIn') {
      if (!selectedVenueData) return alert('請先選擇球場！');
      if (!dropInStart || !dropInEnd) return alert('請選擇臨打時段！');
      const price = Number(dropInPriceInput);
      if (dropInPriceInput.trim() === '' || !Number.isFinite(price) || price < 0) return alert('請輸入每人單價！');
      if (dropInStart === dropInEnd) return alert('開始與結束時間不能相同！');
      fields = {
        eventType: 'dropIn',
        dropInPrice: Math.round(price),
        dropInStart,
        dropInEnd,
        timeInfo: null,
        hostCourtsInfo: [],
        totalPrice: 0,
        hourCosts: null,
      };
    } else {
      if (hostCourtsInfo.length === 0) return alert('請至少選擇一個場地！');
      if (!selectedVenueData) return alert('請先選擇球場！');
      const overall = getOverallRange({ hostCourtsInfo });
      const minStart = overall ? overall.s : hostCourtsInfo[0].start;
      const maxEndNorm = overall ? overall.e : hostCourtsInfo[0].end;
      // timeInfo.end 跨夜時存為隔天的小時數（22-26 → 22-2）；剛好到午夜存 24
      const maxEnd = maxEndNorm > 24 ? maxEndNorm - 24 : maxEndNorm;
      fields = {
        eventType: 'rental',
        timeInfo: { start: minStart, end: maxEnd, hours: maxEndNorm - minStart },
        hostCourtsInfo: hostCourtsInfo,
        totalPrice: manualPrice ?? hostPrice,
        hourCosts: computeHourCosts(selectedVenueData, selectedDateStr, hostCourtsInfo),
        dropInPrice: null,
        dropInStart: null,
        dropInEnd: null,
      };
    }
    fields = { ...fields, date: selectedDateStr, isBooked: true, isPrivate: hostIsPrivate, venue: selectedVenueData, hostNote: noteValue };

    if (isEditingHost) {
      if (!isHostSelected) return alert('這一團已不存在或你不是開團人');
      await updateDoc(doc(db, 'events', activeEventId), fields);
    } else {
      const teamRef = doc(collection(db, 'events'));
      // 當天第一個公開團接收報名池的人；之後的團與私人團從零開始
      const absorb = !hostIsPrivate
        && !getTeams(eventsById, selectedDateStr).some(t => !t.data.isPrivate)
        && (dayPool.data.players || []).length > 0;
      const batch = writeBatch(db);
      batch.set(teamRef, { ...fields, host: currentFullUser, players: absorb ? dayPool.data.players : [] });
      if (absorb) batch.delete(doc(db, 'events', dayPool.id));
      await batch.commit();
      setSelectedEventId(teamRef.id);
    }
    setIsSettingHost(false);
  };

  const applySession = (session: DropInSession) => {
    setDropInStart(session.start);
    setDropInEnd(session.end);
    setDropInPriceInput(String(session.price ?? 0));
  };

  // 選球場：臨打球場帶入當天的固定時段（只有一場自動選好，多場讓主揪點選）
  const applyVenue = (venueId: string) => {
    const venue = venues.find(v => v.id === venueId);
    const isDropInVenue = getVenueType(venue) === 'dropIn';
    const sessions = isDropInVenue ? getSessionsForDate(venue, selectedDateStr || '') : [];
    setHostVenue(venueId);
    setHostCourtsInfo([]);
    setHostMode(isDropInVenue ? 'dropIn' : 'rental');
    if (sessions.length === 1) return applySession(sessions[0]);
    setDropInPriceInput('');
    setDropInStart(sessions.length > 1 ? '' : '19:00');
    setDropInEnd(sessions.length > 1 ? '' : '21:00');
  };

  // 開新團：重設表單，依球場類型決定包場或臨打
  const openNewHost = () => {
    setIsEditingHost(false);
    setHostIsPrivate(false);
    setHostNote('');
    setManualPrice(null);
    applyVenue(venues.some(v => v.id === hostVenue) ? hostVenue : venues[0]?.id || '');
    setIsSettingHost(true);
  };

  const openEditHost = () => {
    setIsEditingHost(true);
    setHostIsPrivate(Boolean(selectedDayData.isPrivate));
    setHostNote(typeof selectedDayData.hostNote === 'string' ? selectedDayData.hostNote : '');
    // 已存的總額和預設費率試算不同＝主揪改過價，編輯時要保留
    const savedCosts = selectedDayData.hourCosts
      || computeHourCosts(selectedDayData.venue, selectedDateStr || '', selectedDayData.hostCourtsInfo || []);
    const baseline = Object.values(savedCosts).reduce((sum: number, v: any) => sum + (Number(v) || 0), 0);
    const saved = Number(selectedDayData.totalPrice) || 0;
    setManualPrice(saved > 0 && saved !== baseline ? saved : null);
    setHostVenue(selectedDayData.venue?.id || venues[0]?.id || '');
    if (getEventType(selectedDayData) === 'dropIn') {
      setHostMode('dropIn');
      setHostCourtsInfo([]);
      setDropInPriceInput(selectedDayData.dropInPrice != null ? String(selectedDayData.dropInPrice) : '');
      setDropInStart(typeof selectedDayData.dropInStart === 'string' ? selectedDayData.dropInStart : '19:00');
      setDropInEnd(typeof selectedDayData.dropInEnd === 'string' ? selectedDayData.dropInEnd : '21:00');
      setIsSettingHost(true);
      return;
    }
    setHostMode('rental');
    // 舊資料結束時間為 0 時改成 24，才對得上 1~24 的結束時間下拉
    const fixEnd = (n: number) => (n === 0 ? 24 : n);
    if (Array.isArray(selectedDayData.hostCourtsInfo)) setHostCourtsInfo(selectedDayData.hostCourtsInfo.map((c: any) => ({ ...c, end: fixEnd(Number(c.end)) })));
    else setHostCourtsInfo((selectedDayData.selectedCourts || []).map((c: string) => ({ name: c, start: selectedDayData.timeInfo?.start ?? 14, end: fixEnd(Number(selectedDayData.timeInfo?.end ?? 16)) })));
    setIsSettingHost(true);
  };

  const handleCancelHost = async () => {
    if (!selectedDateStr || !isHostSelected) return;
    const msg = isPrivateSelected
      ? '確定要取消訂場嗎？這個私人團與名單會直接刪除。'
      : '確定要取消訂場嗎？已報名的球友會回到當天的報名池。';
    if (!confirm(msg)) return;
    // 儲值付款的球友一併退款
    await releaseTeam({ ...eventsById }, activeEventId, currentUser.id);
    setSelectedEventId(null);
    setIsSettingHost(false);
  };

  const handleToggleLock = async () => {
    if (!canManageLock) return;
    const next = !selectedDayData.isPrivate;
    if (!confirm(next ? '改為私人團？只有管理員、開團人、報名者看得到。' : '改為公開團？所有人都看得到這一團與名單。')) return;
    await updateDoc(doc(db, 'events', activeEventId), { isPrivate: next });
  };

  const openProfile = () => {
    setEditName(currentFullUser.name);
    setEditAvatar(currentFullUser.avatar);
    setEditPaymentInfo(currentFullUser.paymentInfo || '');
    setProfileTab('wallet');
    setWalletViewUserId('');
    setWalletForm(null);
    setIsProfileOpen(true);
  };

  const handleSaveProfile = async () => {
    if (!editName.trim()) return alert('暱稱不能為空！');
    if (!editAvatar) return alert('請選擇一個頭像！');

    const newName = editName.trim();
    const userRef = doc(db, 'users', currentUser.id);
    await setDoc(userRef, { name: newName, avatar: editAvatar, paymentInfo: editPaymentInfo }, { merge: true });
    
    // 更新本地端資料
    const updatedUser = { ...currentUser, name: newName, avatar: editAvatar, paymentInfo: editPaymentInfo };
    setCurrentUser(updatedUser);
    localStorage.setItem('pickleball_user', JSON.stringify(updatedUser));

    // 💡 自動清道夫：連帶更新「未來日曆」上的名字與頭像
    const eventsSnapshot = await getDocs(collection(db, 'events'));
    const todayObj = new Date();
    todayObj.setHours(0, 0, 0, 0);

    const updatePromises: Promise<void>[] = [];
    eventsSnapshot.forEach((eventDoc) => {
      const eventDateObj = new Date(getEventDate(eventDoc.id, eventDoc.data()));
      if (eventDateObj >= todayObj) {
        const eventData = eventDoc.data();
        let needsUpdate = false;
        let newPlayers = eventData.players || [];
        let newHost = eventData.host;

        if (newHost?.id === currentUser.id) {
          newHost = { ...newHost, name: newName, avatar: editAvatar, paymentInfo: editPaymentInfo };
          needsUpdate = true;
        }
        if (newPlayers.some((p: any) => p.id === currentUser.id)) {
          newPlayers = newPlayers.map((p: any) => p.id === currentUser.id ? { ...p, name: newName, avatar: editAvatar } : p);
          needsUpdate = true;
        }
        // ✨ 替換成這段：過濾掉 undefined，保證 Firebase 開心
        if (needsUpdate) {
          const updatePayload: any = { players: newPlayers };
          // 只有在 newHost 真的有東西的時候，才把它加進去更新清單
          if (newHost !== undefined) {
            updatePayload.host = newHost;
          }
          updatePromises.push(updateDoc(doc(db, 'events', eventDoc.id), updatePayload));
        }
      }
    });

    await Promise.all(updatePromises);
    alert('儲存成功！你的暱稱與資料已全面更新！');
  };

  const jumpToDate = (dateStr: string, eventId: string) => {
    const dateObj = new Date(dateStr);
    setViewYear(dateObj.getFullYear());
    setViewMonth(dateObj.getMonth());
    setSelectedDateStr(dateStr);
    setSelectedEventId(eventId);
    setIsSettingHost(false);
    setIsProfileOpen(false);
  };

  const usedAvatars = allUsers.map(u => u.avatar).filter(a => a !== currentFullUser.avatar);
  const availableAvatars = ANIMAL_OPTIONS.filter(a => !usedAvatars.includes(a));

  const myHostedTeams = Object.entries(visibleEvents)
    .map(([id, event]) => ({ id, event, date: getEventDate(id, event) }))
    .filter(t => t.date && t.event.isBooked && getEventType(t.event) === 'rental' && t.event.host?.id === currentUser.id)
    .sort((a, b) => a.date.localeCompare(b.date) || getStartMinutes(a.event) - getStartMinutes(b.event));

  const ongoingLedgers: any[] = [];
  const completedLedgers: any[] = [];

  myHostedTeams.forEach(({ id, date, event }) => {
    const totalPlayersCount = (event.players || []).reduce((sum: number, p: any) => sum + (p.count || 1), 0);
    const feeInfo = getFeeInfo(event);
    const pricePerPerson = feeInfo.fullFee;

    const paidPlayers = (event.players || []).filter((p: any) => isPlayerPaid(event, p, allUsers) || p.id === currentUser.id);
    const otherPlayers = (event.players || []).filter((p: any) => p.id !== currentUser.id);
    
    const totalCollected = paidPlayers.reduce((sum: number, p: any) => sum + feeInfo.getPlayerFee(p), 0);
    const isCompleted = otherPlayers.length > 0 && otherPlayers.every((p: any) => isPlayerPaid(event, p, allUsers));

    const ledgerItem = { id, date, event, totalPlayersCount, pricePerPerson, feeInfo, totalCollected, otherPlayers, isCompleted };
    if (isCompleted) completedLedgers.push(ledgerItem);
    else ongoingLedgers.push(ledgerItem);
  });

  // 場地課表的輔助函式
  // 費率分組：相同費率的場地合併為同一組
  const getPricingGroups = (venue: any) => {
    const defWeek = normalizeDayPricing(venue.weekdayPricing);
    const defSat = normalizeDayPricing(venue.saturdayPricing || venue.weekendPricing);
    const defSun = normalizeDayPricing(venue.sundayPricing || venue.weekendPricing);
    const rawCourts = Array.isArray(venue.courts) ? venue.courts : Object.values(venue.courts || {});
    const courtNames: string[] = rawCourts
      .map((c: any) => (typeof c === 'string' ? c : c?.name))
      .filter((n: any) => typeof n === 'string' && n.trim() !== '');
    const groups: { names: string[]; key: string; wDay: HourPricing[]; sat: HourPricing[]; sun: HourPricing[] }[] = [];
    const list = courtNames.length > 0 ? courtNames : [''];
    list.forEach(name => {
      const o = name ? venue.courtPricing?.[name] : null;
      const wDay = o?.weekdayPricing ? normalizeDayPricing(o.weekdayPricing) : defWeek;
      const sat = o?.saturdayPricing ? normalizeDayPricing(o.saturdayPricing) : defSat;
      const sun = o?.sundayPricing ? normalizeDayPricing(o.sundayPricing) : defSun;
      const key = JSON.stringify([wDay, sat, sun]);
      const found = groups.find(g => g.key === key);
      if (found) { if (name) found.names.push(name); }
      else groups.push({ names: name ? [name] : [], key, wDay, sat, sun });
    });
    return groups;
  };

  const getSummaryBlocks = (venue: any) => {
    const groups = getPricingGroups(venue);
    const blocks: any[] = []; let currentBlock: any = null;
    for (let i = 0; i < 24; i++) {
      const cells = {
        wDay: groups.map(g => g.wDay[i]),
        sat: groups.map(g => g.sat[i]),
        sun: groups.map(g => g.sun[i]),
      };
      const hash = JSON.stringify(cells);
      if (currentBlock && currentBlock.hash === hash) currentBlock.end = i + 1;
      else { if (currentBlock) blocks.push(currentBlock); currentBlock = { start: i, end: i + 1, hash, ...cells }; }
    }
    if (currentBlock) blocks.push(currentBlock);
    return blocks.filter(b => [...b.wDay, ...b.sat, ...b.sun].some((c: HourPricing) => c.isOpen));
  };

  // 單一格子文字：價格相同顯示單價，不同以 / 並列，未開放顯示 -
  const formatCell = (cells: HourPricing[]) => {
    const texts = cells.map(c => (c.isOpen ? `$${c.price}` : '-'));
    if (texts.every(t => t === texts[0])) return texts[0] === '-' ? '❌' : texts[0];
    return texts.join('/');
  };
  const getCellClass = (cells: HourPricing[], min: number, max: number) => {
    const open = cells.filter(c => c.isOpen);
    if (open.length === 0) return 'text-gray-300';
    return getHeatmapClass(true, Math.min(...open.map(c => c.price)), min, max);
  };

  const getPriceExtremes = (venue: any) => {
    const prices: number[] = [];
    getPricingGroups(venue).forEach(g => [g.wDay, g.sat, g.sun].forEach(arr => arr.forEach(h => { if (h.isOpen && h.price > 0) prices.push(h.price); })));
    if (prices.length === 0) return { min: 0, max: 0 };
    return { min: Math.min(...prices), max: Math.max(...prices) };
  };

  const getHeatmapClass = (isOpen: boolean, price: number, min: number, max: number) => {
    if (!isOpen) return 'text-gray-300';
    if (min === max) return 'text-gray-700 font-bold';
    if (price === max) return 'bg-rose-50 text-rose-600 font-bold';
    if (price === min) return 'bg-emerald-50 text-emerald-600 font-bold';
    return 'text-gray-700 font-bold';
  };
  // --- ✨ 新增：剪貼簿與罐頭訊息產生器 ---
  const handleCopyText = (text: string) => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(() => alert('📋 已成功複製到剪貼簿！'))
        .catch(() => alert('複製失敗，請確認瀏覽器權限。'));
    } else {
      alert('您的瀏覽器不支援一鍵複製，請手動圈選複製。');
    }
  };

  const getReminderMsg = (dateStr: string, event: any) => {
    // 1. 日期
    const dateObj = new Date(dateStr);
    const dayNames = ['日', '一', '二', '三', '四', '五', '六'];
    const displayDate = `${dateStr} (${dayNames[dateObj.getDay()]})`;

    // 2. 統整時間
    const isDropIn = getEventType(event) === 'dropIn';
    let timeStr = '未指定';
    if (isDropIn) {
      if (typeof event.dropInStart === 'string' && typeof event.dropInEnd === 'string') {
        timeStr = `${fmtClock(event.dropInStart)} - ${fmtClock(event.dropInEnd, true)}`;
      }
    } else {
      // 用 normCourtRange 正規化後再取最早開始／最晚結束（避免跨夜場地被漏算）
      const overall = getOverallRange({ hostCourtsInfo: event.hostCourtsInfo });
      if (overall) timeStr = `${fmtHour(overall.s)}:00 - ${fmtHour(overall.e)}:00`;
    }

    // 3. 名單
    const players = (event.players || []).map((p:any) => `${p.name}${p.count > 1 ? `(+${p.count})` : ''}`).join(', ');
    const totalPlayers = (event.players || []).reduce((sum:number, p:any) => sum + (p.count || 1), 0);
    const playersInfo = `${players} (共 ${totalPlayers} 人)`;

    // 💡 關鍵升級：直接比對全域的 venues 陣列，抓取「最新」的場地資訊，突破快照限制！
    const liveVenue = venues.find((v: any) => v.id === event.venue?.id) || event.venue;

    // 4. 地點名稱與場地 (改用 liveVenue)
    const venueName = liveVenue?.name || '未指定地點';
    const courts = isDropIn
      ? '臨打團'
      : (event.hostCourtsInfo || []).map((c:any) => {
          const r = normCourtRange(c);
          return r ? `${c.name}(${fmtHour(r.s)}:00-${fmtHour(r.e)}:00)` : `${c.name}`;
        }).join(', ');
    const dropInPriceLine = isDropIn && event.dropInPrice != null ? `\n💵 每人 $${Number(event.dropInPrice) || 0}（現場自付）` : '';

    // 5. 停車備註 (改用 liveVenue)
    const parkingInfo = liveVenue?.parkingNote ? `\n🚗 停車：${liveVenue.parkingNote}` : '';

    // 6. 主揪備註 (你剛剛漏掉的教練課/新手友善備註，補在這裡)
    const hostNoteStr = event.hostNote ? `\n📝 備註：${event.hostNote}` : '';
    const dropInNoteStr = isDropIn ? '\n📝 備註：臨打團請自行點連結報名' : '';

    // 7. 系統與地圖連結
    const appUrl = 'https://pickleball-4295.vercel.app/calendar'; 
    const mapLink = liveVenue?.name 
      ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(liveVenue.name)}`
      : '無地圖連結';

    // ✨ 最終輸出：地點、場地、停車、主揪備註一次到位
    return `📢 【打球提醒】\n📅 日期：${displayDate} ${timeStr}\n👥 名單：${playersInfo}\n📍 地點：${venueName} ${isDropIn ? '🏓' : '🎾'} ${courts}${dropInPriceLine}${parkingInfo}${hostNoteStr}${dropInNoteStr}\n\n🗺️ 地圖導航：${mapLink}\n🔗 系統連結：${appUrl}`;
  };

  const getPaymentMsg = (dateStr: string, event: any) => {
    const feeInfo = getFeeInfo(event);
    const fmtPlayer = (p:any) => `${p.name}${p.count > 1 ? `(+${p.count})` : ''} $${feeInfo.getPlayerFee(p)}`;
    // 互免的管理員不出現在催款名單
    const allPlayers: any[] = (event.players || []).filter((p: any) => !isMutualExempt(event, p, allUsers));
    const fullList = allPlayers.filter((p:any) => feeInfo.isFull(p));
    const partLabels = Array.from(new Set(allPlayers.filter((p:any) => !feeInfo.isFull(p)).map((p:any) => fmtRange(feeInfo.getRange(p)))));
    const playerLines: string[] = [];
    if (fullList.length > 0) playerLines.push(`全程：${fullList.map(fmtPlayer).join(', ')}`);
    partLabels.forEach(label => {
      playerLines.push(`${label}：${allPlayers.filter((p:any) => !feeInfo.isFull(p) && fmtRange(feeInfo.getRange(p)) === label).map(fmtPlayer).join(', ')}`);
    });
    const players = playerLines.join('\n');
    const totalPlayers = (event.players || []).reduce((sum:number, p:any) => sum + (p.count || 1), 0);
    
    // 計算費用
    const totalPrice = event.totalPrice || 0;
    const pricePerPerson = totalPlayers > 0 ? feeInfo.fullFee : 0;
    
    const bankInfo = event.host?.paymentInfo || '主揪尚未設定收款帳號';
    
    const dateObj = new Date(dateStr);
    const dayNames = ['日', '一', '二', '三', '四', '五', '六'];
    const dayOfWeek = dayNames[dateObj.getDay()];
    const displayDate = `${dateStr} (${dayOfWeek})`;

    // ✨ 請替換成你們專屬的網址
    const appUrl = 'https://pickleball-4295.vercel.app';

    // 重新排版：總費用 -> 分攤人數 -> 每人應繳
    return `💰 【場地費結算】\n📅 日期：${displayDate}\n🏟️ 總計費用：$${totalPrice}\n👥 分攤人數：${totalPlayers} 人\n💵 全程每人應繳：$${pricePerPerson}\n\n📝 繳費名單：\n${players}\n\n🏦 收款資訊：\n${bankInfo}\n\n🔗 系統連結：${appUrl}`;
  };
  // ------------------------------------
  // 金卡檢視資料：管理員可選任何球友，一般球友只看自己
  const walletViewId = isAdmin && walletViewUserId ? walletViewUserId : currentUser.id;
  const walletViewUser = allUsers.find(u => u.id === walletViewId) || currentFullUser;
  const walletViewTxs = (walletTxs || [])
    .filter((t: any) => t.userId === walletViewId)
    .sort((a: any, b: any) => String(b.date || '').localeCompare(String(a.date || '')) || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  const walletViewBalance = walletViewTxs.reduce((sum: number, t: any) => sum + (Number(t.amount) || 0), 0);
  // 管理員看別人的金卡：顏色相反（球友加值＝管理員進帳）
  const walletFlip = isAdmin && walletViewId !== currentUser.id;
  const posClass = walletFlip ? 'text-red-600' : 'text-emerald-600';
  const negClass = walletFlip ? 'text-emerald-600' : 'text-red-600';
  const allBalances = allUsers
    .map(u => ({ user: u, balance: getWalletBalance(u.id) }))
    .sort((a, b) => a.balance - b.balance); // 負數排前面
  return (
    <main className="min-h-screen bg-gray-50 flex flex-col items-center pt-3 pb-8 px-2 font-sans relative overflow-hidden">
      
      {/* 頂部導覽列 */}
      <div className="w-full max-w-md flex justify-between items-center mb-3 px-2">
        {/* ✨ 將 Link 改成 button，並綁定清除記憶的 handleLogout */}
        <button onClick={handleLogout} aria-label="返回" className="w-8 h-8 shrink-0 rounded-full bg-white border border-gray-200 shadow-sm flex items-center justify-center text-gray-500 hover:text-gray-700 active:scale-90 transition-transform">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5M11 18l-6-6 6-6" /></svg>
        </button>
        <div className="flex items-center space-x-1">
          <button onClick={handlePrevMonth} className="p-1.5 text-xs text-gray-400 hover:text-gray-700 active:scale-90 transition-transform">◀</button>
          <h2 className="text-base font-bold text-gray-800 whitespace-nowrap">{viewYear} 年 {viewMonth + 1} 月</h2>
          <button onClick={handleNextMonth} className="p-1.5 text-xs text-gray-400 hover:text-gray-700 active:scale-90 transition-transform">▶</button>
        </div>
        <div className="flex items-center space-x-2 shrink-0">
          {/* ✨ 只有管理員才看得到這顆齒輪 */}
          {isAdmin && (
            <Link href="/admin" className="text-xl opacity-50 hover:opacity-100 transition-opacity">⚙️</Link>
          )}
          <button onClick={openProfile} className={`w-9 h-9 rounded-full flex items-center justify-center text-base shadow-sm border-2 border-white hover:scale-105 active:scale-95 transition-transform ${currentFullUser.color}`}>
            {currentFullUser.avatar}
          </button>
        </div>
      </div>

      {/* 日曆主體 */}
      <div className="w-full max-w-md bg-white rounded-[2rem] shadow-sm px-2 py-4 border border-gray-100 relative">

        {/* 星期排列：一～日 */}
        <div className="grid grid-cols-7 gap-1 mb-3 text-center">
          {[...weekDays.slice(1), weekDays[0]].map((day, idx) => <div key={day} className={`text-xs font-bold ${idx >= 5 ? 'text-orange-400' : 'text-gray-400'}`}>{day}</div>)}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {calendarGrid.map((dayItem, idx) => {
            const dateStr = formatDate(dayItem.dateObj);
            const isWeekend = dayItem.dateObj.getDay() === 0 || dayItem.dateObj.getDay() === 6;
            const isToday = dateStr === formatDate(todayObj);
            const isPast = dayItem.dateObj < todayObj;
            
            const teams = getTeams(visibleEvents, dateStr);
            const dayEntries = [getPool(visibleEvents, dateStr).data, ...teams.map(t => t.data)];
            const isIn = (e: any) => (e.players || []).some((p: any) => p.id === currentUser.id);
            const totalPlayers = dayEntries.reduce((sum: number, e: any) => sum + (e.players || []).reduce((n: number, p: any) => n + (p.count || 1), 0), 0);
            const hasSignedUp = dayEntries.some(isIn);
            const isBooked = teams.length > 0;
            const signedTeam = teams.some(t => isIn(t.data));
            const poolCount = (dayEntries[0].players || []).reduce((n: number, p: any) => n + (p.count || 1), 0);
            const isMultiSelected = multiSelectedDates.includes(dateStr);

            return (
              <button 
                key={idx} 
                onClick={() => {
                  // ✨ 如果在多選模式下：
                  if (isMultiSelectMode) {
                    if (isPast) return; // 過去的日子不能選
                    if (multiSelectedDates.includes(dateStr)) {
                      setMultiSelectedDates(prev => prev.filter(d => d !== dateStr)); // 取消打勾
                    } else {
                      setMultiSelectedDates(prev => [...prev, dateStr]); // 打勾
                    }
                  } 
                  // 正常模式下：
                  else {
                    setSelectedDateStr(dateStr); setSelectedEventId(null); setIsSettingHost(false); 
                  }
                }}
                className={`
                  relative min-w-0 min-h-24 rounded-xl flex flex-col items-center justify-start py-1.5 transition-all overflow-hidden cursor-pointer active:scale-95
                  ${!isMultiSelectMode ? 'hover:bg-gray-100' : ''}
                  ${!isWeekend && !hasSignedUp ? 'bg-gray-50' : ''}
                  ${isWeekend && !hasSignedUp ? 'bg-gray-50' : ''}
                  ${hasSignedUp && !isMultiSelectMode ? 'bg-blue-50/50' : ''}
                  ${isPast ? 'opacity-60 grayscale' : ''}
                  ${isMultiSelectMode && isMultiSelected ? 'bg-blue-100 border-2 border-blue-500 shadow-inner' : ''}
                  ${!isMultiSelectMode ? 'border-2 border-transparent' : ''}
                `}
              >
                {/* ✨ 多選模式的打勾符號 */}
                {isMultiSelectMode && isMultiSelected && (
                  <div className="absolute bottom-1 left-1/2 transform -translate-x-1/2 w-5 h-5 bg-blue-500 text-white rounded-full flex items-center justify-center text-[12px] font-bold z-10 shadow-md">✓</div>
                )}

                {/* 1. 上方圓點與日期 (保留你原本的設定) */}
                <div className="flex items-center justify-center space-x-1 mb-1">
                  {isBooked && signedTeam && <div className="w-1.5 h-1.5 rounded-full bg-emerald-500"></div>}
                  {isBooked && !signedTeam && <div className="w-1.5 h-1.5 rounded-full bg-orange-400"></div>}
                  {!isBooked && hasSignedUp && <div className="w-1.5 h-1.5 rounded-full bg-blue-500"></div>}
                  
                  <div className={`text-sm font-bold w-6 h-6 flex items-center justify-center ${isToday ? 'bg-blue-500 text-white rounded-full' : !dayItem.isCurrentMonth ? 'text-gray-300' : hasSignedUp ? 'text-blue-700' : 'text-gray-700'}`}>
                    {dayItem.dateObj.getDate()}
                  </div>
                </div>
                
                {/* 2. 全新排版：時間(大) ➔ 場地(中) ➔ 人數(小) (保留你原本的設定) */}
                <div className="flex flex-col items-center justify-center w-full space-y-0.5">
                  {/* 每團一個圓框（依時間排序）：時段／球場／人數 */}
                  {teams.map(t => (
                    <span
                      key={t.id}
                      onClick={e => {
                        if (isMultiSelectMode) return; // 連續報名：交給整格的勾選
                        e.stopPropagation();
                        setSelectedDateStr(dateStr); setSelectedEventId(t.id); setIsSettingHost(false);
                      }}
                      className={`w-full flex flex-col items-center rounded-lg border py-0.5 text-[9px] leading-[11px] tracking-tighter whitespace-nowrap overflow-hidden ${getEventType(t.data) === 'dropIn' ? 'border-dashed' : ''} ${isIn(t.data) ? 'bg-emerald-50 border-emerald-400' : 'bg-orange-50 border-orange-300'}`}
                    >
                      <span className="font-extrabold text-blue-700">{teamTimeLabel(t.data)}</span>
                      <span className="font-bold text-emerald-700">{t.data.venue?.name?.substring(0, 3)}</span>
                      <span className="font-bold text-gray-500 flex items-center">👤{(t.data.players || []).reduce((n: number, p: any) => n + (p.count || 1), 0)}{t.data.isPrivate && <LockIcon className="ml-0.5" />}{isIn(t.data) && currentFullUser?.avatar && <span className="ml-0.5">{currentFullUser.avatar}</span>}</span>
                    </span>
                  ))}
                  {/* 有團時各圓框已有人數，這裡只顯示報名池；沒有團時顯示報名人數 */}
                  {isBooked ? (
                    poolCount > 0 && <span className="text-[9px] leading-none font-bold text-gray-500">💬{poolCount}</span>
                  ) : totalPlayers > 0 ? (
                    <span className={`text-[10px] font-bold leading-none flex items-center justify-center mt-1 ${hasSignedUp ? 'text-gray-700' : 'text-gray-500'}`}>
                      <span>👤</span>
                      <span className="ml-0.5">{totalPlayers}</span>
                      
                      {/* 如果自己有報名，就在旁邊加上自己的頭像 */}
                      {hasSignedUp && currentFullUser?.avatar && (
                        <span className="ml-1 text-[12px] drop-shadow-sm">{currentFullUser.avatar}</span>
                      )}
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* ✨ 底部狀態區：平常顯示圖例，連續報名時切換成設定面板 */}
      <div className="w-full max-w-md mt-5 px-2">
        {!isMultiSelectMode ? (
          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap gap-x-2 gap-y-1 text-[10px] text-gray-500 font-medium">
              <span className="flex items-center"><div className="w-2 h-2 bg-blue-500 rounded-full mr-1"></div> 已報名</span>
              <span className="flex items-center"><div className="w-2 h-2 bg-orange-400 rounded-full mr-1"></div> 已成團</span>
              <span className="flex items-center"><div className="w-2 h-2 bg-emerald-500 rounded-full mr-1"></div> 報名＋成團</span>
              <span className="flex items-center"><div className="w-3 h-2 border border-dashed border-gray-500 rounded-sm mr-1"></div> 臨打</span>
            </div>
            <button 
              onClick={() => setIsMultiSelectMode(true)} 
              className="shrink-0 whitespace-nowrap text-xs bg-blue-50 text-blue-600 font-extrabold px-2.5 py-1.5 rounded-lg shadow-sm active:scale-95 transition-transform border border-blue-200 flex items-center"
            >
              <span className="mr-1">✅</span>連續報名
            </button>
          </div>
        ) : (
          <div className="bg-blue-50 border border-blue-100 rounded-2xl p-4 animate-in slide-in-from-bottom-4 shadow-sm relative">
            <div className="flex justify-between items-center mb-3">
              <span className="text-sm font-bold text-blue-800">✅ 請點擊日曆勾選日期</span>
              <button onClick={() => { setIsMultiSelectMode(false); setMultiSelectedDates([]); }} className="text-xs font-bold text-gray-500 bg-white px-3 py-1.5 rounded-lg shadow-sm border border-gray-200 active:scale-95">取消退出</button>
            </div>
            <div className="flex items-center justify-between bg-white p-3 rounded-xl border border-blue-200 shadow-sm">
              <span className="text-sm text-gray-600 font-bold ml-2">本次報名人數</span>
              <div className="flex items-center space-x-4 bg-gray-50 rounded-xl p-1.5 border border-gray-100">
                <button onClick={() => setMultiSelectCount(prev => Math.max(1, prev - 1))} className="w-9 h-9 bg-white rounded-lg flex items-center justify-center font-bold text-gray-600 shadow-sm active:scale-95 text-lg">－</button>
                <span className="font-bold text-blue-700 w-6 text-center text-lg">{multiSelectCount}</span>
                <button onClick={() => setMultiSelectCount(prev => prev + 1)} className="w-9 h-9 bg-white rounded-lg flex items-center justify-center font-bold text-gray-600 shadow-sm active:scale-95 text-lg">＋</button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* --- ✨ 下方新增：動態場地與課表資訊區塊 --- */}
      <div className="w-full max-w-md mt-8 space-y-4 pb-12">
        <div className="flex items-center justify-between px-2">
          <h3 className="text-gray-800 font-bold flex items-center text-base">
            <span className="text-emerald-500 mr-2 text-xl">🏟️</span> 場地資訊
          </h3>
          {venues.length > 0 && (
            <button
              onClick={() => setExpandedVenueId(expandedVenueId === 'ALL' ? null : 'ALL')}
              className="text-[11px] font-bold text-emerald-600 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-lg active:scale-95 transition-transform shadow-sm"
            >
              {expandedVenueId === 'ALL' ? '📋 收起價目表' : '📋 展開價目表'}
            </button>
          )}
        </div>
        {venues.length === 0 ? (
          <div className="text-center text-gray-400 py-6 text-sm bg-white rounded-2xl shadow-sm border border-gray-100">載入中或尚無場地資料</div>
        ) : (
          venues.map(venue => {
            const isExpanded = expandedVenueId === 'ALL';
            const blocks = getSummaryBlocks(venue);
            const pricingGroups = getPricingGroups(venue);
            const { min, max } = getPriceExtremes(venue);

            return (
              <div key={venue.id} className="bg-white rounded-2xl shadow-sm border border-gray-100 p-4 transition-all">
                <div className="flex items-center space-x-2">
                  <span className="font-bold text-gray-800 text-sm">{venue.name}</span>
                  <div className="flex space-x-1">
                    {venue.mapUrl && <a href={venue.mapUrl} target="_blank" rel="noreferrer" className="w-7 h-7 bg-gray-50 border border-gray-100 flex items-center justify-center rounded-full hover:bg-gray-100 transition-colors shadow-sm text-xs" title="導航">🗺️</a>}
                    {venue.bookingUrl && <a href={venue.bookingUrl} target="_blank" rel="noreferrer" className="w-7 h-7 bg-gray-50 border border-gray-100 flex items-center justify-center rounded-full hover:bg-gray-100 transition-colors shadow-sm text-xs" title="預約">🔗</a>}
                    {/* ✨ 停車備註 (藍色) */}
                    {typeof venue.parkingNote === 'string' && venue.parkingNote.trim() !== '' && (
                      <span className="ml-1 px-2 py-1 bg-blue-50 text-blue-600 border border-blue-100 text-[10px] font-bold rounded-lg shadow-sm truncate max-w-[100px]" title={venue.parkingNote}>
                        🚗 {venue.parkingNote}
                      </span>
                    )}
                    {/* ✨ 一般備註 (綠色) */}
                    {typeof venue.bookingNote === 'string' && venue.bookingNote.trim() !== '' && (
                      <span className="ml-1 px-2 py-1 bg-emerald-50 text-emerald-600 border border-emerald-100 text-[10px] font-bold rounded-lg shadow-sm truncate max-w-[100px]" title={venue.bookingNote}>
                        📝 {venue.bookingNote}
                      </span>
                    )}
                  </div>
                </div>

                {isExpanded && getVenueType(venue) === 'dropIn' && (
                  <div className="mt-4 pt-4 border-t border-gray-100 animate-in slide-in-from-top-2">
                    <DropInSchedule venue={venue} />
                  </div>
                )}

                {isExpanded && getVenueType(venue) === 'rental' && (
                  <div className="mt-4 pt-4 border-t border-gray-100 animate-in slide-in-from-top-2">
                    {pricingGroups.length > 1 && (
                      <div className="mb-2 text-[11px] sm:text-xs font-bold text-gray-600">
                        🎾 費率對照：{pricingGroups.map(g => g.names.join('.')).join(' / ')}
                      </div>
                    )}
                    <div className="rounded-xl border border-gray-200 overflow-hidden text-xs sm:text-sm">
                      <div className="flex bg-gray-50 border-b border-gray-200 text-gray-500 font-bold">
                        <div className="w-[28%] py-2 text-center border-r border-gray-200">時段</div>
                        <div className="flex-1 py-2 text-center border-r border-gray-200 text-blue-700">平日</div>
                        <div className="flex-1 py-2 text-center border-r border-gray-200 text-orange-600">週六</div>
                        <div className="flex-1 py-2 text-center text-red-600">週日</div>
                      </div>
                      {blocks.map((b, idx) => (
                        <div key={idx} className="flex border-b border-gray-100 last:border-0 bg-white">
                          <div className="w-[28%] py-2.5 text-center font-bold text-gray-600 border-r border-gray-100 flex items-center justify-center">
                            {b.start}-{b.end}
                          </div>
                          <div className={`flex-1 py-2.5 px-0.5 text-center text-[11px] sm:text-sm whitespace-nowrap border-r border-gray-100 flex items-center justify-center ${getCellClass(b.wDay, min, max)}`}>
                            {formatCell(b.wDay)}
                          </div>
                          <div className={`flex-1 py-2.5 px-0.5 text-center text-[11px] sm:text-sm whitespace-nowrap border-r border-gray-100 flex items-center justify-center ${getCellClass(b.sat, min, max)}`}>
                            {formatCell(b.sat)}
                          </div>
                          <div className={`flex-1 py-2.5 px-0.5 text-center text-[11px] sm:text-sm whitespace-nowrap flex items-center justify-center ${getCellClass(b.sun, min, max)}`}>
                            {formatCell(b.sun)}
                          </div>
                        </div>
                      ))}
                    </div>

                  </div>
                )}
              </div>
            );
          })
        )}
      </div>


      {/* --- 日曆彈跳面板 --- */}
      {selectedDateStr && (
        <div className="fixed inset-0 z-50 flex justify-center items-end bg-black/40 backdrop-blur-sm transition-opacity">
          <div className="w-full max-w-md h-[85vh] bg-white rounded-t-[2.5rem] shadow-2xl flex flex-col relative animate-in slide-in-from-bottom-full duration-300">
            <div className="flex justify-center pt-4 pb-2 relative shrink-0">
              <div className="w-12 h-1.5 bg-gray-200 rounded-full"></div>
              <button onClick={() => setSelectedDateStr(null)} className="absolute right-6 top-4 w-8 h-8 bg-gray-100 rounded-full flex items-center justify-center text-gray-500 hover:bg-gray-200">✕</button>
            </div>

            <div className="flex-1 overflow-y-auto px-8 pb-48">
              {/* ✨ 優化：將日期與狀態標籤放在同一行 */}
              {/* ✨ 優化：日期、狀態、與兩個提醒按鈕全部放在同一排 */}
              <div className="mb-4 mt-2 border-b border-gray-100 pb-4 flex flex-wrap items-center gap-2">
                <h3 className="text-2xl font-bold text-gray-800 tracking-tight shrink-0">
                  {selectedDateObj.getMonth() + 1}/{selectedDateObj.getDate()} ({weekDays[selectedDateObj.getDay()]})
                </h3>
                
                <div className="shrink-0">
                  {isPastSelected ? (
                    <span className="inline-block px-2.5 py-1 bg-gray-100 text-gray-500 text-[11px] font-bold rounded-full">⏳ 已結束</span>
                  ) : selectedDayData.isBooked ? (
                    hasSignedUpSelected ? (
                      <span className="inline-flex items-center px-2.5 py-1 bg-emerald-100 text-emerald-800 text-[11px] font-bold rounded-full shadow-sm"><span className="mr-1">🎉</span> 報名＋成團</span>
                    ) : (
                      <span className="inline-flex items-center px-2.5 py-1 bg-orange-100 text-orange-800 text-[11px] font-bold rounded-full shadow-sm"><span className="mr-1">🔥</span> 已成團</span>
                    )
                  ) : hasSignedUpSelected ? (
                    <span className="inline-flex items-center px-2.5 py-1 bg-blue-100 text-blue-800 text-[11px] font-bold rounded-full shadow-sm"><span className="mr-1">🙋‍♂️</span> 已報名</span>
                  ) : selectedTotalPlayers > 0 ? (
                    <span className="inline-flex items-center px-2.5 py-1 bg-gray-100 text-gray-600 text-[11px] font-bold rounded-full shadow-sm">💬 揪團中</span>
                  ) : null}
                </div>

                {isDropInSelected && (
                  <span className="shrink-0 inline-flex items-center px-2.5 py-1 bg-white text-orange-700 border border-dashed border-orange-400 text-[11px] font-bold rounded-full">🏓 臨打團</span>
                )}

                {/* 將複製按鈕移到這裡，與日期、狀態同排 */}
                {selectedDayData.isBooked && !isSettingHost && (
                  <div className="flex space-x-1.5 ml-auto">
                    <button onClick={() => handleCopyText(getReminderMsg(selectedDateStr, selectedDayData))} className="bg-white border border-emerald-300 text-emerald-700 text-[10px] font-bold px-2 py-1.5 rounded-lg active:scale-95 transition-transform shadow-sm flex items-center">
                      <span className="mr-1">⏰</span> 提醒
                    </button>
                    {!isDropInSelected && (
                      <button onClick={() => handleCopyText(getPaymentMsg(selectedDateStr, selectedDayData))} className="bg-white border border-emerald-300 text-emerald-700 text-[10px] font-bold px-2 py-1.5 rounded-lg active:scale-95 transition-transform shadow-sm flex items-center">
                        <span className="mr-1">💰</span> 討債
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* 當天的團（依時間排序）＋報名池 */}
              {dayTeams.length > 0 && !isSettingHost && (
                <div className="flex flex-wrap gap-2 mb-4">
                  {dayTeams.map(t => {
                    const active = t.id === activeEventId;
                    const count = (t.data.players || []).reduce((sum: number, p: any) => sum + (p.count || 1), 0);
                    return (
                      <button key={t.id} onClick={() => setSelectedEventId(t.id)} className={`px-3 py-1.5 rounded-xl text-xs font-bold border text-left active:scale-95 ${getEventType(t.data) === 'dropIn' ? 'border-dashed' : ''} ${active ? 'bg-emerald-500 text-white border-emerald-600 shadow-sm' : 'bg-white text-gray-600 border-gray-300'}`}>
                        <span className="block">{t.data.isPrivate && <LockIcon className="mr-1" />}{getEventType(t.data) === 'dropIn' ? '🏓 ' : ''}{teamTimeLabel(t.data)}</span>
                        <span className={`block text-[10px] ${active ? 'text-emerald-50' : 'text-gray-400'}`}>{t.data.venue?.name?.substring(0, 6)} · 👤{count}</span>
                      </button>
                    );
                  })}
                  <button onClick={() => setSelectedEventId('pool')} className={`px-3 py-1.5 rounded-xl text-xs font-bold border active:scale-95 ${!activeTeam ? 'bg-blue-500 text-white border-blue-600 shadow-sm' : 'bg-white text-gray-600 border-gray-300'}`}>
                    <span className="block">💬 報名池</span>
                    <span className={`block text-[10px] ${!activeTeam ? 'text-blue-50' : 'text-gray-400'}`}>👤{(dayPool.data.players || []).reduce((sum: number, p: any) => sum + (p.count || 1), 0)}</span>
                  </button>
                  {!isPastSelected && (
                    <button onClick={openNewHost} className="px-3 py-1.5 rounded-xl text-xs font-bold border border-dashed border-orange-400 text-orange-600 bg-orange-50 active:scale-95">＋ 再開一團</button>
                  )}
                </div>
              )}

              {canManageLock && !isSettingHost && (
                <button onClick={handleToggleLock} className="mb-3 px-3 py-1.5 rounded-lg text-xs font-bold bg-white border border-gray-300 text-gray-700 shadow-sm active:scale-95">
                  <LockIcon open={!isPrivateSelected} className="mr-1" />{isPrivateSelected ? '私人團（點擊改為公開）' : '公開團（點擊改為私人）'}
                </button>
              )}

              {selectedDayData.isBooked && selectedDayData.venue && !isSettingHost && (
                <div className="bg-emerald-50/50 border border-emerald-100 rounded-2xl p-4 mb-6 space-y-3 shadow-sm">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold text-emerald-800 flex items-center"><span className="mr-2">👑</span> 本場主揪：{selectedDayData.host?.name}</span>
                    {selectedDayData.host?.id === currentUser.id && !isPastSelected && (
                      <button onClick={openEditHost} className="bg-emerald-200 text-emerald-800 text-xs font-bold px-3 py-1.5 rounded-lg active:scale-95 transition-transform">
                        ✏️ 編輯
                      </button>
                    )}
                  </div>
                  <div className="h-[1px] bg-emerald-100 w-full"></div>
                  
                  <div className="flex items-center space-x-2 text-sm text-gray-700">
                    <span>📍</span>
                    <span className="font-bold text-base">{selectedDayData.venue.name}</span>
                    <div className="flex space-x-1 ml-1">
                      {selectedDayData.venue.mapUrl && <a href={selectedDayData.venue.mapUrl} target="_blank" rel="noreferrer" className="w-6 h-6 bg-white border border-emerald-200 flex items-center justify-center rounded-full hover:bg-emerald-50 transition-colors shadow-sm text-xs" title="導航">🗺️</a>}
                      {selectedDayData.venue.bookingUrl && <a href={selectedDayData.venue.bookingUrl} target="_blank" rel="noreferrer" className="w-6 h-6 bg-white border border-emerald-200 flex items-center justify-center rounded-full hover:bg-emerald-50 transition-colors shadow-sm text-xs" title="預約">🔗</a>}
                    </div>
                  </div>

                  <div className="bg-white/60 p-2 rounded-xl border border-emerald-100 space-y-1.5 mt-2">
                    {isDropInSelected ? (
                      <div className="flex justify-between items-center text-sm px-2 py-1 bg-white rounded-lg shadow-sm border border-dashed border-orange-300">
                        <span className="font-bold text-orange-700">🏓 臨打團</span>
                        <span className="font-bold text-gray-700">{fmtClock(selectedDayData.dropInStart)} - {fmtClock(selectedDayData.dropInEnd, true)}</span>
                      </div>
                    ) : (selectedDayData.hostCourtsInfo || []).length > 0 ? (
                      (selectedDayData.hostCourtsInfo || []).map((c: any) => {
                        const cr = normCourtRange(c);
                        return (
                          <div key={c.name} className="flex justify-between items-center text-sm px-2 py-1 bg-white rounded-lg shadow-sm border border-emerald-50">
                            <span className="font-bold text-emerald-700">🎾 {c.name}</span>
                            <span className="font-bold text-gray-700">{cr ? `${fmtHour(cr.s)}:00 - ${fmtHour(cr.e)}:00` : ''}</span>
                          </div>
                        );
                      })
                    ) : (
                      <span className="text-xs text-gray-500">尚無詳細場地時間資料</span>
                    )}
                    {selectedDayData.hostNote && (
                      <div className="bg-amber-50 text-amber-700 border border-amber-200 px-3 py-2 rounded-xl text-sm font-bold mt-2 shadow-sm">
                        📢 備註：{selectedDayData.hostNote}
                      </div>
                    )}
                  </div>

                  {isDropInSelected ? (
                    <>
                      <div className="bg-white rounded-xl p-3 border border-emerald-50 mt-2">
                        <div className="flex justify-between items-center">
                          <span className="text-xs text-gray-500">每人單價</span>
                          <span className="font-bold text-emerald-600 text-lg">${Number(selectedDayData.dropInPrice) || 0}</span>
                        </div>
                      </div>
                      <div className="text-[10px] text-gray-400 mt-2 text-center">💡 現場自付給場館，系統不對帳；臨打團請自行點連結報名</div>
                    </>
                  ) : (
                    <>
                      <div className="bg-white rounded-xl p-3 border border-emerald-50 mt-2">
                        <div className="flex justify-between items-center">
                          <span className="text-xs text-gray-500">總場地費</span>
                          <span className="font-bold text-gray-800">${selectedDayData.totalPrice || 0}</span>
                        </div>
                        <div className="flex justify-between items-center mt-1">
                          <span className="text-xs text-gray-500">目前預估每人分攤</span>
                          <span className="font-bold text-emerald-600 text-lg">${getFeeInfo(selectedDayData).fullFee}</span>
                        </div>
                      </div>
                      <div className="text-[10px] text-gray-400 mt-2 text-center">💡 實際收費可能因人數變動，請依主揪指示付款</div>
                    </>
                  )}
                  
                  {/* ---------------------------------- */}
                </div>
              )}

              {/* ✨ 隨時都可當主揪 */}
              {dayTeams.length === 0 && !isPastSelected && !isSettingHost && (
                <div className="bg-orange-50 rounded-2xl p-5 mb-6 border border-orange-100 text-center shadow-sm">
                  <div className="text-orange-800 font-bold text-sm mb-3">🔔 目前尚無主揪，你要幫大家訂場地嗎？</div>
                  <button onClick={openNewHost} className="w-full py-3 bg-orange-500 text-white font-bold rounded-xl shadow-sm hover:bg-orange-600 active:scale-95 transition-transform">
                    🙋‍♂️ 我已訂到場地 (成為主揪)
                  </button>
                </div>
              )}

              {isSettingHost && (
                <div className="bg-white border-2 border-orange-400 rounded-2xl p-4 mb-6 shadow-sm">
                  <div className="flex justify-between items-center mb-4">
                    <h4 className="font-bold text-orange-600 text-sm flex items-center">👑 {isEditingHost ? '編輯此團' : '開新團'}</h4>
                    {isEditingHost && isHostSelected && (
                      <button onClick={handleCancelHost} className="text-xs text-red-500 font-bold bg-red-50 px-2 py-1 rounded-md">取消訂場</button>
                    )}
                  </div>
                  <div className="space-y-4">
                    <button type="button" onClick={() => setHostIsPrivate(v => !v)} className={`w-full py-2.5 px-3 rounded-xl border text-sm font-bold text-left active:scale-95 ${hostIsPrivate ? 'bg-gray-800 text-white border-gray-800' : 'bg-gray-50 text-gray-600 border-gray-200'}`}>
                      <LockIcon open={!hostIsPrivate} className="mr-1.5" />{hostIsPrivate ? '私人團：只有管理員、開團人、報名者看得到' : '公開團：所有人都看得到'}
                    </button>
                    <div>
                      <label className="block text-xs font-bold text-gray-500 mb-1.5">選擇球場</label>
                      <select value={hostVenue} onChange={e => applyVenue(e.target.value)} className="w-full text-gray-900 bg-white opacity-100 border border-gray-200 rounded-xl px-3 py-2.5 text-sm font-medium focus:outline-none">
                        {venues.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
                      </select>
                    </div>

                    {hideCourtPicker && (
                      <div>
                        <label className="block text-xs font-bold text-gray-500 mb-1.5">週{DAY_NAMES[selectedDateObj.getDay()]}臨打時段</label>
                        {hostSessions.length === 0 ? (
                          <div className="rounded-xl border border-dashed border-gray-300 bg-gray-50 px-3 py-2.5 text-xs text-gray-500">這天沒有固定時段，請在下方手動填時間與單價</div>
                        ) : (
                          <div className="space-y-2">
                            {hostSessions.map(session => {
                              const active = dropInStart === session.start && dropInEnd === session.end;
                              return (
                                <button key={session.id} type="button" onClick={() => applySession(session)} className={`w-full rounded-xl border px-3 py-2.5 text-left active:scale-[0.99] ${active ? 'border-orange-500 bg-orange-50' : 'border-gray-200 bg-gray-50'}`}>
                                  <span className="flex justify-between text-sm font-bold">
                                    <span className={active ? 'text-orange-700' : 'text-gray-700'}>{active ? '✓ ' : ''}{fmtClock(session.start)} - {fmtClock(session.end, true)}</span>
                                    <span className="text-orange-600">{session.price ? `$${session.price}` : '免費'}</span>
                                  </span>
                                  {session.note.trim() !== '' && <span className="mt-1 block whitespace-pre-line text-[11px] text-gray-500">{session.note}</span>}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {!hideCourtPicker && (
                    <div>
                      <label className="block text-xs font-bold text-gray-500 mb-1.5">勾選場地</label>
                      <div className="flex flex-wrap gap-2">
                        <label className={`flex items-center px-3 py-2 rounded-xl border border-dashed text-sm select-none transition-colors ${hostMode === 'dropIn' ? 'cursor-pointer bg-orange-50 border-orange-400 text-orange-700 font-bold' : 'cursor-pointer bg-gray-50 border-gray-300 text-gray-600'}`}>
                          <input
                            type="checkbox"
                            className="hidden"
                            checked={hostMode === 'dropIn'}
                            onChange={() => {
                              if (hostMode === 'dropIn') { setHostMode('rental'); }
                              else { setHostMode('dropIn'); setHostCourtsInfo([]); }
                            }}
                          />
                          🏓 臨打團
                        </label>
                        {venues.find(v => v.id === hostVenue)?.courtNames?.map((courtName: string) => {
                          const isSelected = hostCourtsInfo.some(c => c.name === courtName);
                          return (
                            <label key={courtName} className={`flex items-center px-3 py-2 rounded-xl border text-sm transition-colors select-none cursor-pointer ${isSelected ? 'bg-orange-50 border-orange-400 text-orange-700 font-bold' : 'bg-gray-50 border-gray-200 text-gray-600'}`}>
                              <input type="checkbox" className="hidden" checked={isSelected} onChange={() => { setHostMode('rental'); handleCourtToggle(courtName); }} />
                              {courtName}
                            </label>
                          )
                        })}
                      </div>
                    </div>
                    )}

                    {hostMode === 'dropIn' && (
                      <div className="bg-gray-50 p-3 rounded-xl border border-dashed border-orange-300 space-y-3">
                        <div>
                          <label className="block text-xs font-bold text-gray-500 mb-1.5">每人單價（現場自付，不對帳）</label>
                          <div className="flex items-center">
                            <span className="text-orange-500 font-bold mr-2">$</span>
                            <input
                              type="number"
                              inputMode="numeric"
                              min={0}
                              value={dropInPriceInput}
                              onChange={e => setDropInPriceInput(e.target.value)}
                              placeholder="例如：200"
                              className="w-full bg-white border border-orange-200 rounded-lg px-3 py-2 text-sm font-bold text-gray-800 focus:outline-none"
                            />
                          </div>
                        </div>
                        <div>
                          <label className="block text-xs font-bold text-gray-500 mb-1.5">時間</label>
                          <div className="flex items-center space-x-1">
                            <select value={dropInStart} onChange={e => setDropInStart(e.target.value)} className="text-gray-900 bg-white opacity-100 border border-gray-200 rounded px-1 py-1 text-xs focus:outline-none">
                              {!dropInStart && <option value="">請選擇</option>}
                              {DROPIN_START_OPTIONS.map(t => <option key={`ds-${t}`} value={t}>{fmtClock(t)}</option>)}
                            </select>
                            <span className="text-gray-400 text-xs">-</span>
                            <select value={dropInEnd} onChange={e => setDropInEnd(e.target.value)} className="text-gray-900 bg-white opacity-100 border border-gray-200 rounded px-1 py-1 text-xs focus:outline-none">
                              {!dropInEnd && <option value="">請選擇</option>}
                              {DROPIN_END_OPTIONS.map(t => <option key={`de-${t}`} value={t} disabled={t === dropInStart}>{fmtClock(t, true)}</option>)}
                            </select>
                          </div>
                        </div>
                        <div>
                          <label className="block text-xs font-bold text-gray-500 mb-1.5">📝 本團備註</label>
                          <input
                            type="text"
                            value={hostNote}
                            onChange={e => setHostNote(e.target.value)}
                            placeholder="請輸入本團注意事項..."
                            className="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-800 font-bold focus:outline-none focus:border-emerald-400"
                          />
                        </div>
                      </div>
                    )}

                    {hostMode === 'rental' && (hostCourtsInfo || []).length > 0 && (
                      <div className="bg-gray-50 p-3 rounded-xl border border-gray-200 space-y-3">
                        
                        {/* ✨ 備註區塊 (去掉了多餘的背景色，直接融入外層大框) */}
                        <div>
                          <label className="block text-xs font-bold text-gray-500 mb-1.5">📝 本團備註 (例如：教練課、新手友善)</label>
                          <input 
                            type="text" 
                            value={hostNote} 
                            onChange={e => setHostNote(e.target.value)} 
                            placeholder="請輸入本團注意事項..." 
                            className="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-800 font-bold focus:outline-none focus:border-emerald-400"
                          />
                        </div>

                        {/* 可以加一條極細的分隔線，讓版面更清楚 */}
                        <hr className="border-gray-200" />

                        <label className="block text-xs font-bold text-gray-500">個別設定時間</label>
                        {(hostCourtsInfo || []).map(court => (
                          <div key={court.name} className="flex justify-between items-center bg-white p-2.5 rounded-lg border border-gray-200 shadow-sm">
                            <span className="font-bold text-sm text-gray-700">{court.name}</span>
                            <div className="flex items-center space-x-1">
                              <select value={court.start} onChange={e => handleCourtTimeChange(court.name, 'start', Number(e.target.value))} className="text-gray-900 bg-white opacity-100 border border-gray-200 rounded px-1 py-1 text-xs focus:outline-none">
                                {timeOptions.map(t => <option key={`start-${t}`} value={t}>{t}:00</option>)}
                              </select>
                              <span className="text-gray-400 text-xs">-</span>
                              <select value={court.end} onChange={e => handleCourtTimeChange(court.name, 'end', Number(e.target.value))} className="text-gray-900 bg-white opacity-100 border border-gray-200 rounded px-1 py-1 text-xs focus:outline-none">
                                {endTimeOptions.map(t => <option key={`end-${t}`} value={t} disabled={t === court.start}>{t}:00</option>)}
                              </select>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {hostMode === 'rental' && (
                      <div className="bg-orange-50 rounded-xl p-3 border border-orange-100">
                        <label className="block text-xs font-bold text-orange-700 mb-1">場地總費用</label>
                        <div className="flex items-center">
                          <span className="text-orange-500 font-bold mr-2">$</span>
                          <input type="number" value={manualPrice ?? hostPrice} onChange={e => setManualPrice(Number(e.target.value))} className="w-full bg-white border border-orange-200 rounded-lg px-3 py-2 text-sm font-bold text-gray-800 focus:outline-none" />
                        </div>
                        {manualPrice !== null && manualPrice !== hostPrice && (
                          <div className="flex justify-between items-center mt-1.5 text-[11px] text-orange-700">
                            <span>✏️ 已手動改價（系統試算 ${hostPrice}）</span>
                            <button type="button" onClick={() => setManualPrice(null)} className="font-bold underline">恢復試算</button>
                          </div>
                        )}
                      </div>
                    )}
                    <div className="flex space-x-3 pt-2">
                      <button onClick={() => setIsSettingHost(false)} className="flex-1 py-3 bg-gray-100 text-gray-600 text-sm font-bold rounded-xl active:scale-95">取消</button>
                      <button onClick={handleBecomeHost} className="flex-1 py-3 bg-orange-500 text-white text-sm font-bold rounded-xl shadow-md active:scale-95">確定發布</button>
                    </div>
                  </div>
                </div>
              )}

              {/* --- 報名名單與收款區塊（開新團時隱藏） --- */}
              {!isCreatingTeam && (
              <div>
                <h4 className="text-sm font-bold text-gray-500 mb-4 flex justify-between">
                  <span>👥 {dayTeams.length > 0 && !activeTeam ? '報名池' : '報名名單'} (共 {selectedTotalPlayers} 人)</span>
                </h4>
                
                <div className="space-y-3 mb-4">
                  {(selectedDayData.players|| []).map((user: any, idx: number) => {
                    const isHostEvent = selectedDayData.isBooked && selectedDayData.host?.id === currentUser.id;
                    const canTogglePayment = isAdmin || user.id === currentUser.id || isHostEvent;
                    const isThisUserHost = selectedDayData.isBooked && selectedDayData.host?.id === user.id;
                    const feeInfo = getFeeInfo(selectedDayData);
                    const playerFee = feeInfo.getPlayerFee(user);
                    const canEditHours = selectedDayData.isBooked && !isDropInSelected && (isAdmin || isHostEvent);
                    const userRange = feeInfo.getRange(user);
                    const userIsFull = feeInfo.isFull(user);
                    const userPaid = isPlayerPaid(selectedDayData, user, allUsers);
                    const userExempt = isMutualExempt(selectedDayData, user, allUsers);
                    const hostIsAdmin = isUserAdmin(allUsers, selectedDayData.host?.id);
                    const walletUsable = selectedDayData.isBooked && !isDropInSelected && hostIsAdmin;
                    const showBalance = walletUsable && !userExempt && (isAdmin || user.id === currentUser.id);
                    const amountChanged = user.payMethod === 'wallet' && typeof user.paidAmount === 'number' && user.paidAmount !== playerFee;

                    return (
                      <div key={idx} className={`flex items-center justify-between bg-white border p-3 rounded-xl shadow-sm ${!isDropInSelected && (userPaid || isThisUserHost) ? 'border-emerald-200 bg-emerald-50/30' : 'border-gray-100'}`}>
                        <div className="flex items-center space-x-3">
                          <div className={`w-10 h-10 rounded-full flex items-center justify-center text-lg ${user.color || 'bg-blue-100'}`}>{user.avatar}</div>
                          <div className="flex flex-col">
                            <span className="font-bold text-gray-700 text-sm whitespace-nowrap">
                              {user.name}{user.id === currentUser.id && '(你)'}
                              <span className="text-xs font-bold text-blue-600 ml-1">+{user.count || 1}</span>
                            </span>
                            {selectedDayData.isBooked && !isDropInSelected && (
                              <span className="text-xs font-bold text-gray-600 mt-0.5">
                                ${playerFee}{!userIsFull && ` · ${fmtRange(userRange)}`}
                              </span>
                            )}
                            {showBalance && (
                              <span className="text-[10px] font-bold text-amber-600 mt-0.5">
                                💳 {fmtMoney(getWalletBalance(user.id))}
                                {amountChanged && <span className="text-red-500 ml-1">⚠️ 金額已變動（已扣 ${user.paidAmount}）</span>}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center justify-end gap-1.5 shrink-0">
                        {canEditHours && feeInfo.hours.length > 0 && (
                          <div className="flex items-center space-x-1">
                            <select
                              value={userRange.s}
                              onChange={e => {
                                const s = Number(e.target.value);
                                const eNew = Math.max(userRange.e, s + 1);
                                handleChangePlayRange(activeEventId, user.id, s <= feeInfo.minS && eNew >= feeInfo.maxE ? null : { start: s, end: eNew });
                              }}
                              className="text-gray-900 bg-white opacity-100 border border-gray-200 rounded-lg px-1 py-1 text-xs font-bold focus:outline-none"
                            >
                              {feeInfo.hours.map(h => (
                                <option key={h} value={h}>{fmtHour(h)}</option>
                              ))}
                            </select>
                            <span className="text-xs text-gray-400">-</span>
                            <select
                              value={userRange.e}
                              onChange={e => {
                                const en = Number(e.target.value);
                                handleChangePlayRange(activeEventId, user.id, userRange.s <= feeInfo.minS && en >= feeInfo.maxE ? null : { start: userRange.s, end: en });
                              }}
                              className="text-gray-900 bg-white opacity-100 border border-gray-200 rounded-lg px-1 py-1 text-xs font-bold focus:outline-none"
                            >
                              {feeInfo.hours.map(h => h + 1).filter(h => h > userRange.s).map(h => (
                                <option key={h} value={h}>{fmtHour(h)}</option>
                              ))}
                            </select>
                          </div>
                        )}
                        
                        <>
                          {selectedDayData.isBooked && !isDropInSelected && (
                          <>
                          {isThisUserHost && !isAdmin ? (
                            <span className="px-3 py-1.5 rounded-lg text-xs font-bold text-orange-500 bg-orange-50 border border-orange-100 shadow-sm">👑 主揪本人</span>
                          ) : userExempt ? (
                            <span className="px-2 py-1 rounded-lg text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 shadow-sm whitespace-nowrap">已付</span>
                          ) : userPaid ? (
                            <button
                              onClick={() => canTogglePayment && handleTogglePayment(activeEventId, user.id, true)}
                              disabled={!canTogglePayment}
                              className={`px-2 py-1 rounded-lg text-xs font-bold shadow-sm transition-all whitespace-nowrap bg-emerald-500 text-white border border-emerald-600 ${!canTogglePayment ? 'cursor-not-allowed opacity-80' : 'active:scale-95'}`}
                            >
                              {user.payMethod === 'wallet' ? '已付 · 儲值' : '已付'}
                            </button>
                          ) : canTogglePayment ? (
                            <div className="flex items-center gap-1">
                              <button
                                onClick={() => handleWalletPay(activeEventId, user.id)}
                                className={`px-2 py-1 rounded-lg text-[10px] leading-tight font-bold shadow-sm transition-all border ${walletUsable ? 'bg-amber-50 text-amber-700 border-amber-300 active:scale-95' : 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed'}`}
                                title={walletUsable ? '從金卡儲值扣除' : '主揪非管理員，無法使用儲值'}
                              >
                                儲值<br />扣除
                              </button>
                              <button
                                onClick={() => handleTogglePayment(activeEventId, user.id, false)}
                                className="px-2 py-1 rounded-lg text-xs font-bold shadow-sm transition-all whitespace-nowrap bg-gray-100 text-gray-600 border border-gray-200 hover:bg-gray-200 active:scale-95"
                              >
                                另付
                              </button>
                            </div>
                          ) : (
                            <span className="px-2 py-1 rounded-lg text-xs font-bold text-gray-500 bg-gray-100 border border-gray-200 shadow-sm whitespace-nowrap opacity-80">未付</span>
                          )}
                          </>
                          )}

                          {/* ✨ 加上這段：管理員踢人按鈕 (放在付款按鈕旁邊) */}
                          {canManageMembers && (
                            <button 
                              onClick={() => handleAdminRemovePlayer(activeEventId, user)} 
                              aria-label="刪除"
                              className="px-2 py-1 rounded-lg text-xs font-bold bg-red-50 text-red-600 border border-red-200 active:scale-95 transition-transform shadow-sm hover:bg-red-100"
                            >
                              ✕
                            </button>
                          )}
                        </>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {selectedDayData.isBooked && !isDropInSelected && !isSettingHost && (
                  <div className="mt-6 mb-8">
                    {(() => {
                      const hostLiveInfo = allUsers.find(u => u.id === selectedDayData.host?.id);
                      if (hostLiveInfo?.paymentInfo) {
                        return (
                          <div className="bg-emerald-50/50 rounded-2xl p-4 border border-emerald-200 shadow-sm relative overflow-hidden">
                            <div className="absolute top-0 left-0 w-1.5 h-full bg-emerald-500"></div>
                            <div className="text-xs font-bold text-emerald-700 mb-2 flex items-center pl-2">
                              <span className="mr-1.5 text-base">🏦</span> 主揪收款資訊
                            </div>
                            <div className="text-sm text-gray-800 whitespace-pre-wrap font-medium leading-relaxed pl-2">
                              {hostLiveInfo.paymentInfo}
                            </div>
                          </div>
                        );
                      } else {
                        return (
                          <div className="bg-gray-50 rounded-2xl p-4 border border-gray-200 border-dashed text-center">
                            <div className="text-xs text-gray-400">主揪尚未設定收款資訊</div>
                          </div>
                        );
                      }
                    })()}
                  </div>
                )}
              </div>
              )}
            </div>

            {!isCreatingTeam && (
            <div className="absolute bottom-0 left-0 w-full p-6 bg-gradient-to-t from-white via-white to-transparent pointer-events-none">
              <div className="pointer-events-auto space-y-2">
                {/* ✨ 管理員（任何團）／開團人（自己的私人團）幫人報名 */}
                {canManageMembers && (
                  <div className="bg-red-50 border border-red-200 rounded-2xl p-3 space-y-2">
                    <div className="text-[11px] font-bold text-red-700 flex items-center">
                      <span className="mr-1">⚙️</span> {isAdmin ? '管理員幫人報名' : '加入私人團成員'}
                    </div>
                    <div className="flex space-x-2">
                      <select
                        value={adminSignupTarget}
                        onChange={e => setAdminSignupTarget(e.target.value)}
                        className="flex-1 text-gray-900 bg-white opacity-100 border border-red-200 rounded-xl px-3 py-2 text-sm font-bold focus:outline-none"
                      >
                        <option value="">選擇成員...</option>
                        {allUsers.map(u => (
                          <option key={u.id} value={u.id}>{u.avatar} {u.name}</option>
                        ))}
                      </select>
                      <div className="flex items-center rounded-xl border border-red-200 bg-white px-2">
                        <button type="button" onClick={() => setAdminSignupCount(count => Math.max(1, count - 1))} className="px-2 py-1 font-bold text-gray-600" aria-label="減少代報名人數">−</button>
                        <span className="min-w-8 text-center text-sm font-bold text-gray-800">{adminSignupCount}</span>
                        <button type="button" onClick={() => setAdminSignupCount(count => count + 1)} className="px-2 py-1 font-bold text-gray-600" aria-label="增加代報名人數">＋</button>
                      </div>
                      <button
                        onClick={() => adminSignupTarget && handleAdminSignup(adminSignupTarget, adminSignupCount)}
                        disabled={!adminSignupTarget}
                        className="px-4 py-2 bg-red-500 text-white font-bold rounded-xl text-sm active:scale-95 transition-transform disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        報名
                      </button>
                    </div>
                  </div>
                )}

                {/* 一般報名按鈕 */}
                {isPastSelected && !isAdmin ? (
                  <button disabled className="w-full py-4 bg-gray-100 text-gray-400 font-bold rounded-2xl cursor-not-allowed shadow-sm border border-gray-200">活動已結束</button>
                ) : isPastSelected && isAdmin ? null : !hasSignedUpSelected ? (
                  <button onClick={() => handleSignup(1)} className="w-full py-4 bg-gray-800 text-white font-bold rounded-2xl shadow-lg hover:bg-gray-700 active:scale-95 transition-transform flex items-center justify-center space-x-2">
                    <span>✋ 我要報名</span>
                  </button>
                ) : (
                  <div className="w-full space-y-2">
                    <div className="flex items-center justify-between space-x-3">
                      <button onClick={handleCancel} className="w-1/3 py-3.5 bg-red-50 text-red-600 font-bold rounded-2xl active:scale-95 transition-transform shadow-sm border border-red-100">取消報名</button>
                      <div className="w-2/3 flex items-center justify-between bg-white rounded-2xl p-1.5 shadow-sm border border-gray-200">
                        <button onClick={handleMinus} className="w-12 h-10 bg-gray-50 rounded-xl text-xl font-bold active:scale-95 transition-transform text-gray-700 flex items-center justify-center hover:bg-gray-100">－</button>
                        <span className="font-bold text-gray-800 tracking-wide">{myCount} 人</span>
                        <button onClick={handlePlus} className="w-12 h-10 bg-gray-50 rounded-xl text-xl font-bold active:scale-95 transition-transform text-gray-700 flex items-center justify-center hover:bg-gray-100">＋</button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
            )}
          </div>
        </div>
      )}

      {/* --- 個人儀表板 --- */}
      {isProfileOpen && (
        <div className="fixed inset-0 z-[60] flex justify-end bg-black/40 backdrop-blur-sm transition-opacity">
          <div className="w-full max-w-sm bg-white h-full shadow-2xl flex flex-col animate-in slide-in-from-right duration-300">
            
            <div className="flex justify-between items-center p-6 border-b border-gray-100">
              <h3 className="text-xl font-bold text-gray-800">👑 個人儀表板</h3>
              <button onClick={() => setIsProfileOpen(false)} className="w-8 h-8 bg-gray-100 rounded-full flex items-center justify-center text-gray-500 hover:bg-gray-200">✕</button>
            </div>

            <div className="flex px-6 pt-4 space-x-4 border-b border-gray-100">
              <button onClick={() => setProfileTab('wallet')} className={`pb-3 font-bold text-sm transition-colors border-b-2 ${profileTab === 'wallet' ? 'border-amber-500 text-amber-600' : 'border-transparent text-gray-400'}`}>💳 金卡</button>
              <button onClick={() => setProfileTab('settings')} className={`pb-3 font-bold text-sm transition-colors border-b-2 ${profileTab === 'settings' ? 'border-gray-800 text-gray-800' : 'border-transparent text-gray-400'}`}>個人設定</button>
              <button onClick={() => setProfileTab('ledger')} className={`pb-3 font-bold text-sm transition-colors border-b-2 ${profileTab === 'ledger' ? 'border-emerald-500 text-emerald-600' : 'border-transparent text-gray-400'}`}>我的對帳單</button>
            </div>

            <div className="flex-1 overflow-y-auto p-6 bg-gray-50">
              {profileTab === 'wallet' && (
                <div className="space-y-4">
                  {isAdmin && (
                    <div className="bg-white p-4 rounded-2xl shadow-sm border border-red-100 space-y-2">
                      <label className="block text-xs font-bold text-red-700">⚙️ 管理員：選擇球友</label>
                      <select
                        value={walletViewId}
                        onChange={e => { setWalletViewUserId(e.target.value === currentUser.id ? '' : e.target.value); setWalletForm(null); }}
                        className="w-full text-gray-900 bg-white opacity-100 border border-red-200 rounded-xl px-3 py-2 text-sm font-bold focus:outline-none"
                      >
                        {allUsers.map(u => <option key={u.id} value={u.id}>{u.avatar} {u.name}{u.id === currentUser.id ? '（我）' : ''}</option>)}
                      </select>
                      {walletFlip && <div className="text-[10px] text-gray-400">從管理員角度：球友加值＝進帳（紅），扣款＝出帳（綠）</div>}
                    </div>
                  )}

                  <div className="bg-white p-5 rounded-2xl shadow-sm border border-amber-200 text-center">
                    <div className="text-xs font-bold text-gray-500 mb-1">{walletViewUser?.avatar} {walletViewUser?.name} 的金卡餘額</div>
                    <div className="text-3xl font-extrabold text-gray-800">{fmtMoney(walletViewBalance)}</div>
                    <div className="flex space-x-2 mt-4">
                      <button onClick={() => openWalletForm('in', walletViewId)} className="flex-1 py-2.5 bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold rounded-xl text-sm active:scale-95">＋ 加值</button>
                      <button onClick={() => openWalletForm('out', walletViewId)} className="flex-1 py-2.5 bg-red-50 text-red-600 border border-red-200 font-bold rounded-xl text-sm active:scale-95">－ 扣儲值金</button>
                    </div>
                  </div>

                  {walletForm && (
                    <div className="bg-white p-4 rounded-2xl shadow-sm border-2 border-amber-300 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-sm font-bold text-gray-800">{walletForm.id ? '編輯交易' : '新增交易'}</span>
                        <div className="flex rounded-lg overflow-hidden border border-gray-200 text-xs font-bold">
                          <button onClick={() => setWalletForm({ ...walletForm, direction: 'in', category: WALLET_CATEGORIES_IN.includes(walletForm.category) ? walletForm.category : walletDefaultCategory('in') })} className={`px-3 py-1.5 ${walletForm.direction === 'in' ? 'bg-emerald-500 text-white' : 'bg-white text-gray-500'}`}>＋ 加值</button>
                          <button onClick={() => setWalletForm({ ...walletForm, direction: 'out', category: WALLET_CATEGORIES_OUT.includes(walletForm.category) ? walletForm.category : walletDefaultCategory('out') })} className={`px-3 py-1.5 ${walletForm.direction === 'out' ? 'bg-red-500 text-white' : 'bg-white text-gray-500'}`}>－ 扣儲值金</button>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[11px] font-bold text-gray-500 mb-1">日期</label>
                          <input type="date" value={walletForm.date} onChange={e => setWalletForm({ ...walletForm, date: e.target.value })} className="w-full text-gray-900 bg-white opacity-100 border border-gray-200 rounded-lg px-2 py-2 text-sm font-bold focus:outline-none" />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-gray-500 mb-1">金額（整數）</label>
                          <input type="number" inputMode="numeric" min={1} step={1} value={walletForm.amount} onChange={e => setWalletForm({ ...walletForm, amount: e.target.value })} placeholder="例如：1000" className="w-full text-gray-900 bg-white border border-gray-200 rounded-lg px-2 py-2 text-sm font-bold focus:outline-none" />
                        </div>
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-gray-500 mb-1">類別</label>
                        <select value={walletForm.category} onChange={e => setWalletForm({ ...walletForm, category: e.target.value as WalletCategory })} className="w-full text-gray-900 bg-white opacity-100 border border-gray-200 rounded-lg px-2 py-2 text-sm font-bold focus:outline-none">
                          {Array.from(new Set([...(walletForm.direction === 'in' ? WALLET_CATEGORIES_IN : WALLET_CATEGORIES_OUT), ...(walletForm.id ? [walletForm.category] : [])])).map(c => <option key={c} value={c}>{WALLET_CATEGORY_LABEL[c]}</option>)}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-gray-500 mb-1">備註（例如帳號後五碼）</label>
                        <input type="text" value={walletForm.note} onChange={e => setWalletForm({ ...walletForm, note: e.target.value })} className="w-full text-gray-900 bg-white border border-gray-200 rounded-lg px-2 py-2 text-sm font-bold focus:outline-none" />
                      </div>
                      <div className="flex space-x-2">
                        <button onClick={() => setWalletForm(null)} className="flex-1 py-2.5 bg-gray-100 text-gray-600 font-bold rounded-xl text-sm active:scale-95">取消</button>
                        <button onClick={handleSaveWalletForm} className="flex-1 py-2.5 bg-gray-800 text-white font-bold rounded-xl text-sm active:scale-95">儲存</button>
                      </div>
                    </div>
                  )}

                  <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
                    <div className="grid grid-cols-[4.5rem_1fr_3rem_1fr] gap-1 px-3 py-2 bg-gray-50 border-b border-gray-100 text-[11px] font-bold text-gray-500">
                      <span>日期</span><span className="text-right">金額</span><span className="text-center">類別</span><span>備註</span>
                    </div>
                    {walletViewTxs.length === 0 ? (
                      <div className="text-center text-gray-400 py-8 text-sm">尚無交易紀錄</div>
                    ) : walletViewTxs.map((t: any) => {
                      const amt = Number(t.amount) || 0;
                      return (
                        <div key={t.id} className="px-3 py-2 border-b border-gray-50 last:border-0">
                          <div className="grid grid-cols-[4.5rem_1fr_3rem_1fr] gap-1 items-center text-xs">
                            <span className="text-gray-500 font-medium">{typeof t.date === 'string' ? t.date.slice(2) : ''}</span>
                            <span className={`text-right font-extrabold ${amt >= 0 ? posClass : negClass}`}>{amt >= 0 ? '+' : '-'}${Math.abs(amt)}</span>
                            <span className="text-center text-gray-600 font-bold">{WALLET_CATEGORY_LABEL[t.category as WalletCategory] || '其他'}</span>
                            <span className="text-gray-600 break-words">{typeof t.note === 'string' ? t.note : ''}</span>
                          </div>
                          {(canEditTx(t) || canDeleteTx(t)) && (
                            <div className="flex justify-end space-x-2 mt-1">
                              {canEditTx(t) && <button onClick={() => handleEditWalletTx(t)} className="text-[10px] font-bold text-gray-500 bg-gray-100 px-2 py-0.5 rounded active:scale-95">編輯</button>}
                              {canDeleteTx(t) && <button onClick={() => handleDeleteWalletTx(t)} className="text-[10px] font-bold text-red-500 bg-red-50 px-2 py-0.5 rounded active:scale-95">刪除</button>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {isAdmin && (
                    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-4">
                      <div className="text-xs font-bold text-gray-500 mb-2">👥 全體球友餘額（負數在前）</div>
                      <div className="space-y-1">
                        {allBalances.map(({ user: u, balance }) => (
                          <button key={u.id} onClick={() => { setWalletViewUserId(u.id === currentUser.id ? '' : u.id); setWalletForm(null); }} className="w-full flex justify-between items-center text-sm px-2 py-1.5 rounded-lg hover:bg-gray-50 active:scale-[0.99]">
                            <span className="font-bold text-gray-700">{u.avatar} {u.name}</span>
                            <span className={`font-extrabold ${balance < 0 ? 'text-red-500' : 'text-gray-700'}`}>{fmtMoney(balance)}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {profileTab === 'settings' && (
                <div className="space-y-6">
                  <div className="bg-white p-5 rounded-2xl shadow-sm border border-gray-100">
                    <label className="block text-sm font-bold text-gray-700 mb-2">我的暱稱</label>
                    <input 
                      type="text" 
                      value={editName} 
                      onChange={e => setEditName(e.target.value)} 
                      placeholder="輸入你的新暱稱"
                      className="w-full bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-blue-400 font-bold text-gray-800"
                    />
                  </div>
                  <div className="bg-white p-5 rounded-2xl shadow-sm border border-gray-100">
                    <label className="block text-sm font-bold text-gray-700 mb-3">更換代表頭像</label>
                    <div className="grid grid-cols-5 gap-2 h-40 overflow-y-auto pr-2">
                      {availableAvatars.map(animal => (
                        <button key={animal} onClick={() => setEditAvatar(animal)} className={`text-2xl p-2 rounded-xl transition-all ${editAvatar === animal ? 'bg-blue-100 ring-2 ring-blue-400 scale-110' : 'bg-gray-50 hover:bg-gray-100'}`}>
                          {animal}
                        </button>
                      ))}
                      {usedAvatars.map(animal => (
                        <button key={`used-${animal}`} disabled className="text-2xl p-2 rounded-xl bg-gray-50 opacity-20 cursor-not-allowed grayscale">{animal}</button>
                      ))}
                    </div>
                  </div>

                  {/* 收款帳號資訊區塊 */}
                  <div className="bg-white p-5 rounded-2xl shadow-sm border border-gray-100">
                    <label className="block text-sm font-bold text-gray-700 mb-2">
                      🏦 我的收款帳號資訊 (主揪催款用)
                    </label>
                    <textarea
                      rows={3}
                      value={editPaymentInfo}
                      onChange={(e) => setEditPaymentInfo(e.target.value)}
                      placeholder="例如：台新 (812) 2888-xxx-xxx 或 LINE Pay 連結"
                      /* ✨ 關鍵修改：將 text-gray-400 改為 text-gray-800 font-bold，確保填寫的內容清晰易讀 */
                      className="w-full bg-gray-50 border border-gray-200 rounded-xl p-3 text-sm text-gray-800 font-bold placeholder-gray-400 focus:outline-none focus:border-blue-400 transition-colors resize-none"
                    />
                  </div>

                  <button onClick={handleSaveProfile} className="w-full py-4 bg-gray-800 text-white font-bold rounded-2xl shadow-lg active:scale-95 transition-transform">
                    儲存個人資料
                  </button>
                  <div className="mt-8 pt-4 border-t border-gray-100">
                    <button 
                      onClick={handleLogout}
                      className="w-full py-3 bg-gray-100 text-gray-600 font-bold rounded-xl active:scale-95 transition-transform border border-gray-200"
                    >
                      🔄 切換帳號 / 登出
                    </button>
                  </div>
                </div>
              )}

              {profileTab === 'ledger' && (
                <div className="space-y-4">
                  {ongoingLedgers.length === 0 && completedLedgers.length === 0 ? (
                    <div className="text-center text-gray-400 py-10 text-sm border-2 border-dashed border-gray-200 rounded-2xl">
                      你目前還沒有擔任過主揪喔！<br/>趕快去開一團吧！
                    </div>
                  ) : (
                    <>
                      {ongoingLedgers.map(ledger => (
                        <div key={ledger.id} className="bg-white p-4 rounded-2xl shadow-sm border border-orange-200 relative">
                          <div className="flex justify-between items-start mb-3">
                            <div className="cursor-pointer group" onClick={() => jumpToDate(ledger.date, ledger.id)}>
                              <div className="font-bold text-gray-800 text-lg flex items-center group-hover:text-blue-600 transition-colors">
                                {ledger.date.replace('2026-', '')} <span className="ml-1 text-xs bg-gray-100 px-2 py-0.5 rounded text-gray-500">前往日曆 ➔</span>
                              </div>
                              <div className="text-xs text-emerald-600 font-bold mt-0.5">{ledger.event.isPrivate && <LockIcon className="mr-1" />}{ledger.event.venue?.name} {teamTimeLabel(ledger.event)}</div>
                            </div>
                            <div className="text-right">
                              <div className="text-xs text-gray-500">預收總額</div>
                              <div className="font-bold text-gray-800">${ledger.event.totalPrice}</div>
                            </div>
                          </div>

                          <div className="mb-4">
                            <div className="flex justify-between text-xs font-bold mb-1">
                              <span className="text-emerald-600">已收 ${ledger.totalCollected}</span>
                              <span className="text-orange-500">尚缺 ${ledger.event.totalPrice - ledger.totalCollected}</span>
                            </div>
                            <div className="w-full h-2 bg-gray-100 rounded-full overflow-hidden">
                              <div className="h-full bg-emerald-500 rounded-full transition-all" style={{ width: `${(ledger.totalCollected / ledger.event.totalPrice) * 100}%` }}></div>
                            </div>
                          </div>

                          <div className="bg-gray-50 rounded-xl p-3">
                          <div className="text-xs font-bold text-gray-500 mb-2 flex items-center justify-between">
                              <div className="flex items-center space-x-2">
                                <span>👀 款項核銷清單</span>
                                {/* ✨ 加上催款複製按鈕 */}
                                <button onClick={() => handleCopyText(getPaymentMsg(ledger.date, ledger.event))} className="text-[10px] bg-white border border-gray-300 px-2 py-0.5 rounded shadow-sm text-gray-600 active:scale-95 flex items-center">
                                  📋 複製催款
                                </button>
                              </div>
                              <span className="text-[10px] bg-white px-2 py-0.5 rounded border shadow-sm">全程每人 ${ledger.pricePerPerson}</span>
                            </div>
                            
                            <div className="space-y-2">
                              {[...ledger.otherPlayers].sort((x: any, y: any) => {
                                const px = isPlayerPaid(ledger.event, x, allUsers), py = isPlayerPaid(ledger.event, y, allUsers);
                                return px === py ? 0 : px ? 1 : -1;
                              }).map((p: any) => {
                                const paid = isPlayerPaid(ledger.event, p, allUsers);
                                const exempt = isMutualExempt(ledger.event, p, allUsers);
                                return (
                                <div key={p.id} className="flex justify-between items-center text-sm bg-white p-2 rounded-lg border border-gray-100 shadow-sm">
                                  <div className="flex items-center space-x-2">
                                    <span>{p.avatar}</span>
                                    <span className={`font-medium ${paid ? 'text-gray-400 line-through' : 'text-gray-700'}`}>
                                      {p.name} <span className="text-xs">(+{p.count}){!ledger.feeInfo.isFull(p) && ` ${fmtRange(ledger.feeInfo.getRange(p))}`}</span>
                                    </span>
                                  </div>
                                  <div className="flex items-center space-x-3">
                                    <span className={`font-bold ${paid ? 'text-gray-400' : 'text-red-500'}`}>${ledger.feeInfo.getPlayerFee(p)}</span>
                                    {exempt ? (
                                      <span className="px-2 py-1 rounded text-[10px] font-bold bg-emerald-50 text-emerald-600 border border-emerald-200">已付</span>
                                    ) : (
                                      <button
                                        onClick={() => handleTogglePayment(ledger.id, p.id, paid)}
                                        className={`px-3 py-1 rounded text-xs font-bold active:scale-95 transition-all ${
                                          paid
                                            ? 'bg-gray-100 text-gray-500 border border-gray-200'
                                            : 'bg-emerald-50 text-emerald-600 border border-emerald-200'
                                        }`}
                                      >
                                        {paid ? (p.payMethod === 'wallet' ? '取消（儲值）' : '取消') : '核銷'}
                                      </button>
                                    )}
                                  </div>
                                </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      ))}

                      {completedLedgers.length > 0 && (
                        <div className="mt-8 border-t border-gray-200 pt-6">
                          <h4 className="text-sm font-bold text-gray-400 mb-4 flex items-center"><span className="mr-2">✅</span> 已結清的歷史帳單</h4>
                          <div className="space-y-3">
                            {completedLedgers.map(ledger => (
                              <div key={ledger.id} className="bg-gray-100 p-3 rounded-xl flex justify-between items-center opacity-60 hover:opacity-100 transition-opacity cursor-pointer" onClick={() => jumpToDate(ledger.date, ledger.id)}>
                                <div>
                                  <div className="font-bold text-gray-500 flex items-center">
                                    {ledger.date.replace('2026-', '')} <span className="ml-2 text-[10px] bg-white px-1.5 rounded text-gray-400">查看 ➔</span>
                                  </div>
                                  <div className="text-xs text-gray-400 mt-0.5">{ledger.event.isPrivate && <LockIcon className="mr-1" />}{ledger.event.venue?.name} {teamTimeLabel(ledger.event)}</div>
                                </div>
                                <div className="text-emerald-600 font-bold text-sm">
                                  已收齊 ${ledger.event.totalPrice}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

          </div>
        </div>
      )}
      {/* ✨ 多選模式：懸浮確認按鈕 */}
      {isMultiSelectMode && multiSelectedDates.length > 0 && (
        <div className="fixed bottom-6 left-1/2 transform -translate-x-1/2 w-[90%] max-w-md z-40 animate-in slide-in-from-bottom-6">
          <button 
            onClick={handleMultiSubmit} 
            className="w-full py-4 bg-blue-500 text-white font-bold rounded-2xl shadow-2xl active:scale-95 transition-transform flex items-center justify-center space-x-2 text-lg"
          >
            <span>🚀 確定報名 (共 {multiSelectedDates.length} 天)</span>
          </button>
        </div>
      )}

    </main>
  );
}
