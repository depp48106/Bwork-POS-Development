import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { KeyRound, Eye, EyeOff, Save, AlertTriangle, RefreshCw, XCircle, Edit2, Send, CalendarClock, Plus, Trash2 } from 'lucide-react';
import { authManager } from '../authManager';
import ThaiDateTimePicker from './ThaiDateTimePicker';
import { formatBangkokThaiDateTime } from '../utils/thaiDateHelper';

function isStrictAdmin(user) {
  if (!user) return false;
  const role = String(user.role || '').toLowerCase().trim();
  const username = String(user.username || '').toLowerCase().trim();
  return role === 'admin' || username === 'admin';
}

function formatBkkLocal(localIso) {
  return formatBangkokThaiDateTime(localIso);
}

let rowKeyCounter = 1;
function makeScheduleRow(roomId = '', pinType = 'general', newPin = '') {
  return {
    key: `row_${rowKeyCounter++}`,
    room_id: String(roomId || ''),
    pin_type: pinType || 'general',
    new_pin: String(newPin || '')
  };
}

function RoomPinSettings({ sysAlert, sysConfirm }) {
  const currentUser = authManager.getUser();
  const isAdminUser = isStrictAdmin(currentUser);

  const [rooms, setRooms] = useState([]);
  const [revealedRoomIds, setRevealedRoomIds] = useState({});
  const [editingPins, setEditingPins] = useState({});
  const [savingRoomId, setSavingRoomId] = useState(null);

  // Scheduled PIN Activation state (Admin only — supports single & multi-room batch)
  const [schedules, setSchedules] = useState([]);
  const [schedEffectiveAt, setSchedEffectiveAt] = useState('');
  const [schedRows, setSchedRows] = useState([makeScheduleRow('', 'general', '')]);
  const [editingScheduleId, setEditingScheduleId] = useState(null);
  const [revealedSchedulePins, setRevealedSchedulePins] = useState({});
  const [loadingRevealId, setLoadingRevealId] = useState(null);
  const [impactWarning, setImpactWarning] = useState(null);
  const [checkingImpact, setCheckingImpact] = useState(false);
  const [submittingSchedule, setSubmittingSchedule] = useState(false);
  const [retryingId, setRetryingId] = useState(null);
  const [feedback, setFeedback] = useState(null);

  const authHeaders = () => {
    const token = authManager.getToken() || localStorage.getItem('token') || '';
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  };

  const fetchRooms = useCallback(async () => {
    try {
      const res = await fetch('/api/settings/room-pins', { headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.rooms)) {
        setRooms(data.rooms);
        if (data.rooms.length > 0) {
          setSchedRows(prev => prev.map((row, idx) => (
            idx === 0 && !row.room_id ? { ...row, room_id: String(data.rooms[0].id) } : row
          )));
        }
      }
    } catch (_) {}
  }, []);

  const fetchSchedules = useCallback(async () => {
    if (!isAdminUser) return;
    try {
      const res = await fetch('/api/settings/room-pin-schedules', { headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.schedules)) {
        setSchedules(data.schedules);
      }
    } catch (_) {}
  }, [isAdminUser]);

  useEffect(() => {
    fetchRooms();
    if (isAdminUser) fetchSchedules();
  }, [fetchRooms, fetchSchedules, isAdminUser]);

  const toggleRevealRoom = (roomId) => {
    setRevealedRoomIds(prev => ({ ...prev, [roomId]: !prev[roomId] }));
  };

  const handleStartEditRoomPin = (room) => {
    setRevealedRoomIds(prev => ({ ...prev, [room.id]: true }));
    setEditingPins(prev => ({
      ...prev,
      [room.id]: {
        pin_code: room.pin_code || '',
        builtland_pin_code: room.builtland_pin_code || ''
      }
    }));
  };

  const handleSaveRoomPin = async (roomId) => {
    const draft = editingPins[roomId];
    if (!draft) return;
    setSavingRoomId(roomId);
    setFeedback(null);
    try {
      const res = await fetch(`/api/settings/room-pins/${roomId}`, {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({
          pin_code: draft.pin_code,
          builtland_pin_code: draft.builtland_pin_code
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setEditingPins(prev => {
          const next = { ...prev };
          delete next[roomId];
          return next;
        });
        await fetchRooms();
        setFeedback({ type: 'success', text: data.message || 'บันทึกรหัสเข้าห้องเรียบร้อยแล้ว' });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถบันทึกรหัสเข้าห้องได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setSavingRoomId(null);
    }
  };

  // Detect duplicate (room_id, pin_type) pairs in the current batch
  const duplicateRowKeys = useMemo(() => {
    const counts = new Map();
    for (const r of schedRows) {
      if (!r.room_id) continue;
      const k = `${r.room_id}:${r.pin_type}`;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const dups = new Set();
    for (const r of schedRows) {
      if (!r.room_id) continue;
      const k = `${r.room_id}:${r.pin_type}`;
      if ((counts.get(k) || 0) > 1) dups.add(r.key);
    }
    return dups;
  }, [schedRows]);

  const runImpactCheck = async (effectiveAt, rows) => {
    const validItems = (rows || [])
      .filter((r) => r.room_id)
      .map((r) => ({
        room_id: Number(r.room_id),
        pin_type: r.pin_type || 'general',
        new_pin: (r.new_pin || '').trim() || undefined,
        schedule_id: editingScheduleId || undefined
      }));
    if (!isAdminUser || !effectiveAt || validItems.length === 0) {
      setImpactWarning(null);
      return null;
    }
    setCheckingImpact(true);
    try {
      const res = await fetch('/api/settings/room-pin-schedules/check-impact', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          effective_at: effectiveAt,
          items: validItems
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.hasWarnings) {
        setImpactWarning(data);
        return data;
      }
      setImpactWarning(null);
      return data;
    } catch (_) {
      return null;
    } finally {
      setCheckingImpact(false);
    }
  };

  const handleAddScheduleRow = () => {
    const usedPairs = new Set(schedRows.map((r) => `${r.room_id}:${r.pin_type}`));
    let nextRoomId = rooms[0] ? String(rooms[0].id) : '';
    let nextPinType = 'general';

    outer: for (const rm of rooms) {
      for (const pt of ['general', 'builtland']) {
        if (!usedPairs.has(`${rm.id}:${pt}`)) {
          nextRoomId = String(rm.id);
          nextPinType = pt;
          break outer;
        }
      }
    }

    const nextRows = [...schedRows, makeScheduleRow(nextRoomId, nextPinType, '')];
    setSchedRows(nextRows);
    if (schedEffectiveAt) runImpactCheck(schedEffectiveAt, nextRows);
  };

  const handleUpdateScheduleRow = (rowKey, patch) => {
    const nextRows = schedRows.map((r) => (r.key === rowKey ? { ...r, ...patch } : r));
    setSchedRows(nextRows);
    if (patch.room_id !== undefined || patch.pin_type !== undefined) {
      if (schedEffectiveAt) runImpactCheck(schedEffectiveAt, nextRows);
    }
  };

  const handleRemoveScheduleRow = (rowKey) => {
    if (schedRows.length <= 1) return;
    const nextRows = schedRows.filter((r) => r.key !== rowKey);
    setSchedRows(nextRows);
    if (schedEffectiveAt) runImpactCheck(schedEffectiveAt, nextRows);
  };

  const resetScheduleForm = () => {
    setEditingScheduleId(null);
    setSchedEffectiveAt('');
    setSchedRows([makeScheduleRow(rooms[0] ? String(rooms[0].id) : '', 'general', '')]);
    setImpactWarning(null);
  };

  const handleToggleRevealSchedulePin = async (schedId) => {
    if (!isAdminUser) return;
    if (revealedSchedulePins[schedId] !== undefined) {
      setRevealedSchedulePins((prev) => {
        const next = { ...prev };
        delete next[schedId];
        return next;
      });
      return;
    }
    setLoadingRevealId(schedId);
    try {
      const res = await fetch(`/api/settings/room-pin-schedules/${schedId}/pin`, { headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.new_pin !== undefined) {
        setRevealedSchedulePins((prev) => ({ ...prev, [schedId]: data.new_pin }));
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่มีสิทธิ์เปิดดูรหัสผ่านกำหนดการนี้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setLoadingRevealId(null);
    }
  };

  const handleStartEditSchedule = async (sched) => {
    setFeedback(null);
    let pinValue = revealedSchedulePins[sched.id] || '';
    if (!pinValue) {
      try {
        const res = await fetch(`/api/settings/room-pin-schedules/${sched.id}/pin`, { headers: authHeaders() });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success && data.new_pin) {
          pinValue = data.new_pin;
        }
      } catch (_) {}
    }
    const eff = String(sched.effective_at || '').replace(' ', 'T').slice(0, 16);
    const editRow = makeScheduleRow(String(sched.room_id), sched.pin_type || 'general', pinValue);
    setEditingScheduleId(sched.id);
    setSchedEffectiveAt(eff);
    setSchedRows([editRow]);
    runImpactCheck(eff, [editRow]);
  };

  const handleSaveSchedule = async (e) => {
    e.preventDefault();
    if (!isAdminUser) return;
    setFeedback(null);

    if (!schedEffectiveAt) {
      setFeedback({ type: 'error', text: 'กรุณาเลือกวัน–เวลาที่มีผล (เวลาไทย)' });
      return;
    }
    if (duplicateRowKeys.size > 0) {
      setFeedback({ type: 'error', text: 'พบห้องและประเภทรหัสซ้ำในชุดเดียวกัน กรุณาแก้ไขก่อนบันทึก' });
      return;
    }
    for (let i = 0; i < schedRows.length; i++) {
      const r = schedRows[i];
      if (!r.room_id) {
        setFeedback({ type: 'error', text: `แถวที่ ${i + 1}: กรุณาเลือกห้องประชุม` });
        return;
      }
      const cleanPin = String(r.new_pin || '').trim();
      if (cleanPin.length < 4 || cleanPin.length > 12) {
        setFeedback({ type: 'error', text: `แถวที่ ${i + 1}: กรุณาระบุรหัสใหม่ 4–12 ตัวอักษร/ตัวเลข` });
        return;
      }
    }

    const impact = await runImpactCheck(schedEffectiveAt, schedRows);
    if (impact && impact.hasWarnings && sysConfirm) {
      const roomBlocks = Array.isArray(impact.byRoom) && impact.byRoom.some((r) => r.hasWarnings)
        ? impact.byRoom
            .filter((r) => r.hasWarnings)
            .map((r) => {
              const typeLabel = r.pin_type === 'builtland' ? 'พนักงาน Builtland' : 'ลูกค้าทั่วไป';
              const totalCount =
                (r.spanningBookings?.length || 0) +
                (r.confirmedSentBookings?.length || 0) +
                (r.savedPinNoDeliveryBookings?.length || 0) +
                (r.confirmedNotSentBookings?.length || 0) +
                (r.unknownStatusBookings?.length || 0);
              const lines = (r.warningMessages || []).map((m) => `  • ${m}`).join('\n');
              return `${r.room_name} (${typeLabel}) — กระทบ ${totalCount} รายการ\n${lines}`;
            })
            .join('\n\n')
        : impact.warningMessages.map((m) => `• ${m}`).join('\n');
      const ok = await sysConfirm(
        `คำเตือนผลกระทบก่อนบันทึกกำหนดการเปลี่ยนรหัส:\n\n${roomBlocks}\n\nต้องการบันทึกกำหนดการเปลี่ยนรหัสนี้ต่อหรือไม่?`
      );
      if (!ok) return;
    }

    setSubmittingSchedule(true);
    try {
      let res;
      if (editingScheduleId) {
        const row = schedRows[0];
        res = await fetch(`/api/settings/room-pin-schedules/${editingScheduleId}`, {
          method: 'PUT',
          headers: authHeaders(),
          body: JSON.stringify({
            room_id: Number(row.room_id),
            pin_type: row.pin_type,
            new_pin: row.new_pin.trim(),
            effective_at: schedEffectiveAt
          })
        });
      } else {
        res = await fetch('/api/settings/room-pin-schedules', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            effective_at: schedEffectiveAt,
            items: schedRows.map((r) => ({
              room_id: Number(r.room_id),
              pin_type: r.pin_type,
              new_pin: r.new_pin.trim()
            }))
          })
        });
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        const savedCount = schedRows.length;
        const wasEdit = Boolean(editingScheduleId);
        resetScheduleForm();
        setRevealedSchedulePins({});
        await fetchSchedules();
        setFeedback({
          type: 'success',
          text: wasEdit
            ? 'แก้ไขกำหนดการเปลี่ยนรหัสเรียบร้อยแล้ว'
            : `ตั้งเวลาให้รหัสใหม่มีผลใน POS เรียบร้อยแล้ว (${savedCount} รายการ)`
        });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถบันทึกกำหนดการได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setSubmittingSchedule(false);
    }
  };

  const handleCancelSchedule = async (sched) => {
    if (!isAdminUser) return;
    if (sysConfirm) {
      const ok = await sysConfirm(`ยืนยันยกเลิกกำหนดการเปลี่ยนรหัสห้อง ${sched.room_name} (${formatBkkLocal(sched.effective_at)}) หรือไม่?`);
      if (!ok) return;
    }
    setFeedback(null);
    try {
      const res = await fetch(`/api/settings/room-pin-schedules/${sched.id}/cancel`, {
        method: 'POST',
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        await fetchSchedules();
        setFeedback({ type: 'success', text: 'ยกเลิกกำหนดการเปลี่ยนรหัสเรียบร้อยแล้ว' });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถยกเลิกกำหนดการได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    }
  };

  const handleRetryLineNotification = async (schedId) => {
    if (!isAdminUser) return;
    setRetryingId(schedId);
    setFeedback(null);
    try {
      const res = await fetch(`/api/settings/room-pin-schedules/${schedId}/retry-notification`, {
        method: 'POST',
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      await fetchSchedules();
      if (res.ok && data.success) {
        setFeedback({ type: 'success', text: data.message || 'ส่งแจ้งเตือน LINE ซ้ำสำเร็จ' });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ส่งแจ้งเตือน LINE ซ้ำไม่สำเร็จ' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setRetryingId(null);
    }
  };

  const renderStatusBadge = (status) => {
    const map = {
      pending: { label: 'รอมีผล', bg: 'rgba(14, 165, 233, 0.14)', color: '#0369a1' },
      processing: { label: 'กำลังดำเนินการ', bg: 'rgba(245, 158, 11, 0.14)', color: '#b45309' },
      applied: { label: 'มีผลแล้ว', bg: 'rgba(16, 185, 129, 0.14)', color: '#059669' },
      failed: { label: 'อัปเดตไม่สำเร็จ', bg: 'rgba(239, 68, 68, 0.14)', color: '#dc2626' },
      cancelled: { label: 'ยกเลิกแล้ว', bg: 'rgba(148, 163, 184, 0.2)', color: '#64748b' }
    };
    const cfg = map[status] || map.pending;
    return (
      <span style={{ display: 'inline-block', padding: '3px 10px', borderRadius: '999px', fontSize: '0.74rem', fontWeight: 700, backgroundColor: cfg.bg, color: cfg.color }}>
        {cfg.label}
      </span>
    );
  };

  const renderNotifBadge = (sched) => {
    if (sched.status === 'pending' || sched.status === 'cancelled') return <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>-</span>;
    if (sched.notification_status === 'sent') {
      return <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#059669' }}>ส่ง LINE แล้ว</span>;
    }
    if (sched.notification_status === 'skipped_unlinked') {
      return <span style={{ fontSize: '0.74rem', fontWeight: 600, color: '#64748b' }}>ยังไม่เชื่อมกลุ่ม LINE</span>;
    }
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }}>
        <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#dc2626' }}>
          ส่ง LINE ไม่สำเร็จ {sched.notification_error ? `(${sched.notification_error})` : ''}
        </span>
        {isAdminUser && (
          <button
            type="button"
            onClick={() => handleRetryLineNotification(sched.id)}
            disabled={retryingId === sched.id}
            style={{
              height: '28px',
              padding: '0 10px',
              borderRadius: '6px',
              border: 'none',
              background: '#132440',
              color: '#fff',
              fontSize: '0.72rem',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px'
            }}
          >
            <Send size={12} />
            {retryingId === sched.id ? 'กำลังส่ง...' : 'ส่งแจ้งเตือนซ้ำ'}
          </button>
        )}
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '24px', maxWidth: '980px', width: '100%' }}>
      {feedback && (
        <div
          role="alert"
          style={{
            padding: '12px 14px',
            borderRadius: '12px',
            backgroundColor: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)',
            border: `1px solid ${feedback.type === 'success' ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)'}`,
            color: feedback.type === 'success' ? '#059669' : '#dc2626',
            fontSize: '0.84rem',
            fontWeight: 700
          }}
        >
          {feedback.type === 'success' ? '✅ ' : '❌ '}
          {feedback.text}
        </div>
      )}

      {/* Section 1: Current Room PINs (Masked by default) */}
      <section style={{
        background: 'var(--glass-bg)',
        border: '1px solid var(--glass-border)',
        borderRadius: '20px',
        padding: '22px 24px',
        boxShadow: 'var(--glass-shadow)',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px'
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-main)' }}>
              <KeyRound size={20} style={{ color: '#0ea5e9' }} />
              รหัสเข้าห้องปัจจุบัน
            </h3>
            <p style={{ margin: '4px 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              ซ่อนตัวเลขรหัสไว้โดยค่าเริ่มต้น กด “เปิดดูรหัส” เพื่อแสดงหรือแก้ไขรหัสเข้าห้องแต่ละห้อง
            </p>
          </div>
          <button
            type="button"
            onClick={fetchRooms}
            style={{ height: '34px', padding: '0 12px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.8rem', fontWeight: 600 }}
          >
            <RefreshCw size={14} /> รีเฟรช
          </button>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ backgroundColor: 'rgba(148, 163, 184, 0.08)', borderBottom: '1px solid var(--border-color)' }}>
                <th style={{ textAlign: 'left', padding: '10px 14px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>ห้องประชุม</th>
                <th style={{ textAlign: 'center', padding: '10px 12px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>รหัสลูกค้าทั่วไป</th>
                <th style={{ textAlign: 'center', padding: '10px 12px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>รหัสพนักงาน Builtland</th>
                <th style={{ textAlign: 'right', padding: '10px 14px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>จัดการ</th>
              </tr>
            </thead>
            <tbody>
              {rooms.map(room => {
                const isRevealed = Boolean(revealedRoomIds[room.id]);
                const draft = editingPins[room.id];
                return (
                  <tr key={room.id} style={{ borderBottom: '1px solid var(--border-color)' }}>
                    <td style={{ padding: '12px 14px', fontWeight: 700, fontSize: '0.88rem', color: 'var(--text-main)' }}>
                      {room.name}
                    </td>
                    <td style={{ padding: '12px', textAlign: 'center', fontFamily: 'monospace', fontSize: '0.92rem' }}>
                      {draft ? (
                        <input
                          type="text"
                          value={draft.pin_code}
                          onChange={e => setEditingPins(prev => ({ ...prev, [room.id]: { ...prev[room.id], pin_code: e.target.value } }))}
                          placeholder="รหัสลูกค้าทั่วไป"
                          style={{ width: '120px', height: '34px', textAlign: 'center', borderRadius: '8px', border: '1px solid var(--border-color)', padding: '0 8px' }}
                        />
                      ) : (
                        <span>{room.pin_code ? (isRevealed ? room.pin_code : '••••••') : '-'}</span>
                      )}
                    </td>
                    <td style={{ padding: '12px', textAlign: 'center', fontFamily: 'monospace', fontSize: '0.92rem' }}>
                      {draft ? (
                        <input
                          type="text"
                          value={draft.builtland_pin_code}
                          onChange={e => setEditingPins(prev => ({ ...prev, [room.id]: { ...prev[room.id], builtland_pin_code: e.target.value } }))}
                          placeholder="รหัส Builtland"
                          style={{ width: '120px', height: '34px', textAlign: 'center', borderRadius: '8px', border: '1px solid var(--border-color)', padding: '0 8px' }}
                        />
                      ) : (
                        <span>{room.builtland_pin_code ? (isRevealed ? room.builtland_pin_code : '••••••') : '-'}</span>
                      )}
                    </td>
                    <td style={{ padding: '12px 14px', textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        {draft ? (
                          <>
                            <button
                              type="button"
                              onClick={() => handleSaveRoomPin(room.id)}
                              disabled={savingRoomId === room.id}
                              style={{ height: '32px', padding: '0 12px', borderRadius: '8px', border: 'none', background: '#059669', color: '#fff', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                            >
                              <Save size={13} /> บันทึก
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingPins(prev => { const n = { ...prev }; delete n[room.id]; return n; })}
                              style={{ height: '32px', padding: '0 10px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'transparent', color: 'var(--text-muted)', fontSize: '0.76rem', cursor: 'pointer' }}
                            >
                              ยกเลิก
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => toggleRevealRoom(room.id)}
                              style={{ height: '32px', padding: '0 10px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'transparent', color: 'var(--text-main)', fontSize: '0.76rem', fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                            >
                              {isRevealed ? <EyeOff size={13} /> : <Eye size={13} />}
                              {isRevealed ? 'ซ่อนรหัส' : 'เปิดดูรหัส'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleStartEditRoomPin(room)}
                              style={{ height: '32px', padding: '0 10px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'transparent', color: 'var(--primary-color)', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                            >
                              <Edit2 size={13} /> แก้ไข
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Section 2: Scheduled Room PIN Activation (Admin only) */}
      {isAdminUser && (
        <section style={{
          background: 'var(--glass-bg)',
          border: '1px solid var(--glass-border)',
          borderRadius: '20px',
          padding: '22px 24px',
          boxShadow: 'var(--glass-shadow)',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px'
        }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-main)' }}>
              <CalendarClock size={20} style={{ color: '#f59e0b' }} />
              ตั้งเวลาให้รหัสใหม่มีผลใน POS (เวลาไทย)
            </h3>
            <p style={{ margin: '4px 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              ตั้งให้ตรงกับวันและเวลาที่ตั้งรหัสใหม่ไว้ล่วงหน้าที่ตัวล็อกประตู ระบบฝั่งเซิร์ฟเวอร์จะอัปเดตรหัสใน POS อัตโนมัติแม้ไม่มีใครเปิด POS และแจ้งเตือนเข้ากลุ่ม LINE พนักงาน
            </p>
          </div>

          <form onSubmit={handleSaveSchedule} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* Shared Effective Date-Time Picker (once per batch) */}
            <div style={{ maxWidth: '340px', width: '100%' }}>
              <label htmlFor="room-pin-effective-at" style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                วัน–เวลาที่มีผล (เวลาไทย)
              </label>
              <ThaiDateTimePicker
                id="room-pin-effective-at"
                value={schedEffectiveAt}
                onChange={(nextIso) => {
                  setSchedEffectiveAt(nextIso);
                  runImpactCheck(nextIso, schedRows);
                }}
              />
            </div>

            {/* Room / PIN Type / New PIN Rows */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {schedRows.map((row, idx) => {
                const isDup = duplicateRowKeys.has(row.key);
                return (
                  <div
                    key={row.key}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                      gap: '10px',
                      alignItems: 'end',
                      padding: '12px',
                      borderRadius: '12px',
                      backgroundColor: isDup ? 'rgba(239, 68, 68, 0.06)' : 'rgba(148, 163, 184, 0.06)',
                      border: isDup ? '1px solid rgba(239, 68, 68, 0.5)' : '1px solid var(--border-color)'
                    }}
                  >
                    <div>
                      <label style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                        ห้องประชุม {schedRows.length > 1 ? `#${idx + 1}` : ''}
                      </label>
                      <select
                        className="form-control"
                        aria-label={`ห้องประชุมแถวที่ ${idx + 1}`}
                        value={row.room_id}
                        disabled={Boolean(editingScheduleId)}
                        onChange={(e) => handleUpdateScheduleRow(row.key, { room_id: e.target.value })}
                        style={{ height: '40px', borderRadius: '10px', width: '100%' }}
                      >
                        {rooms.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                      </select>
                    </div>

                    <div>
                      <label style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                        ประเภทรหัส
                      </label>
                      <select
                        className="form-control"
                        aria-label={`ประเภทรหัสแถวที่ ${idx + 1}`}
                        value={row.pin_type}
                        onChange={(e) => handleUpdateScheduleRow(row.key, { pin_type: e.target.value })}
                        style={{ height: '40px', borderRadius: '10px', width: '100%' }}
                      >
                        <option value="general">รหัสลูกค้าทั่วไป</option>
                        <option value="builtland">รหัสพนักงาน Builtland</option>
                      </select>
                    </div>

                    <div>
                      <label style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                        รหัสใหม่
                      </label>
                      <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                        <input
                          type="text"
                          className="form-control"
                          aria-label={`รหัสใหม่แถวที่ ${idx + 1}`}
                          placeholder="เช่น 482910"
                          value={row.new_pin}
                          onChange={(e) => handleUpdateScheduleRow(row.key, { new_pin: e.target.value })}
                          required
                          style={{ height: '40px', borderRadius: '10px', width: '100%' }}
                        />
                        {!editingScheduleId && schedRows.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveScheduleRow(row.key)}
                            title="ลบแถวนี้"
                            aria-label={`ลบแถวที่ ${idx + 1}`}
                            style={{
                              height: '40px',
                              width: '40px',
                              flexShrink: 0,
                              borderRadius: '10px',
                              border: '1px solid rgba(239, 68, 68, 0.35)',
                              background: 'rgba(239, 68, 68, 0.08)',
                              color: '#dc2626',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'pointer'
                            }}
                          >
                            <Trash2 size={16} />
                          </button>
                        )}
                      </div>
                    </div>

                    {isDup && (
                      <div style={{ gridColumn: '1 / -1', fontSize: '0.76rem', fontWeight: 700, color: '#dc2626' }}>
                        ⚠️ ห้องและประเภทรหัสนี้ซ้ำกับแถวอื่นในชุดเดียวกัน
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Action Row: + เพิ่มห้อง & บันทึกกำหนดการ N รายการ */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', justifyContent: 'space-between' }}>
              {!editingScheduleId ? (
                <button
                  type="button"
                  onClick={handleAddScheduleRow}
                  style={{
                    height: '40px',
                    padding: '0 14px',
                    borderRadius: '10px',
                    border: '1px dashed #2563eb',
                    background: 'rgba(37, 99, 235, 0.06)',
                    color: '#1d4ed8',
                    fontSize: '0.84rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  <Plus size={16} /> เพิ่มห้อง
                </button>
              ) : (
                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#0369a1' }}>
                  กำลังแก้ไขกำหนดการ #{editingScheduleId}
                </span>
              )}

              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="submit"
                  disabled={submittingSchedule || checkingImpact || duplicateRowKeys.size > 0}
                  className="btn btn-primary"
                  style={{ height: '40px', padding: '0 18px', borderRadius: '10px', fontWeight: 700, cursor: 'pointer' }}
                >
                  {submittingSchedule
                    ? 'กำลังบันทึก...'
                    : (editingScheduleId ? 'บันทึกการแก้ไข' : `บันทึกกำหนดการ ${schedRows.length} รายการ`)}
                </button>
                {editingScheduleId && (
                  <button
                    type="button"
                    onClick={resetScheduleForm}
                    style={{ height: '40px', padding: '0 14px', borderRadius: '10px', border: '1px solid var(--border-color)', background: 'transparent', cursor: 'pointer' }}
                  >
                    ยกเลิก
                  </button>
                )}
              </div>
            </div>
          </form>

          {impactWarning && impactWarning.hasWarnings && (
            <div style={{
              padding: '12px 14px',
              borderRadius: '12px',
              backgroundColor: 'rgba(245, 158, 11, 0.12)',
              border: '1px solid rgba(245, 158, 11, 0.4)',
              color: '#b45309',
              fontSize: '0.82rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px'
            }}>
              <div style={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: '6px' }}>
                <AlertTriangle size={16} /> คำเตือนผลกระทบก่อนบันทึกกำหนดการ (แยกตามห้อง)
              </div>
              {Array.isArray(impactWarning.byRoom) && impactWarning.byRoom.some((r) => r.hasWarnings)
                ? impactWarning.byRoom.filter((r) => r.hasWarnings).map((roomWarn, idx) => {
                    const totalAffected =
                      (roomWarn.spanningBookings?.length || 0) +
                      (roomWarn.confirmedSentBookings?.length || 0) +
                      (roomWarn.savedPinNoDeliveryBookings?.length || 0) +
                      (roomWarn.confirmedNotSentBookings?.length || 0) +
                      (roomWarn.unknownStatusBookings?.length || 0);
                    return (
                      <div key={`${roomWarn.room_id}-${roomWarn.pin_type}-${idx}`} style={{ paddingLeft: '8px', borderLeft: '3px solid rgba(245, 158, 11, 0.65)' }}>
                        <div style={{ fontWeight: 700 }}>
                          {roomWarn.room_name} · ประเภทรหัส: {roomWarn.pin_type === 'builtland' ? 'พนักงาน Builtland' : 'ลูกค้าทั่วไป'} · จำนวน {totalAffected} รายการ
                        </div>
                        {roomWarn.warningMessages.map((msg, mIdx) => (
                          <div key={mIdx}>• {msg}</div>
                        ))}
                      </div>
                    );
                  })
                : impactWarning.warningMessages.map((msg, idx) => (
                    <div key={idx}>• {msg}</div>
                  ))}
            </div>
          )}

          {/* Schedules Table (Separate columns: ห้องประชุม, ประเภทรหัส, รหัสใหม่) */}
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ backgroundColor: 'rgba(148, 163, 184, 0.08)', borderBottom: '1px solid var(--border-color)' }}>
                  <th style={{ textAlign: 'left', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>ห้องประชุม</th>
                  <th style={{ textAlign: 'left', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>ประเภทรหัส</th>
                  <th style={{ textAlign: 'center', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>รหัสใหม่</th>
                  <th style={{ textAlign: 'left', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>เวลาที่กำหนด</th>
                  <th style={{ textAlign: 'left', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>เวลาดำเนินการจริง</th>
                  <th style={{ textAlign: 'center', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>สถานะ POS</th>
                  <th style={{ textAlign: 'left', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>แจ้งเตือนกลุ่ม LINE</th>
                  <th style={{ textAlign: 'right', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>จัดการ</th>
                </tr>
              </thead>
              <tbody>
                {schedules.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ padding: '18px', textAlign: 'center', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                      ยังไม่มีกำหนดการเปลี่ยนรหัสเข้าห้อง
                    </td>
                  </tr>
                ) : schedules.map(sched => {
                  const revealedPin = revealedSchedulePins[sched.id];
                  const isRevealed = revealedPin !== undefined;
                  return (
                    <tr key={sched.id} style={{ borderBottom: '1px solid var(--border-color)' }}>
                      <td style={{ padding: '10px 12px', fontSize: '0.84rem', fontWeight: 700, color: 'var(--text-main)' }}>
                        {sched.room_name}
                      </td>
                      <td style={{ padding: '10px 12px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                        {sched.pin_type === 'builtland' ? 'พนักงาน Builtland' : 'ลูกค้าทั่วไป'}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{ fontFamily: 'monospace', fontSize: '0.88rem', fontWeight: 700, color: 'var(--text-main)' }}>
                            {isRevealed ? revealedPin : '••••••'}
                          </span>
                          {isAdminUser && (
                            <button
                              type="button"
                              onClick={() => handleToggleRevealSchedulePin(sched.id)}
                              disabled={loadingRevealId === sched.id}
                              title={isRevealed ? 'ซ่อนรหัสใหม่' : 'เปิดดูรหัสใหม่'}
                              aria-label={isRevealed ? `ซ่อนรหัสใหม่กำหนดการ ${sched.id}` : `เปิดดูรหัสใหม่กำหนดการ ${sched.id}`}
                              style={{
                                height: '26px',
                                padding: '0 7px',
                                borderRadius: '6px',
                                border: '1px solid var(--border-color)',
                                background: 'transparent',
                                color: 'var(--text-muted)',
                                fontSize: '0.7rem',
                                fontWeight: 600,
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '3px'
                              }}
                            >
                              {isRevealed ? <EyeOff size={12} /> : <Eye size={12} />}
                              {loadingRevealId === sched.id ? '...' : (isRevealed ? 'ซ่อน' : 'ดู')}
                            </button>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: '10px 12px', fontSize: '0.82rem', color: 'var(--text-main)', whiteSpace: 'nowrap' }}>
                        {formatBkkLocal(sched.effective_at)}
                      </td>
                      <td style={{ padding: '10px 12px', fontSize: '0.82rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                        {sched.applied_at ? formatBkkLocal(sched.applied_at) : '-'}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                        {renderStatusBadge(sched.status)}
                        {sched.error_message && (
                          <div style={{ fontSize: '0.72rem', color: '#dc2626', marginTop: '3px' }}>{sched.error_message}</div>
                        )}
                      </td>
                      <td style={{ padding: '10px 12px' }}>
                        {renderNotifBadge(sched)}
                      </td>
                      <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                        {sched.status === 'pending' && (
                          <div style={{ display: 'inline-flex', gap: '6px' }}>
                            <button
                              type="button"
                              onClick={() => handleStartEditSchedule(sched)}
                              style={{ height: '30px', padding: '0 8px', borderRadius: '6px', border: '1px solid var(--border-color)', background: 'transparent', fontSize: '0.74rem', fontWeight: 600, cursor: 'pointer' }}
                            >
                              แก้ไข
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCancelSchedule(sched)}
                              style={{ height: '30px', padding: '0 8px', borderRadius: '6px', border: 'none', background: 'rgba(239, 68, 68, 0.12)', color: '#dc2626', fontSize: '0.74rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                            >
                              <XCircle size={13} /> ยกเลิก
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

export default RoomPinSettings;
