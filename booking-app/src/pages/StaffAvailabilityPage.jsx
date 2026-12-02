import React, { useState, useEffect, useMemo } from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Users,
  Clock,
  Building,
  AlertCircle,
  CheckCircle2,
  X,
  Maximize2,
  Minimize2,
  User,
  ListFilter
} from 'lucide-react';
import {
  getAvailabilityMonth,
  getRoomAvailabilityForDay
} from '../../../shared/roomAvailability.mjs';
import { API_BASE } from '../apiConfig.js';
import { getRoomImageUrl } from '../utils/roomImageHelper';
import {
  STAFF_STATUS_LABELS,
  getStaffBangkokClock,
  evaluateStaffRoomDayAvailability,
  evaluateStaffCalendarDayState,
  validateStaffBookingTimeWindow
} from '../utils/staffAvailabilityState.mjs';
import './StaffAvailabilityPage.css';

// Internal Builtland departments
const BUILTLAND_DEPARTMENTS = [
  'ฝ่ายการเงินและบัญชี',
  'ฝ่ายขายและการตลาด',
  'ฝ่ายทรัพยากรบุคคลและธุรการ (HR)',
  'ฝ่ายเทคโนโลยีสารสนเทศ (IT)',
  'ฝ่ายบริหารโครงการและก่อสร้าง',
  'สำนักกรรมการผู้จัดการ / ผู้บริหาร'
];

// Weekday names for 7-column calendar (Mon -> Sun)
const WEEKDAYS = ['จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.', 'อา.'];
const WEEKDAYS_FULL = ['จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์', 'อาทิตย์'];

// Room sorting helper according to room number:
// 1. Pluto (201)
// 2. Jupiter (300)
// 3. Jupiter & Co-Working
// 4. Mars (301)
// 5. Mercury (302)
// 6. Saturn (303)
// 7. Venus (304)
// 8. Uranus (305)
// 9. Neptune (306)
// 10. เหมาโซน Co-working
function getRoomSortKey(r) {
  const name = (r?.name || '').trim();
  const lower = name.toLowerCase();

  // 1. เหมาโซน Co-working / Whole zone package always goes last
  if (name.includes('เหมาโซน') || (lower.includes('co-working') && !lower.includes('jupiter'))) {
    return { num: 999999, sub: 99, name };
  }

  // 2. Jupiter handling: treat as 300 even if no number in name
  let num = null;
  const match = name.match(/\d+/);
  if (match) {
    num = parseInt(match[0], 10);
  } else if (lower.includes('jupiter')) {
    num = 300;
  } else {
    num = 999000;
  }

  // 3. Sub-rank: standalone room comes before combo package (& Co-Working)
  let sub = 0;
  if (lower.includes('&') || lower.includes('co-working')) {
    sub = 1;
  }

  return { num, sub, name };
}

function sortRoomsByNumber(roomList) {
  return [...roomList].sort((a, b) => {
    const keyA = getRoomSortKey(a);
    const keyB = getRoomSortKey(b);
    if (keyA.num !== keyB.num) return keyA.num - keyB.num;
    if (keyA.sub !== keyB.sub) return keyA.sub - keyB.sub;
    return keyA.name.localeCompare(keyB.name, 'th');
  });
}

// Booker type resolution helper (customer_type takes strict priority over booking_channel/source)
function resolveBookerTypeClient(item) {
  const cType = (item.customer_type || '').toLowerCase().trim();
  const bSource = (item.booking_source || '').toLowerCase().trim();
  const bChannel = (item.booking_channel || '').toLowerCase().trim();
  const dept = (item.internal_department || item.department || '').trim();

  // 1. Check explicit system customer_type FIRST (e.g. Basecamp via POS stays "ลูกค้าชั้น 4")
  if (cType === 'builtland') {
    return { type: 'พนักงาน Builtland', code: 'builtland' };
  }
  if (cType === 'basecamp') {
    return { type: 'ลูกค้าชั้น 4', code: 'basecamp' };
  }
  if (cType === 'shop') {
    return { type: 'ลูกค้าห้อง Shop', code: 'shop' };
  }
  if (cType === 'ondemand' || cType === 'on_demand' || cType === 'on-demand') {
    return { type: 'ลูกค้า Ondemand', code: 'ondemand' };
  }
  const externalTypes = ['general', 'walkin', 'walk_in', 'vip_corp', 'corporate', 'external', 'online', 'customer'];
  if (externalTypes.includes(cType)) {
    return { type: 'ลูกค้าภายนอก', code: 'external' };
  }

  // 2. If server already resolved a specific booker_type_code, honor it
  if (item.booker_type && item.booker_type_code) {
    const serverCode = String(item.booker_type_code).toLowerCase().trim();
    if (serverCode === 'basecamp') return { type: 'ลูกค้าชั้น 4', code: 'basecamp' };
    if (serverCode === 'shop') return { type: 'ลูกค้าห้อง Shop', code: 'shop' };
    if (serverCode === 'ondemand') return { type: 'ลูกค้า Ondemand', code: 'ondemand' };
    if (serverCode === 'builtland') return { type: 'พนักงาน Builtland', code: 'builtland' };
    if (serverCode === 'external') return { type: 'ลูกค้าภายนอก', code: 'external' };
    return { type: item.booker_type, code: serverCode };
  }

  // 3. Fallback to booking_source / booking_channel only when customer_type is missing
  if (bSource === 'staff' || bChannel === 'staff_calendar') {
    return { type: 'พนักงาน Builtland', code: 'builtland' };
  }
  const externalChannels = ['line_oa', 'line', 'walkin', 'walk_in', 'online'];
  if (externalChannels.includes(bChannel) || externalChannels.includes(bSource)) {
    return { type: 'ลูกค้าภายนอก', code: 'external' };
  }
  if (dept && dept !== '-' && !['walkin', 'online', 'general'].includes(dept.toLowerCase())) {
    return { type: 'พนักงาน Builtland', code: 'builtland' };
  }

  // 4. Fallback for legacy/incomplete records without guessing
  return { type: 'ไม่ระบุประเภท', code: 'unknown' };
}

// Primary line label in Monthly Calendar:
// - Builtland (POS or /staff-booking): real booker name (fallback "พนักงาน Builtland")
// - Basecamp -> "ลูกค้าชั้น 4"
// - Shop -> "ลูกค้าห้อง Shop"
// - Ondemand -> "ลูกค้า Ondemand"
// - General LINE OA / Walk-in -> "ลูกค้าภายนอก"
// - Legacy/incomplete -> "ไม่ระบุประเภท"
function getMonthlyEventPrimaryLabel(ev) {
  if (ev.booker_type_code === 'builtland') {
    const realName = (ev.customer_name || '').trim();
    return realName || 'พนักงาน Builtland';
  }
  return ev.booker_type || 'ไม่ระบุประเภท';
}

// Status computation (Bangkok time + POS confirmed checkin/checkout)
function computeEventStatus(item, currentBangkokIso) {
  const cs = (item.checkin_status || '').toLowerCase().trim();
  if (cs === 'checked_in') {
    return { label: 'กำลังใช้งาน', code: 'in_use', isActual: true };
  }
  if (cs === 'checked_out' || cs === 'completed') {
    return { label: 'ใช้งานเสร็จแล้ว', code: 'completed', isActual: true };
  }

  const sIso = (item.start || item.start_iso || '').replace(' ', 'T').slice(0, 19);
  const eIso = (item.end || item.end_iso || '').replace(' ', 'T').slice(0, 19);

  if (!sIso || !eIso) {
    return { label: 'ยังไม่ถึงเวลา', code: 'upcoming', isActual: false };
  }

  if (currentBangkokIso < sIso) {
    return { label: 'ยังไม่ถึงเวลา', code: 'upcoming', isActual: false };
  } else if (currentBangkokIso >= sIso && currentBangkokIso < eIso) {
    return { label: 'อยู่ในช่วงใช้งาน', code: 'in_slot', isActual: false };
  } else {
    return { label: 'สิ้นสุดตามเวลา', code: 'ended', isActual: false };
  }
}

function roomDay(monthKey, dayNum) {
  return `${monthKey}-${String(dayNum).padStart(2, '0')}`;
}

const dateFormat = new Intl.DateTimeFormat('th-TH', {
  weekday: 'long',
  year: 'numeric',
  month: 'long',
  day: 'numeric'
});

function getStaffAuthToken() {
  try {
    return localStorage.getItem('token') ||
           localStorage.getItem('pos_token') ||
           localStorage.getItem('staff_token') ||
           sessionStorage.getItem('token') ||
           '';
  } catch (_) {
    return '';
  }
}

export default function StaffAvailabilityPage({ onNavigateToPos = null } = {}) {
  // Live Asia/Bangkok clock timestamp (ticks periodically and on tab focus so calendar & cards stay in sync past cutoff)
  const [bangkokNowMs, setBangkokNowMs] = useState(() => Date.now());
  const bangkokClock = useMemo(() => getStaffBangkokClock(bangkokNowMs), [bangkokNowMs]);
  const today = bangkokClock.dateIso;
  const todayMonthKey = bangkokClock.monthKey;
  const bangkokNowIso = bangkokClock.currentIso;
  const [currentMonthKey, setCurrentMonthKey] = useState(() => getStaffBangkokClock().monthKey);

  // Selected date for inline week accordion (null = collapsed initially)
  const [selectedDate, setSelectedDate] = useState(null);

  // Today's schedule collapse/expand state:
  // Desktop: default open (true)
  // Mobile: default collapsed (false)
  const [isTodayOpen, setIsTodayOpen] = useState(() => {
    if (typeof window !== 'undefined') {
      return window.innerWidth >= 900;
    }
    return true;
  });

  // View switch: false = Home view (Two-Column with Accordion), true = POS Monthly Calendar view
  const [isPosCalendarView, setIsPosCalendarView] = useState(false);
  const [savedDateBeforePosView, setSavedDateBeforePosView] = useState(null);

  // Booking Popup Modal (Desktop) / Bottom Sheet (Mobile)
  const [bookingModalRoom, setBookingModalRoom] = useState(null);

  // Day Bookings Detail Modal (for "ดูเพิ่มเติม" in POS calendar view)
  const [dayBookingsModalDate, setDayBookingsModalDate] = useState(null);

  // Single Event Detail Modal / Bottom Sheet (when clicking a booking chip in POS calendar view)
  const [selectedEventDetail, setSelectedEventDetail] = useState(null);

  // Form states (kept across conflict/refresh)
  const [departmentsList, setDepartmentsList] = useState(BUILTLAND_DEPARTMENTS);
  const [customerName, setCustomerName] = useState('');
  const [department, setDepartment] = useState(BUILTLAND_DEPARTMENTS[0]);
  const [selectedIntervalIndex, setSelectedIntervalIndex] = useState(0);
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');

  // Fetch centralized active departments
  useEffect(() => {
    const fetchDepartments = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/public/departments`);
        if (res.ok) {
          const data = await res.json();
          if (data && Array.isArray(data.departments) && data.departments.length > 0) {
            const names = data.departments.map(d => d.name);
            setDepartmentsList(names);
            setDepartment(prev => (names.includes(prev) ? prev : names[0]));
          }
        }
      } catch (e) {
        console.warn('Could not fetch dynamic departments:', e);
      }
    };
    fetchDepartments();
  }, []);

  // Booking result & UI feedback states
  const [submitting, setSubmitting] = useState(false);
  const [bookingError, setBookingError] = useState(null);
  const [bookingSuccess, setBookingSuccess] = useState(null);

  // Data fetching states
  const [requestVersion, setRequestVersion] = useState(0);

  // 15-second interval ticker to recalculate booking cutoff & status while page stays open
  useEffect(() => {
    const timer = setInterval(() => {
      setBangkokNowMs(Date.now());
    }, 15000);
    return () => clearInterval(timer);
  }, []);

  // Recalculate status immediately and refetch latest POS data when returning to tab
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        setBangkokNowMs(Date.now());
        setRequestVersion(v => v + 1);
      }
    };
    const handleFocus = () => {
      setBangkokNowMs(Date.now());
      setRequestVersion(v => v + 1);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
    };
  }, []);

  // Periodic polling every 60s while tab is visible to reflect POS changes (new bookings, reschedules, cancellations)
  useEffect(() => {
    const pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        setRequestVersion(v => v + 1);
      }
    }, 60000);
    return () => clearInterval(pollTimer);
  }, []);
  const [availabilityData, setAvailabilityData] = useState(null);
  const [todayAvailabilityData, setTodayAvailabilityData] = useState(null);
  const [roomsMetadata, setRoomsMetadata] = useState([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState(false);

  const month = useMemo(() => getAvailabilityMonth(currentMonthKey), [currentMonthKey]);

  const monthDisplay = useMemo(() => {
    if (!currentMonthKey) return '';
    const [y, m] = currentMonthKey.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1, 1));
    return new Intl.DateTimeFormat('th-TH', { month: 'long', year: 'numeric' }).format(d);
  }, [currentMonthKey]);

  // Fetch rooms metadata (images, capacities, descriptions)
  useEffect(() => {
    let active = true;
    const fetchRooms = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/public/rooms`);
        if (res.ok) {
          const data = await res.json();
          if (active && Array.isArray(data)) {
            setRoomsMetadata(data);
          }
        }
      } catch (err) {
        console.error('Failed to load rooms metadata:', err);
      }
    };
    fetchRooms();
    return () => { active = false; };
  }, []);

  // Helper to fetch monthly availability: queries staff endpoint if token exists, falls back cleanly to public endpoint
  const fetchMonthAvailability = async (monthKey, signal) => {
    const token = getStaffAuthToken();
    if (token) {
      try {
        const staffRes = await fetch(`${API_BASE}/api/staff/rooms/availability-month?month=${monthKey}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal
        });
        if (staffRes.ok) {
          const staffData = await staffRes.json();
          if (staffData.month === monthKey && Array.isArray(staffData.intervals)) {
            return staffData;
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    // Public endpoint (zero PII)
    const pubRes = await fetch(`${API_BASE}/api/public/rooms/availability-month?month=${monthKey}`, {
      signal
    });
    if (!pubRes.ok) throw new Error('Availability request failed');
    return await pubRes.json();
  };

  // Fetch monthly availability intervals for current calendar month
  useEffect(() => {
    const controller = new AbortController();
    const loadAvailability = async () => {
      setLoading(true);
      setFetchError(false);
      try {
        const data = await fetchMonthAvailability(currentMonthKey, controller.signal);
        if (data.month !== currentMonthKey || !Array.isArray(data.rooms) || !Array.isArray(data.intervals)) {
          throw new Error('Invalid availability response');
        }
        if (!controller.signal.aborted) {
          setAvailabilityData(data);
          setLoading(false);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setFetchError(true);
          setLoading(false);
        }
      }
    };
    loadAvailability();
    return () => controller.abort();
  }, [currentMonthKey, requestVersion]);

  // Dedicated independent fetch for today's month availability (pins "ตารางจองวันนี้" to today even when navigating other months)
  useEffect(() => {
    let active = true;
    const loadTodayAvailability = async () => {
      try {
        const data = await fetchMonthAvailability(todayMonthKey);
        if (active && Array.isArray(data?.intervals)) {
          setTodayAvailabilityData(data);
        }
      } catch (err) {
        console.error('Failed to load today availability:', err);
      }
    };
    loadTodayAvailability();
    return () => { active = false; };
  }, [todayMonthKey, requestVersion]);

  // Sync todayAvailabilityData whenever currentMonthKey is todayMonthKey and availabilityData finishes loading
  useEffect(() => {
    if (currentMonthKey === todayMonthKey && availabilityData) {
      setTodayAvailabilityData(availabilityData);
    }
  }, [currentMonthKey, todayMonthKey, availabilityData]);

  // Merge room list with metadata (image_url, capacity) and sort by room number
  const rooms = useMemo(() => {
    const rawList = availabilityData?.rooms || roomsMetadata;
    const merged = rawList.map(r => {
      const meta = roomsMetadata.find(m => m.id === r.id);
      return {
        ...r,
        image_url: meta?.image_url || r.image_url || null,
        capacity: meta?.capacity || r.capacity || 10,
        description: meta?.description || r.description || ''
      };
    });
    return sortRoomsByNumber(merged);
  }, [availabilityData, roomsMetadata]);

  // Room lookup map
  const roomMap = useMemo(() => {
    const map = new Map();
    rooms.forEach(r => map.set(r.id, r));
    return map;
  }, [rooms]);

  // Calculate day-by-day room availability using agreed 30-minute cleaning buffer
  const calculateDayAvailability = (dateStr, roomId) => {
    if (!availabilityData) return { ranges: [], status: 'free' };
    const bookings = availabilityData.intervals.filter(i => i.room_id === roomId);
    const bufferMins = 30;
    return getRoomAvailabilityForDay(dateStr, bookings, bufferMins);
  };

  // Rooms list with availability for the currently selected date (synchronized with live Bangkok clock)
  const selectedDayRooms = useMemo(() => {
    if (!selectedDate || !rooms.length) return [];

    return rooms.map(rm => {
      const dayAvail = calculateDayAvailability(selectedDate, rm.id);
      const evaluated = evaluateStaffRoomDayAvailability(selectedDate, dayAvail, bangkokClock);
      return {
        ...rm,
        ...evaluated
      };
    });
  }, [selectedDate, rooms, availabilityData, bangkokClock]);

  // Today's Bookings list (strictly pinned to bangkokToday() regardless of calendar date/month selection)
  const todayBookings = useMemo(() => {
    const data = todayAvailabilityData || (currentMonthKey === todayMonthKey ? availabilityData : null);
    if (!data?.intervals) return [];
    const list = [];
    for (const item of data.intervals) {
      const dateKey = (item.start || '').slice(0, 10);
      if (dateKey === today) {
        const rm = roomMap.get(item.room_id);
        const sT = (item.start || '').includes('T') ? item.start.split('T')[1].substring(0, 5) : (item.start || '').substring(0, 5);
        const eT = (item.end || '').includes('T') ? item.end.split('T')[1].substring(0, 5) : (item.end || '').substring(0, 5);
        const bookerTypeObj = resolveBookerTypeClient(item);
        const statusObj = computeEventStatus(item, bangkokNowIso);
        list.push({
          room_id: item.room_id,
          room_name: rm?.name || `ห้อง ${item.room_id}`,
          start_time: sT,
          end_time: eT,
          customer_name: item.customer_name || '',
          department: item.internal_department || item.department || '',
          customer_type: item.customer_type,
          booker_type: bookerTypeObj.type,
          booker_type_code: bookerTypeObj.code,
          current_status: statusObj.label,
          status_code: statusObj.code,
          checkin_status: item.checkin_status,
          start_iso: item.start,
          end_iso: item.end
        });
      }
    }
    list.sort((a, b) => a.start_time.localeCompare(b.start_time) || a.room_name.localeCompare(b.room_name));
    return list;
  }, [todayAvailabilityData, availabilityData, currentMonthKey, todayMonthKey, today, roomMap, bangkokNowIso]);

  // Build calendar weeks (chunks of 7) using the exact same Bangkok cutoff & room rules as cards
  const calendarWeeks = useMemo(() => {
    if (!month) return [];
    const daysInMonth = month.days;
    const firstDay = month.firstWeekday;

    const cells = [];
    for (let i = 0; i < firstDay; i++) {
      cells.push(null);
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = roomDay(currentMonthKey, d);
      const rawRoomAvails = (rooms.length > 0 && availabilityData)
        ? rooms.map(rm => calculateDayAvailability(dateStr, rm.id))
        : [];
      const dayState = evaluateStaffCalendarDayState(dateStr, rawRoomAvails, bangkokClock);
      cells.push({
        dayNumber: d,
        date: dateStr,
        ...dayState
      });
    }

    const weeks = [];
    for (let i = 0; i < cells.length; i += 7) {
      weeks.push(cells.slice(i, i + 7));
    }
    return weeks;
  }, [month, currentMonthKey, rooms, availabilityData, bangkokClock]);

  // Booked events mapped by day for POS monthly calendar view
  const monthEventsByDay = useMemo(() => {
    if (!availabilityData?.intervals) return {};
    const map = {};
    for (const item of availabilityData.intervals) {
      const dateKey = (item.start || '').slice(0, 10);
      if (!dateKey) continue;
      if (!map[dateKey]) map[dateKey] = [];
      const rm = roomMap.get(item.room_id);
      const sT = (item.start || '').includes('T') ? item.start.split('T')[1].substring(0, 5) : (item.start || '').substring(0, 5);
      const eT = (item.end || '').includes('T') ? item.end.split('T')[1].substring(0, 5) : (item.end || '').substring(0, 5);
      const bookerTypeObj = resolveBookerTypeClient(item);
      const statusObj = computeEventStatus(item, bangkokNowIso);
      map[dateKey].push({
        room_id: item.room_id,
        room_name: rm?.name || `ห้อง ${item.room_id}`,
        room_capacity: rm?.capacity || 10,
        start_time: sT,
        end_time: eT,
        customer_name: item.customer_name || '',
        department: item.internal_department || item.department || '',
        booker_type: bookerTypeObj.type,
        booker_type_code: bookerTypeObj.code,
        current_status: statusObj.label,
        status_code: statusObj.code,
        checkin_status: item.checkin_status,
        start_iso: item.start,
        end_iso: item.end
      });
    }
    Object.keys(map).forEach(d => {
      map[d].sort((a, b) => a.start_time.localeCompare(b.start_time) || a.room_name.localeCompare(b.room_name));
    });
    return map;
  }, [availabilityData, roomMap, bangkokNowIso]);

  // Group real bookings by room for "ดูเพิ่มเติม" modal (no buffer rows)
  const dayBookingsGrouped = useMemo(() => {
    if (!dayBookingsModalDate || !monthEventsByDay[dayBookingsModalDate]) return [];
    const events = monthEventsByDay[dayBookingsModalDate];
    const groupMap = new Map();
    for (const ev of events) {
      if (!groupMap.has(ev.room_id)) {
        groupMap.set(ev.room_id, {
          room_id: ev.room_id,
          room_name: ev.room_name,
          room_capacity: ev.room_capacity,
          bookings: []
        });
      }
      groupMap.get(ev.room_id).bookings.push(ev);
    }

    for (const grp of groupMap.values()) {
      grp.bookings.sort((a, b) => a.start_time.localeCompare(b.start_time) || a.room_name.localeCompare(b.room_name));
    }

    return Array.from(groupMap.values()).sort((a, b) => a.room_name.localeCompare(b.room_name));
  }, [dayBookingsModalDate, monthEventsByDay]);

  // Active intervals of room selected for booking modal
  const activeIntervals = useMemo(() => {
    if (!bookingModalRoom || !bookingModalRoom.ranges?.length) return [];
    return bookingModalRoom.ranges;
  }, [bookingModalRoom]);

  const currentInterval = activeIntervals[selectedIntervalIndex] || activeIntervals[0] || null;

  // Time slots within current interval (recalculated live with Bangkok clock)
  const availableTimeSlots = useMemo(() => {
    if (!currentInterval || !selectedDate) return { startTimes: [], endTimes: [] };
    if (selectedDate < today || (selectedDate === today && bangkokClock.isTodayBookingClosed)) {
      return { startTimes: [], endTimes: [] };
    }
    const [startH, startM] = currentInterval.start.split(':').map(Number);
    const [endH, endM] = currentInterval.end.split(':').map(Number);

    const startTotal = startH * 60 + startM;
    const endTotal = endH * 60 + endM;

    let minStartMins = startTotal;
    if (selectedDate === today) {
      minStartMins = Math.max(startTotal, bangkokClock.nextFutureMins);
    }

    const startTimes = [];
    for (let t = minStartMins; t < endTotal; t += 30) {
      const h = String(Math.floor(t / 60)).padStart(2, '0');
      const m = String(t % 60).padStart(2, '0');
      startTimes.push(`${h}:${m}`);
    }

    let endTimes = [];
    if (startTime && startTimes.includes(startTime)) {
      const [curSH, curSM] = startTime.split(':').map(Number);
      const curSTotal = curSH * 60 + curSM;
      for (let t = curSTotal + 30; t <= endTotal; t += 30) {
        const h = String(Math.floor(t / 60)).padStart(2, '0');
        const m = String(t % 60).padStart(2, '0');
        endTimes.push(`${h}:${m}`);
      }
    }

    return { startTimes, endTimes };
  }, [currentInterval, startTime, selectedDate, today, bangkokClock]);

  // Live modal notice if clock crosses cutoff or selected slot passes while modal is open
  const modalTimeNotice = useMemo(() => {
    if (!bookingModalRoom || !selectedDate) return null;
    if (selectedDate < today) return STAFF_STATUS_LABELS.PAST_DATE;
    if (selectedDate === today && bangkokClock.isTodayBookingClosed) return STAFF_STATUS_LABELS.CLOSED_TODAY;
    if (selectedDate === today) {
      if (availableTimeSlots.startTimes.length === 0) return STAFF_STATUS_LABELS.SLOT_PASSED;
      if (startTime && !availableTimeSlots.startTimes.includes(startTime)) return STAFF_STATUS_LABELS.SLOT_PASSED;
    }
    return null;
  }, [bookingModalRoom, selectedDate, today, bangkokClock, availableTimeSlots.startTimes, startTime]);

  // Reset or initialize start/end time when booking room or interval changes
  useEffect(() => {
    if (currentInterval) {
      setStartTime(currentInterval.start);
      const [sH, sM] = currentInterval.start.split(':').map(Number);
      const [eH, eM] = currentInterval.end.split(':').map(Number);
      const defaultEndTotal = Math.min(sH * 60 + sM + 60, eH * 60 + eM);
      const defH = String(Math.floor(defaultEndTotal / 60)).padStart(2, '0');
      const defM = String(defaultEndTotal % 60).padStart(2, '0');
      setEndTime(`${defH}:${defM}`);
    } else {
      setStartTime('');
      setEndTime('');
    }
  }, [bookingModalRoom, selectedIntervalIndex]);

  // Month navigation
  const changeMonth = (offset) => {
    const target = getAvailabilityMonth(currentMonthKey, offset);
    if (target) {
      setCurrentMonthKey(target.month);
      setSelectedDate(null);
      setBookingError(null);
      setBookingSuccess(null);
    }
  };

  const jumpToToday = () => {
    setCurrentMonthKey(today.slice(0, 7));
    setSelectedDate(today);
    setBookingError(null);
    setBookingSuccess(null);
  };

  // Toggle date in home view (inline week accordion; past dates blocked)
  const handleToggleDate = (dateStr) => {
    if (!dateStr || dateStr < today) return;
    setBookingError(null);
    setBookingSuccess(null);
    if (selectedDate === dateStr) {
      setSelectedDate(null);
    } else {
      setSelectedDate(dateStr);
    }
  };

  // Switch to POS monthly calendar view (preserves current selected date)
  const handleOpenPosView = () => {
    setSavedDateBeforePosView(selectedDate);
    setIsPosCalendarView(true);
  };

  // Return from POS monthly view to Home view (restores saved date prior to opening)
  const handleClosePosView = () => {
    setIsPosCalendarView(false);
    if (savedDateBeforePosView) {
      setSelectedDate(savedDateBeforePosView);
      setCurrentMonthKey(savedDateBeforePosView.slice(0, 7));
    }
  };

  // Click date in POS monthly calendar -> return to Home view and expand panel (ignore past dates)
  const handleSelectDateFromPosCalendar = (dateStr) => {
    if (!dateStr || dateStr < today) return;
    setCurrentMonthKey(dateStr.slice(0, 7));
    setSelectedDate(dateStr);
    setIsPosCalendarView(false);
  };

  // Open booking popup for room
  const handleOpenBookingModal = (roomItem) => {
    if (!selectedDate || selectedDate < today) return;
    if (selectedDate === today && bangkokClock.isTodayBookingClosed) return;
    if (roomItem.status === 'full' || roomItem.status === 'closed_today' || roomItem.status === 'past' || !roomItem.ranges?.length) return;
    setBookingError(null);
    setBookingSuccess(null);
    setSelectedIntervalIndex(0);
    setBookingModalRoom(roomItem);
  };

  // Close booking popup
  const handleCloseBookingModal = () => {
    setBookingModalRoom(null);
    setBookingError(null);
    setBookingSuccess(null);
  };

  // Handle booking form submission
  const handleBookingSubmit = async (e) => {
    e.preventDefault();
    const nowMs = Date.now();
    const freshClock = getStaffBangkokClock(nowMs);
    setBangkokNowMs(nowMs);

    const timeCheck = validateStaffBookingTimeWindow(selectedDate, startTime, endTime, freshClock);
    if (!timeCheck.ok) {
      setBookingError(timeCheck.message);
      return;
    }

    if (!bookingModalRoom || !selectedDate || !startTime || !endTime || !customerName.trim() || !department.trim()) {
      setBookingError('กรุณากรอกข้อมูลให้ครบถ้วน');
      return;
    }

    // Client-side overlap + fixed 30-min cleaning buffer check
    const [reqSH, reqSM] = startTime.split(':').map(Number);
    const [reqEH, reqEM] = endTime.split(':').map(Number);
    const reqStartMins = reqSH * 60 + reqSM;
    const reqEndMins = reqEH * 60 + reqEM;
    const bufferMins = 30;
    const dayRoomEvents = (monthEventsByDay[selectedDate] || []).filter(
      (ev) => String(ev.room_id) === String(bookingModalRoom.id)
    );
    const hasLocalConflict = dayRoomEvents.some((ev) => {
      const [evSH, evSM] = String(ev.start_time || '').split(':').map(Number);
      const [evEH, evEM] = String(ev.end_time || '').split(':').map(Number);
      const evStartMins = evSH * 60 + evSM;
      const evEndMins = evEH * 60 + evEM;
      return reqStartMins < (evEndMins + bufferMins) && (reqEndMins + bufferMins) > evStartMins;
    });
    if (hasLocalConflict) {
      setBookingError('ไม่สามารถจองช่วงเวลานี้ได้ กรุณาเลือกเวลาอื่น');
      return;
    }

    setSubmitting(true);
    setBookingError(null);
    setBookingSuccess(null);

    try {
      const res = await fetch(`${API_BASE}/api/public/rooms/staff-booking`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room_id: bookingModalRoom.id,
          date: selectedDate,
          start_time: startTime,
          end_time: endTime,
          customer_name: customerName.trim(),
          department: department.trim()
        })
      });

      const result = await res.json();
      if (!res.ok) {
        if (res.status === 409) {
          setBookingError('ไม่สามารถจองช่วงเวลานี้ได้ กรุณาเลือกเวลาอื่น');
        } else {
          setBookingError(result.error || 'ไม่สามารถจองช่วงเวลานี้ได้ กรุณาเลือกเวลาอื่น');
        }
        // Refresh room availability while keeping customerName and department intact in state!
        setRequestVersion(v => v + 1);
        return;
      }

      // Successful booking!
      setBookingSuccess(result);
      setRequestVersion(v => v + 1);
      setStartTime('');
      setEndTime('');
    } catch (err) {
      setBookingError('เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์ กรุณาลองใหม่อีกครั้ง');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="staff-booking-page">
      {/* Top Header - Clean branding without duplicate monthly buttons */}
      <header className="staff-header">
        <div className="staff-header__inner">
          <div className="staff-header__left">
            <img src="/BWORK-LOGO.png" alt="B-WORK" className="staff-header__logo" />
            <div className="staff-header__titles">
              <h1 className="staff-header__title">BWORK Booking</h1>
              <span className="staff-header__tag">สำหรับพนักงาน</span>
            </div>
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <div className="staff-container">
        {isPosCalendarView ? (
          /* =========================================================================
             VIEW 2: POS MONTHLY CALENDAR VIEW (ดูตารางการจองรายเดือน)
             ========================================================================= */
          <section className="staff-pos-section" aria-label="ตารางจองห้องประชุมรายเดือนแบบ POS">
            <div className="staff-pos-cal-card">
              {/* POS Month Navigation Bar - Desktop (min-width: 900px) */}
              <div className="staff-pos-nav staff-pos-nav--desktop">
                <div className="staff-pos-nav__title-group">
                  <Calendar size={22} className="staff-pos-nav__icon" />
                  <h2 className="staff-pos-nav__title" id="staff-pos-month-title">
                    {monthDisplay || 'กำลังโหลด…'}
                  </h2>
                </div>

                <div className="staff-pos-nav__controls">
                  <button
                    type="button"
                    className="staff-btn staff-btn--ghost"
                    onClick={() => changeMonth(-1)}
                    title="เดือนก่อนหน้า"
                    aria-label="เดือนก่อนหน้า"
                  >
                    <ChevronLeft size={16} />
                    <span>เดือนก่อนหน้า</span>
                  </button>

                  <button
                    type="button"
                    className="staff-btn staff-btn--today"
                    onClick={jumpToToday}
                    title="เดือนปัจจุบัน (วันนี้)"
                  >
                    <Calendar size={14} />
                    <span>เดือนปัจจุบัน</span>
                  </button>

                  <button
                    type="button"
                    className="staff-btn staff-btn--ghost"
                    onClick={() => changeMonth(1)}
                    title="เดือนถัดไป"
                    aria-label="เดือนถัดไป"
                  >
                    <span>เดือนถัดไป</span>
                    <ChevronRight size={16} />
                  </button>

                  {/* Single back button returning to booking view with preserved date */}
                  <button
                    type="button"
                    className="staff-btn staff-btn--outline"
                    onClick={handleClosePosView}
                    id="staff-btn-back-to-booking"
                    title="กลับหน้าจองห้อง"
                  >
                    <ChevronLeft size={15} />
                    <span>กลับหน้าจองห้อง</span>
                  </button>
                </div>
              </div>

              {/* POS Month Navigation Bar - Mobile (max-width: 899px) */}
              <div className="staff-pos-nav--mobile">
                {/* แถว 1: ปุ่ม “กลับหน้าจองห้อง” ชิดซ้าย พร้อมไอคอนลูกศรซ้ายเพียงอันเดียว */}
                <div className="staff-pos-nav-mobile__row-back">
                  <button
                    type="button"
                    className="staff-btn staff-btn--outline staff-pos-nav-mobile__btn-back"
                    onClick={handleClosePosView}
                    id="staff-btn-back-to-booking-mobile"
                    title="กลับหน้าจองห้อง"
                  >
                    <ChevronLeft size={16} />
                    <span>กลับหน้าจองห้อง</span>
                  </button>
                </div>

                {/* แถว 2: แถบเลือกเดือนแบบ Liquid Glass (ลูกศรซ้าย - ชื่อเดือน/ปีกึ่งกลาง - ลูกศรขวา) */}
                <div className="staff-pos-nav-mobile__month-bar">
                  <button
                    type="button"
                    className="staff-pos-nav-mobile__arrow-btn"
                    onClick={() => changeMonth(-1)}
                    title="เดือนก่อนหน้า"
                    aria-label="เดือนก่อนหน้า"
                  >
                    <ChevronLeft size={22} />
                  </button>

                  <h2 className="staff-pos-nav-mobile__month-title" id="staff-pos-month-title-mobile">
                    {monthDisplay || 'กำลังโหลด…'}
                  </h2>

                  <button
                    type="button"
                    className="staff-pos-nav-mobile__arrow-btn"
                    onClick={() => changeMonth(1)}
                    title="เดือนถัดไป"
                    aria-label="เดือนถัดไป"
                  >
                    <ChevronRight size={22} />
                  </button>
                </div>

                {/* แถว 3: ปุ่ม “เดือนปัจจุบัน” ชิดขวา เฉพาะตอนเปิดดูเดือนอื่น (หายไปทั้งแถวเมื่ออยู่เดือนปัจจุบัน) */}
                {currentMonthKey !== todayMonthKey && (
                  <div className="staff-pos-nav-mobile__row-today">
                    <button
                      type="button"
                      className="staff-btn staff-btn--today staff-pos-nav-mobile__btn-today"
                      onClick={jumpToToday}
                      title="เดือนปัจจุบัน (วันนี้)"
                    >
                      <Calendar size={14} />
                      <span>เดือนปัจจุบัน</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Status & Error notice */}
              {loading && !availabilityData && (
                <p className="staff-status-msg" role="status">กำลังโหลดตารางห้องประชุม…</p>
              )}
              {fetchError && (
                <div className="staff-alert staff-alert--error" role="alert">
                  <AlertCircle size={20} />
                  <span>ไม่สามารถโหลดตารางห้องประชุมได้ กรุณาลองใหม่อีกครั้ง</span>
                  <button type="button" className="staff-btn staff-btn--sm" onClick={() => setRequestVersion(v => v + 1)}>
                    ลองใหม่
                  </button>
                </div>
              )}

              {/* Responsive Scroll Container for POS Calendar Grid */}
              <div className="staff-pos-grid-scroll">
                <div className="staff-pos-grid">
                  {/* Weekday Column Headers */}
                  <div className="staff-pos-weekdays">
                    {WEEKDAYS_FULL.map((wd, idx) => (
                      <div key={idx} className="staff-pos-weekday-cell">{wd}</div>
                    ))}
                  </div>

                  {/* Calendar Days Body */}
                  <div className="staff-pos-body">
                    {calendarWeeks.map((week, wIdx) => (
                      <div key={wIdx} className="staff-pos-row">
                        {week.map((cell, cIdx) => {
                          if (!cell) {
                            return <div key={`empty-${cIdx}`} className="staff-pos-cell staff-pos-cell--empty" />;
                          }

                          const dayEvents = monthEventsByDay[cell.date] || [];
                          const uniqueRoomCount = new Set(dayEvents.map(ev => ev.room_id)).size;
                          const showMoreBtn = uniqueRoomCount >= 2;
                          const visibleEvents = showMoreBtn ? dayEvents.slice(0, 2) : dayEvents;
                          const isSelected = cell.date === selectedDate;
                          const isPast = cell.isPast || cell.date < today;

                          return (
                            <div
                              key={cell.date}
                              data-pos-date={cell.date}
                              className={`staff-pos-cell ${cell.isToday ? 'staff-pos-cell--today' : ''} ${isSelected ? 'staff-pos-cell--selected' : ''} ${isPast ? 'staff-pos-cell--past' : ''}`}
                              onClick={() => { if (!isPast) handleSelectDateFromPosCalendar(cell.date); }}
                              role={isPast ? undefined : 'button'}
                              tabIndex={isPast ? -1 : 0}
                              onKeyDown={(e) => {
                                if (!isPast && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                  e.preventDefault();
                                  handleSelectDateFromPosCalendar(cell.date);
                                }
                              }}
                              title={isPast ? `วันที่ ${cell.dayNumber} (ผ่านมาแล้ว)` : `คลิกพื้นที่ว่างหรือเลขวันที่เพื่อกลับหน้าจองและเลือกวันที่ ${cell.dayNumber}`}
                            >
                              <div className="staff-pos-cell__head">
                                <button
                                  type="button"
                                  disabled={isPast}
                                  className="staff-pos-cell__day-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (!isPast) handleSelectDateFromPosCalendar(cell.date);
                                  }}
                                  title={isPast ? `วันที่ ${cell.dayNumber} (ผ่านมาแล้ว)` : `เลือกวันที่ ${cell.dayNumber} และกลับหน้าจอง`}
                                  aria-label={isPast ? `วันที่ ${cell.dayNumber} (ผ่านมาแล้ว)` : `เลือกวันที่ ${cell.dayNumber} และกลับหน้าจอง`}
                                >
                                  <span className={`staff-pos-cell__day-num ${cell.isToday ? 'staff-pos-cell__day-num--today' : ''}`}>
                                    {cell.dayNumber}
                                  </span>
                                </button>
                                {dayEvents.length > 0 && (
                                  <span className="staff-pos-cell__queue-badge">
                                    {dayEvents.length} คิว
                                  </span>
                                )}
                              </div>

                              {/* Read-Only Booked Events List (details open ONLY via "ดูเพิ่มเติม" when >= 2 unique rooms) */}
                              <div className="staff-pos-events">
                                {visibleEvents.map((ev, evIdx) => {
                                  const primaryLabel = getMonthlyEventPrimaryLabel(ev);
                                  const roomTimeLine = `${ev.room_name} · ${ev.start_time}–${ev.end_time} น.`;

                                  return (
                                    <div
                                      key={evIdx}
                                      data-event-code={ev.booker_type_code}
                                      className={`staff-pos-event-chip staff-pos-event-chip--readonly staff-pos-event-chip--${ev.booker_type_code}`}
                                    >
                                      <div className="staff-pos-event-chip__main-row">
                                        <span className="staff-pos-event-chip__title" title={primaryLabel}>
                                          {primaryLabel}
                                        </span>
                                      </div>
                                      <div className="staff-pos-event-chip__sub-row">
                                        <span className="staff-pos-event-chip__room-time">
                                          {roomTimeLine}
                                        </span>
                                      </div>
                                    </div>
                                  );
                                })}

                                {/* ปุ่ม "ดูเพิ่มเติม" แสดงเฉพาะวันที่ใช้ตั้งแต่ 2 ห้องที่ไม่ซ้ำกันขึ้นไป */}
                                {showMoreBtn && (
                                  <button
                                    type="button"
                                    className="staff-pos-more-btn"
                                    data-testid={`pos-more-${cell.date}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setDayBookingsModalDate(cell.date);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setDayBookingsModalDate(cell.date);
                                      }
                                    }}
                                    title={`ดูรายละเอียดการจองวันที่ ${cell.dayNumber} (${uniqueRoomCount} ห้อง · ${dayEvents.length} รายการ)`}
                                  >
                                    ดูเพิ่มเติม ({uniqueRoomCount} ห้อง)
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* POS Footer Legend */}
              <div className="staff-pos-legend">
                <div className="staff-legend-group">
                  <span className="staff-legend-group__label">ประเภทผู้จอง:</span>
                  <div className="staff-legend-item">
                    <span className="staff-legend-swatch staff-legend-swatch--builtland">
                      พนักงาน Builtland
                    </span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-legend-swatch staff-legend-swatch--external">
                      ลูกค้าภายนอก
                    </span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-legend-swatch staff-legend-swatch--unknown">
                      ไม่ระบุประเภท
                    </span>
                  </div>
                </div>

                <div className="staff-legend-group">
                  <span className="staff-legend-group__label">สถานะการใช้งาน:</span>
                  <div className="staff-legend-item">
                    <span className="staff-status-pill staff-status-pill--upcoming">
                      <span className="staff-status-pill__dot" />
                      ยังไม่ถึงเวลา
                    </span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-status-pill staff-status-pill--in_slot">
                      <span className="staff-status-pill__dot" />
                      อยู่ในช่วงใช้งาน
                    </span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-status-pill staff-status-pill--ended">
                      <span className="staff-status-pill__dot" />
                      สิ้นสุดตามเวลา
                    </span>
                  </div>
                </div>

                <div className="staff-legend-group">
                  <div className="staff-legend-item">
                    <span className="staff-legend-swatch-dot staff-legend-swatch-dot--today" />
                    <span>วันนี้</span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-legend-swatch-dot staff-legend-swatch-dot--selected" />
                    <span>วันที่เลือก</span>
                  </div>
                </div>

                <div className="staff-pos-legend__tip">
                  💡 คลิกที่วันใดๆ เพื่อกลับสู่หน้าจองห้องและเปิดแผงจองของวันนั้นทันที
                </div>
              </div>
            </div>
          </section>
        ) : (
          /* =========================================================================
             VIEW 1: HOME VIEW - TWO COLUMNS (Desktop) / STACKED (Mobile)
             - Left: “ตารางจองวันนี้” กว้าง ~320 px (อิง bangkokToday() เสมอ)
             - Right: ปฏิทินกะทัดรัด พร้อม Inline Week Accordion ขยายใต้แถวสัปดาห์
             ========================================================================= */
          <div className="staff-main-layout">
            {/* Left Column (Desktop) / Top Collapsible Bar (Mobile): ตารางจองวันนี้ */}
            <aside
              className={`staff-today-column ${isTodayOpen ? 'staff-today-column--open' : 'staff-today-column--collapsed'}`}
              aria-label="ตารางจองวันนี้"
            >
              {/* Desktop Collapsed Strip: shown only on desktop when collapsed */}
              <button
                type="button"
                className="staff-today-collapsed-btn--desktop"
                onClick={() => setIsTodayOpen(true)}
                aria-label="เปิดตารางจองวันนี้"
                title="เปิดตารางจองวันนี้"
                id="staff-today-expand-desktop-btn"
              >
                <ChevronRight size={18} className="staff-today-collapsed-btn__arrow" />
                <Calendar size={18} className="staff-today-collapsed-btn__icon" />
                <span className="staff-today-collapsed-btn__label">ตารางจองวันนี้ ({todayBookings.length})</span>
              </button>

              {/* Main Today Card */}
              <div className="staff-today-card">
                {/* Mobile Tappable Full-Width Bar: "ตารางจองวันนี้ · N รายการ" */}
                <div
                  className="staff-today-mobile-bar"
                  onClick={() => setIsTodayOpen(prev => !prev)}
                  role="button"
                  tabIndex={0}
                  aria-expanded={isTodayOpen}
                  id="staff-today-mobile-toggle-bar"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setIsTodayOpen(prev => !prev);
                    }
                  }}
                >
                  <div className="staff-today-mobile-bar__title-group">
                    <Calendar size={18} className="staff-today-header__icon" />
                    <span className="staff-today-mobile-bar__title">
                      ตารางจองวันนี้ · {todayBookings.length} รายการ
                    </span>
                  </div>
                  <span className="staff-today-mobile-bar__arrow" aria-hidden="true">
                    {isTodayOpen ? <ChevronUp size={20} /> : <ChevronDown size={20} />}
                  </span>
                </div>

                {/* Desktop Header */}
                <div className="staff-today-desktop-header">
                  <div className="staff-today-header__title-box">
                    <Calendar size={18} className="staff-today-header__icon" />
                    <div>
                      <h3 className="staff-today-header__title">ตารางจองวันนี้</h3>
                      <span className="staff-today-header__date">
                        {dateFormat.format(new Date(today))}
                      </span>
                    </div>
                  </div>
                  <div className="staff-today-desktop-header__actions">
                    <span className="staff-today-header__badge">
                      {todayBookings.length} รายการ
                    </span>
                    <button
                      type="button"
                      className="staff-today-collapse-btn"
                      onClick={() => setIsTodayOpen(false)}
                      aria-label="พับตารางจองวันนี้"
                      title="พับตารางจองวันนี้"
                      id="staff-today-collapse-desktop-btn"
                    >
                      <ChevronLeft size={16} />
                    </button>
                  </div>
                </div>

                {/* Today Body (rendered when isTodayOpen) */}
                {isTodayOpen && (
                  <div className="staff-today-body" id="staff-today-body-panel">
                    {todayBookings.length === 0 ? (
                      <div className="staff-today-empty" id="staff-today-empty-msg">
                        <Clock size={28} className="staff-today-empty__icon" />
                        <p className="staff-today-empty__text">วันนี้ยังไม่มีรายการจอง</p>
                      </div>
                    ) : (
                      <div className="staff-today-list" id="staff-today-list">
                        {todayBookings.map((bk, idx) => (
                          <div key={idx} className="staff-today-item">
                            <div className="staff-today-item__time-row">
                              <span className="staff-today-item__time">
                                <Clock size={13} /> {bk.start_time} - {bk.end_time} น.
                              </span>
                              <span className="staff-today-item__room">
                                <Building size={13} /> {bk.room_name}
                              </span>
                            </div>
                            <div className="staff-today-item__badges-row">
                              <span className={`staff-booker-type-badge staff-booker-type-badge--${bk.booker_type_code}`}>
                                {bk.booker_type}
                              </span>
                              <span className={`staff-status-pill staff-status-pill--${bk.status_code}`}>
                                <span className="staff-status-pill__dot" />
                                {bk.current_status}
                              </span>
                            </div>
                            {(bk.customer_name || (bk.department && bk.department !== '-')) && (
                              <div className="staff-today-item__user-row">
                                {bk.customer_name && (
                                  <span className="staff-today-item__name">
                                    <User size={13} /> {bk.customer_name}
                                  </span>
                                )}
                                {bk.department && bk.department !== '-' && (
                                  <span className="staff-today-item__dept">
                                    {bk.department}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </aside>

            {/* Right Column: ปฏิทินกะทัดรัด พร้อม Inline Week Accordion */}
            <section className="staff-cal-column" aria-label="ปฏิทินจองห้องประชุมพนักงาน">
              <div className="staff-cal-card">
                {/* Header Bar with Month Navigation & Single Button to POS View */}
                <div className="staff-cal-nav">
                  <div className="staff-cal-nav__title-group">
                    <button
                      type="button"
                      className="staff-cal-nav__btn"
                      onClick={() => changeMonth(-1)}
                      aria-label="เดือนก่อนหน้า"
                      title="เดือนก่อนหน้า"
                    >
                      <ChevronLeft size={18} aria-hidden="true" />
                    </button>

                    <h2 className="staff-cal-nav__title" id="staff-cal-month-title">
                      {monthDisplay || '…'}
                    </h2>

                    <button
                      type="button"
                      className="staff-cal-nav__today-pill"
                      onClick={jumpToToday}
                      title="กลับมาวันนี้"
                    >
                      วันนี้
                    </button>

                    <button
                      type="button"
                      className="staff-cal-nav__btn"
                      onClick={() => changeMonth(1)}
                      aria-label="เดือนถัดไป"
                      title="เดือนถัดไป"
                    >
                      <ChevronRight size={18} aria-hidden="true" />
                    </button>
                  </div>

                  {/* ปุ่มเดียวสำหรับเปิดดูตารางการจองรายเดือน */}
                  <div className="staff-cal-nav__actions">
                    <button
                      type="button"
                      className="staff-btn staff-btn--outline"
                      onClick={handleOpenPosView}
                      id="staff-btn-view-pos-calendar"
                      title="เปิดดูตารางการจองรายเดือนแบบเต็มหน้าจอ"
                    >
                      <Calendar size={15} />
                      <span>ดูตารางการจองรายเดือน</span>
                    </button>
                  </div>
                </div>

                {loading && !availabilityData && (
                  <p className="staff-status-msg" role="status">กำลังโหลดตารางห้องประชุม…</p>
                )}

                {fetchError && (
                  <div className="staff-alert staff-alert--error" role="alert">
                    <AlertCircle size={20} />
                    <span>ไม่สามารถโหลดตารางห้องประชุมได้ กรุณาลองใหม่อีกครั้ง</span>
                    <button type="button" className="staff-btn staff-btn--sm" onClick={() => setRequestVersion(v => v + 1)}>
                      ลองใหม่
                    </button>
                  </div>
                )}

                {/* Weekday Column Headers (7 cols) */}
                <div className="staff-cal-weekdays" aria-hidden="true">
                  {WEEKDAYS.map(dayName => (
                    <span key={dayName} className="staff-cal-weekday">{dayName}</span>
                  ))}
                </div>

                {/* Monthly Calendar Grid with Week-by-Week Inline Accordion */}
                <div className="staff-cal-grid" role="group" aria-label="ตารางวันที่ในเดือน">
                  {calendarWeeks.map((week, weekIndex) => {
                    const weekContainsSelected = week.some(cell => cell && cell.date === selectedDate);

                    return (
                      <React.Fragment key={weekIndex}>
                        {/* Row of 7 Days */}
                        <div className="staff-cal-row">
                          {week.map((cell, cellIndex) => {
                            if (!cell) {
                              return <div key={`empty-${cellIndex}`} className="staff-cal-day staff-cal-day--empty" />;
                            }

                            const isSelected = cell.date === selectedDate;
                            const isPast = cell.isPast || cell.date < today;
                            const isClosedToday = !isPast && cell.isClosedToday;
                            const hasFree = !isPast && !isClosedToday && cell.freeRoomsCount > 0;
                            const badgeModifier = isClosedToday
                              ? 'staff-cal-day__badge--closed'
                              : hasFree
                                ? 'staff-cal-day__badge--free'
                                : 'staff-cal-day__badge--full';

                            return (
                              <button
                                type="button"
                                key={cell.date}
                                disabled={isPast}
                                data-staff-cal-date={cell.date}
                                data-staff-cal-state={cell.state}
                                className={`staff-cal-day ${cell.isToday ? 'staff-cal-day--today' : ''} ${isSelected ? 'staff-cal-day--selected' : ''} ${isPast ? 'staff-cal-day--past' : ''} ${isClosedToday ? 'staff-cal-day--closed' : ''}`}
                                aria-pressed={isSelected}
                                aria-expanded={isSelected}
                                aria-current={cell.isToday ? 'date' : undefined}
                                title={isClosedToday ? STAFF_STATUS_LABELS.CLOSED_TODAY : undefined}
                                aria-label={`${dateFormat.format(new Date(cell.date))} ${cell.ariaStatus}`}
                                onClick={() => handleToggleDate(cell.date)}
                              >
                                <span className="staff-cal-day__num">{cell.dayNumber}</span>
                                {isPast ? (
                                  <span className="staff-cal-day__past-x" aria-hidden="true">
                                    <svg viewBox="0 0 100 100" preserveAspectRatio="none" fill="none">
                                      <line x1="0" y1="0" x2="100" y2="100" stroke="currentColor" strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
                                      <line x1="100" y1="0" x2="0" y2="100" stroke="currentColor" strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
                                    </svg>
                                  </span>
                                ) : (
                                  <span className={`staff-cal-day__badge ${badgeModifier}`}>
                                    {cell.badgeLabel}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>

                        {/* Inline Expanded Panel (Full-width underneath the clicked week row in right column) */}
                        {weekContainsSelected && selectedDate && (
                          <div className="staff-expanded-wrapper" id="staff-daily-panel" tabIndex={-1}>
                            <div className="staff-expanded-panel">
                              {/* Daily Panel Header */}
                              <div className="staff-expanded-panel__header">
                                <div className="staff-expanded-panel__title-box">
                                  <span className="staff-expanded-panel__icon-pill">
                                    <Calendar size={18} />
                                  </span>
                                  <div>
                                    <h3 className="staff-expanded-panel__date">
                                      {dateFormat.format(new Date(selectedDate))}
                                    </h3>
                                    {selectedDate < today ? (
                                      <div className="staff-expanded-panel__sub staff-expanded-panel__sub--badge">
                                        <span className="staff-status-badge staff-status-badge--past">
                                          <span className="staff-status-dot staff-status-dot--past" />
                                          <span>{STAFF_STATUS_LABELS.PAST_DATE}</span>
                                        </span>
                                      </div>
                                    ) : selectedDate === today && bangkokClock.isTodayBookingClosed ? (
                                      <div className="staff-expanded-panel__sub staff-expanded-panel__sub--badge">
                                        <span className="staff-status-badge staff-status-badge--closed">
                                          <span className="staff-status-dot staff-status-dot--closed" />
                                          <span>{STAFF_STATUS_LABELS.CLOSED_TODAY}</span>
                                        </span>
                                      </div>
                                    ) : (
                                      <p className="staff-expanded-panel__sub">
                                        สถานะห้องประชุม ({selectedDayRooms.filter(r => r.status === 'free' || r.status === 'partial').length} ห้องว่าง จากทั้งหมด {selectedDayRooms.length} ห้อง)
                                      </p>
                                    )}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className="staff-expanded-panel__close-btn"
                                  onClick={() => setSelectedDate(null)}
                                  aria-label="ย่อแผงห้องประชุม"
                                >
                                  <X size={20} />
                                </button>
                              </div>

                              {/* Booking Success Banner if recently booked */}
                              {bookingSuccess && !bookingModalRoom && (
                                <div className="staff-alert staff-alert--success" role="status">
                                  <CheckCircle2 size={24} className="staff-alert__icon" />
                                  <div className="staff-alert__content">
                                    <h5>จองห้องประชุมสำเร็จเรียบร้อย!</h5>
                                    <p>
                                      <strong>หมายเลขการจอง:</strong> {bookingSuccess.receipt_number} | <strong>ห้อง:</strong> {bookingSuccess.room_name}
                                    </p>
                                    <p>
                                      <strong>เวลา:</strong> {bookingSuccess.start_time} - {bookingSuccess.end_time} น. | <strong>ผู้จอง:</strong> {bookingSuccess.customer_name} ({bookingSuccess.department})
                                    </p>
                                  </div>
                                </div>
                              )}

                              {/* Room Cards Grid */}
                              <div className="staff-rooms-grid">
                                {selectedDayRooms.map((rm) => {
                                  const isFull = rm.status === 'full';
                                  const isClosedToday = rm.status === 'closed_today';
                                  const isPastRoom = rm.status === 'past';
                                  const imageUrl = getRoomImageUrl(rm.image_url);

                                  return (
                                    <div
                                      key={rm.id}
                                      data-room-id={rm.id}
                                      data-room-status={rm.status}
                                      className={`staff-room-card ${isFull ? 'staff-room-card--full' : ''} ${isClosedToday ? 'staff-room-card--closed' : ''} ${isPastRoom ? 'staff-room-card--past' : ''}`}
                                    >
                                      {/* Room Image / Neutral Fallback Placeholder */}
                                      <div className="staff-room-card__img-wrap">
                                        {imageUrl ? (
                                          <img
                                            src={imageUrl}
                                            alt={rm.name}
                                            className="staff-room-card__img"
                                            loading="lazy"
                                            onError={(e) => {
                                              e.target.style.display = 'none';
                                              if (e.target.nextSibling) {
                                                e.target.nextSibling.style.display = 'flex';
                                              }
                                            }}
                                          />
                                        ) : null}
                                        <div
                                          className="staff-room-card__fallback"
                                          style={{ display: imageUrl ? 'none' : 'flex' }}
                                        >
                                          <Building size={32} />
                                          <span>ห้องประชุม B-WORK</span>
                                        </div>
                                      </div>

                                      {/* Room Card Body */}
                                      <div className="staff-room-card__body">
                                        <div className="staff-room-card__head">
                                          <h4 className="staff-room-card__name">{rm.name}</h4>
                                          <span className="staff-room-card__capacity">
                                            <Users size={14} /> {rm.capacity} ที่นั่ง
                                          </span>
                                        </div>

                                        {/* Availability Status Tag */}
                                        <div className="staff-room-card__status-box">
                                          {rm.status === 'free' && (
                                            <div className="staff-status-badge staff-status-badge--free">
                                              <span className="staff-status-dot staff-status-dot--free" />
                                              <span>{STAFF_STATUS_LABELS.FREE_ALL_DAY}</span>
                                            </div>
                                          )}
                                          {rm.status === 'partial' && (
                                            <div className="staff-status-badge staff-status-badge--partial">
                                              <span className="staff-status-dot staff-status-dot--partial" />
                                              <span>{STAFF_STATUS_LABELS.PARTIAL}</span>
                                            </div>
                                          )}
                                          {rm.status === 'closed_today' && (
                                            <div className="staff-status-badge staff-status-badge--closed">
                                              <span className="staff-status-dot staff-status-dot--closed" />
                                              <span>{STAFF_STATUS_LABELS.CLOSED_TODAY}</span>
                                            </div>
                                          )}
                                          {rm.status === 'past' && (
                                            <div className="staff-status-badge staff-status-badge--past">
                                              <span className="staff-status-dot staff-status-dot--past" />
                                              <span>{STAFF_STATUS_LABELS.PAST_DATE}</span>
                                            </div>
                                          )}
                                          {rm.status === 'full' && (
                                            <div className="staff-status-badge staff-status-badge--full">
                                              <span className="staff-status-dot staff-status-dot--full" />
                                              <span>{STAFF_STATUS_LABELS.FULL_REMAINING}</span>
                                            </div>
                                          )}
                                        </div>

                                        {/* Available Time Range Chips */}
                                        {rm.ranges && rm.ranges.length > 0 && (
                                          <div className="staff-room-card__ranges">
                                            <span className="staff-room-card__ranges-label">ช่วงเวลาว่าง:</span>
                                            <div className="staff-room-card__chips">
                                              {rm.ranges.map((rng, rIdx) => (
                                                <span key={rIdx} className="staff-time-chip">
                                                  <Clock size={12} /> {rng.start}–{rng.end} น.
                                                </span>
                                              ))}
                                            </div>
                                          </div>
                                        )}

                                        {/* Card Action Button */}
                                        <div className="staff-room-card__footer">
                                          {isPastRoom ? (
                                            <button type="button" className="staff-btn staff-btn--disabled" disabled title="วันที่เลือกผ่านไปแล้ว ไม่สามารถจองย้อนหลังได้">
                                              {STAFF_STATUS_LABELS.PAST_DATE}
                                            </button>
                                          ) : isClosedToday ? (
                                            <button type="button" className="staff-btn staff-btn--disabled" disabled title={STAFF_STATUS_LABELS.CLOSED_TODAY}>
                                              {STAFF_STATUS_LABELS.CLOSED_TODAY}
                                            </button>
                                          ) : isFull ? (
                                            <button type="button" className="staff-btn staff-btn--disabled" disabled>
                                              {STAFF_STATUS_LABELS.FULL_BUTTON}
                                            </button>
                                          ) : (
                                            <button
                                              type="button"
                                              className="staff-btn staff-btn--primary staff-btn--full"
                                              onClick={() => handleOpenBookingModal(rm)}
                                            >
                                              {STAFF_STATUS_LABELS.BOOK_BUTTON}
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          </div>
                        )}
                      </React.Fragment>
                    );
                  })}
                </div>

                {/* Footer Legend */}
                <div className="staff-cal-legend">
                  <div className="staff-legend-item">
                    <span className="staff-legend-badge staff-legend-badge--free">ว่าง</span>
                    <span>มีห้องว่าง</span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-legend-badge staff-legend-badge--full">เต็ม</span>
                    <span>ห้องเต็มทุกห้อง</span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-legend-badge staff-legend-badge--closed">{STAFF_STATUS_LABELS.CLOSED_TODAY_BADGE}</span>
                    <span>{STAFF_STATUS_LABELS.CLOSED_TODAY}</span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-legend-dot staff-legend-dot--today" />
                    <span>วันนี้</span>
                  </div>
                  <div className="staff-legend-item">
                    <span className="staff-legend-dot staff-legend-dot--selected" />
                    <span>วันที่เลือก</span>
                  </div>
                </div>
              </div>
            </section>
          </div>
        )}
      </div>

      {/* =========================================================================
          POPUP MODAL (DESKTOP) / BOTTOM SHEET (MOBILE): ฟอร์มจองห้องประชุม
          ========================================================================= */}
      {bookingModalRoom && (
        <div
          className="staff-modal-backdrop"
          onClick={handleCloseBookingModal}
          role="dialog"
          aria-modal="true"
          aria-labelledby="staff-modal-title"
        >
          <div
            className="staff-modal-container"
            onClick={(e) => e.stopPropagation()}
            id="staff-booking-popup"
          >
            {/* Modal Header */}
            <div className="staff-modal-header">
              <div>
                <h3 className="staff-modal-title" id="staff-modal-title">
                  จองห้องประชุม: <strong>{bookingModalRoom.name}</strong>
                </h3>
                <p className="staff-modal-meta">
                  วันที่ {selectedDate ? dateFormat.format(new Date(selectedDate)) : ''} · {bookingModalRoom.capacity} ที่นั่ง
                </p>
              </div>
              <button
                type="button"
                className="staff-modal-close"
                onClick={handleCloseBookingModal}
                aria-label="ปิดหน้าต่างจอง"
              >
                <X size={20} />
              </button>
            </div>

            {/* Modal Body / Scrollable Form */}
            <div className="staff-modal-body">
              {/* Live Bangkok time-window notice if cutoff or selected slot passes while modal is open */}
              {modalTimeNotice && (
                <div className="staff-alert staff-alert--muted" role="status">
                  <Clock size={20} className="staff-alert__icon" />
                  <div>
                    <strong>{modalTimeNotice}</strong>
                  </div>
                </div>
              )}

              {/* Conflict / Overlap or Validation Error Alert */}
              {bookingError && (
                <div className="staff-alert staff-alert--error" role="alert">
                  <AlertCircle size={20} className="staff-alert__icon" />
                  <div>
                    <strong>ไม่สามารถทำรายการได้:</strong> {bookingError}
                  </div>
                </div>
              )}

              {/* Success Notification */}
              {bookingSuccess && (
                <div className="staff-alert staff-alert--success" role="status">
                  <CheckCircle2 size={24} className="staff-alert__icon" />
                  <div className="staff-alert__content">
                    <h5>จองห้องประชุมสำเร็จเรียบร้อย!</h5>
                    <p>
                      <strong>หมายเลขการจอง:</strong> {bookingSuccess.receipt_number}
                    </p>
                    <p>
                      <strong>เวลา:</strong> {bookingSuccess.start_time} - {bookingSuccess.end_time} น. | <strong>ผู้จอง:</strong> {bookingSuccess.customer_name} ({bookingSuccess.department})
                    </p>
                  </div>
                </div>
              )}

              <form onSubmit={handleBookingSubmit} className="staff-form" id="staff-booking-form">
                {/* Interval selector if multiple disjoint free intervals */}
                {activeIntervals.length > 1 && (
                  <div className="staff-form__group staff-form__group--full">
                    <label className="staff-form__label">
                      <Clock size={16} /> เลือกช่วงเวลาว่างที่ต้องการจอง:
                    </label>
                    <div className="staff-interval-chips">
                      {activeIntervals.map((interval, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className={`staff-interval-btn ${idx === selectedIntervalIndex ? 'staff-interval-btn--active' : ''}`}
                          onClick={() => setSelectedIntervalIndex(idx)}
                        >
                          ช่วงที่ {idx + 1}: {interval.start} - {interval.end} น.
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Time Selection Fields */}
                <div className="staff-form__row">
                  <div className="staff-form__group">
                    <label htmlFor="staff-start-time" className="staff-form__label">
                      <Clock size={16} /> เวลาเริ่มต้น <span className="staff-required">*</span>
                    </label>
                    <select
                      id="staff-start-time"
                      className="staff-form__select"
                      value={startTime}
                      onChange={(e) => setStartTime(e.target.value)}
                      required
                    >
                      {availableTimeSlots.startTimes.map(t => (
                        <option key={t} value={t}>{t} น.</option>
                      ))}
                    </select>
                  </div>

                  <div className="staff-form__group">
                    <label htmlFor="staff-end-time" className="staff-form__label">
                      <Clock size={16} /> เวลาสิ้นสุด <span className="staff-required">*</span>
                    </label>
                    <select
                      id="staff-end-time"
                      className="staff-form__select"
                      value={endTime}
                      onChange={(e) => setEndTime(e.target.value)}
                      required
                    >
                      {availableTimeSlots.endTimes.map(t => (
                        <option key={t} value={t}>{t} น.</option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Department & Booker Name Fields */}
                <div className="staff-form__row">
                  <div className="staff-form__group">
                    <label htmlFor="staff-department" className="staff-form__label">
                      <Building size={16} /> แผนกภายในองค์กร <span className="staff-required">*</span>
                    </label>
                    <select
                      id="staff-department"
                      className="staff-form__select"
                      value={department}
                      onChange={(e) => setDepartment(e.target.value)}
                      required
                    >
                      {departmentsList.map(dept => (
                        <option key={dept} value={dept}>{dept}</option>
                      ))}
                    </select>
                  </div>

                  <div className="staff-form__group">
                    <label htmlFor="staff-booker-name" className="staff-form__label">
                      <User size={16} /> ชื่อผู้จอง <span className="staff-required">*</span>
                    </label>
                    <input
                      id="staff-booker-name"
                      type="text"
                      className="staff-form__input"
                      placeholder="เช่น สมชาย ใจดี"
                      value={customerName}
                      onChange={(e) => setCustomerName(e.target.value)}
                      required
                    />
                  </div>
                </div>

                {/* Modal Actions */}
                <div className="staff-modal-footer">
                  <button
                    type="button"
                    className="staff-btn staff-btn--outline"
                    onClick={handleCloseBookingModal}
                    disabled={submitting}
                  >
                    ยกเลิก
                  </button>
                  <button
                    type="submit"
                    className="staff-btn staff-btn--primary staff-btn--submit"
                    disabled={submitting || !startTime || !endTime || Boolean(modalTimeNotice)}
                  >
                    {submitting ? 'กำลังบันทึกการจอง…' : 'จองห้องประชุม'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          DAY BOOKINGS DETAIL MODAL (ดูเพิ่มเติม ในหน้ารายเดือน)
          - แสดงทุกห้องที่มีการจองวันนั้นพร้อมทุกช่วงเวลาของแต่ละห้อง
          - อยู่ในหน้ารายเดือน ไม่นำออกจากหน้ารายเดือน
          ========================================================================= */}
      {dayBookingsModalDate && (
        <div
          className="staff-modal-backdrop"
          onClick={() => setDayBookingsModalDate(null)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="staff-day-detail-title"
        >
          <div
            className="staff-modal-container staff-modal-container--pos-detail"
            onClick={(e) => e.stopPropagation()}
            id="staff-pos-day-detail-modal"
          >
            <div className="staff-modal-header">
              <div className="staff-modal-header__text">
                <h3 className="staff-modal-title" id="staff-day-detail-title">
                  ห้องที่มีการจอง
                </h3>
                <p className="staff-modal-meta">
                  {dateFormat.format(new Date(dayBookingsModalDate))} · {monthEventsByDay[dayBookingsModalDate]?.length || 0} รายการ ({dayBookingsGrouped.length} ห้อง)
                </p>
              </div>
              <button
                type="button"
                className="staff-modal-close"
                onClick={() => setDayBookingsModalDate(null)}
                aria-label="ปิดรายละเอียด"
              >
                <X size={20} />
              </button>
            </div>

            <div className="staff-modal-body">
              <div className="staff-day-rooms-list">
                {dayBookingsGrouped.length === 0 ? (
                  <p className="staff-status-msg">ไม่มีรายการจองในวันนี้</p>
                ) : (
                  dayBookingsGrouped.map((grp) => (
                    <div key={grp.room_id} className="staff-day-room-card">
                      <div className="staff-day-room-card__header">
                        <div className="staff-day-room-card__title">
                          <Building size={16} className="staff-day-room-card__icon" />
                          <strong className="staff-day-room-card__name">{grp.room_name}</strong>
                          {grp.room_capacity ? (
                            <span className="staff-day-room-card__cap">{grp.room_capacity} ที่นั่ง</span>
                          ) : null}
                        </div>
                        <span className="staff-day-room-card__count">
                          {grp.bookings.length} รายการ
                        </span>
                      </div>
                      <div className="staff-day-room-card__bookings">
                        {grp.bookings.map((item, bIdx) => (
                          <div key={bIdx} className="staff-day-room-booking-item">
                            <div className="staff-day-room-booking-item__summary">
                              <Clock size={14} className="staff-day-room-booking-item__icon" />
                              <span className="staff-day-room-booking-item__text">
                                <strong className="staff-day-room-booking-item__time-range">
                                  {item.start_time}–{item.end_time} น.
                                </strong>
                                <span className="staff-day-room-booking-item__sep" aria-hidden="true"> · </span>
                                <span className={`staff-day-room-booking-item__booker staff-day-room-booking-item__booker--${item.booker_type_code}`}>
                                  {getMonthlyEventPrimaryLabel(item)}
                                </span>
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="staff-modal-footer">
              <button
                type="button"
                className="staff-btn staff-btn--outline"
                onClick={() => setDayBookingsModalDate(null)}
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          SINGLE BOOKING DETAIL MODAL (DESKTOP) / BOTTOM SHEET (MOBILE)
          - กดรายการจอง -> เปิดรายละเอียดของรายการนั้น เช่น ห้อง วัน เวลา ประเภท สถานะ
          - แสดงชื่อผู้จองกับแผนกเฉพาะเมื่อ Staff API ส่งให้ (มีสิทธิ์)
          - อยู่ในหน้ารายเดือนเดิม ไม่พาออกจากหน้ารายเดือน
          ========================================================================= */}
      {selectedEventDetail && (
        <div
          className="staff-modal-backdrop"
          onClick={() => setSelectedEventDetail(null)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="staff-event-detail-title"
        >
          <div
            className="staff-modal-container staff-modal-container--sm"
            onClick={(e) => e.stopPropagation()}
            id="staff-event-detail-modal"
          >
            <div className="staff-modal-header">
              <div>
                <h3 className="staff-modal-title" id="staff-event-detail-title">
                  รายละเอียดรายการจอง
                </h3>
                <p className="staff-modal-meta">
                  {selectedEventDetail.dateFormatted || selectedEventDetail.date}
                </p>
              </div>
              <button
                type="button"
                className="staff-modal-close"
                onClick={() => setSelectedEventDetail(null)}
                aria-label="ปิดรายละเอียดรายการ"
              >
                <X size={20} />
              </button>
            </div>

            <div className="staff-modal-body">
              <div className="staff-detail-grid">
                {/* Room Info */}
                <div className="staff-detail-item">
                  <span className="staff-detail-item__label">
                    <Building size={16} /> ห้องประชุม
                  </span>
                  <span className="staff-detail-item__value staff-detail-item__value--highlight">
                    {selectedEventDetail.room_name}
                    {selectedEventDetail.room_capacity ? (
                      <span className="staff-detail-item__sub">({selectedEventDetail.room_capacity} ที่นั่ง)</span>
                    ) : null}
                  </span>
                </div>

                {/* Time Info */}
                <div className="staff-detail-item">
                  <span className="staff-detail-item__label">
                    <Clock size={16} /> ช่วงเวลาที่จอง
                  </span>
                  <span className="staff-detail-item__value">
                    {selectedEventDetail.start_time} - {selectedEventDetail.end_time} น.
                  </span>
                </div>

                {/* Booker Type Badge */}
                <div className="staff-detail-item">
                  <span className="staff-detail-item__label">
                    <Users size={16} /> ประเภทผู้จอง
                  </span>
                  <div className="staff-detail-item__value">
                    <span className={`staff-booker-type-badge staff-booker-type-badge--${selectedEventDetail.booker_type_code}`}>
                      {selectedEventDetail.booker_type}
                    </span>
                  </div>
                </div>

                {/* Real-time Status Pill */}
                <div className="staff-detail-item">
                  <span className="staff-detail-item__label">
                    <AlertCircle size={16} /> สถานะการใช้งาน
                  </span>
                  <div className="staff-detail-item__value">
                    <span className={`staff-status-pill staff-status-pill--${selectedEventDetail.status_code}`}>
                      <span className="staff-status-pill__dot" />
                      {selectedEventDetail.current_status}
                    </span>
                  </div>
                </div>

                {/* Authorized Booker Details (shown ONLY when Staff API provides them) */}
                {selectedEventDetail.customer_name ? (
                  <>
                    <div className="staff-detail-item staff-detail-item--full staff-detail-item--card">
                      <span className="staff-detail-item__label">
                        <User size={16} /> ชื่อผู้จอง (ข้อมูลภายใน)
                      </span>
                      <span className="staff-detail-item__value staff-detail-item__value--user" id="staff-detail-booker-name">
                        {selectedEventDetail.customer_name}
                      </span>
                    </div>

                    {selectedEventDetail.department && selectedEventDetail.department !== '-' ? (
                      <div className="staff-detail-item staff-detail-item--full staff-detail-item--card">
                        <span className="staff-detail-item__label">
                          <Building size={16} /> แผนก / สังกัด
                        </span>
                        <span className="staff-detail-item__value" id="staff-detail-booker-dept">
                          {selectedEventDetail.department}
                        </span>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>

            <div className="staff-modal-footer">
              <button
                type="button"
                className="staff-btn staff-btn--outline staff-btn--full"
                onClick={() => setSelectedEventDetail(null)}
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
