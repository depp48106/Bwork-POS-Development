import React, { useState, useEffect, useCallback } from 'react';
import { KeyRound, Eye, EyeOff, Save, Clock, AlertTriangle, RefreshCw, XCircle, Edit2, Send, CheckCircle2, CalendarClock } from 'lucide-react';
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

function RoomPinSettings({ sysAlert, sysConfirm }) {
  const currentUser = authManager.getUser();
  const isAdminUser = isStrictAdmin(currentUser);

  const [rooms, setRooms] = useState([]);
  const [revealedRoomIds, setRevealedRoomIds] = useState({});
  const [editingPins, setEditingPins] = useState({});
  const [savingRoomId, setSavingRoomId] = useState(null);

  // Scheduled PIN Activation state (Admin only)
  const [schedules, setSchedules] = useState([]);
  const [schedForm, setSchedForm] = useState({
    room_id: '',
    pin_type: 'general',
    new_pin: '',
    effective_at: ''
  });
  const [editingScheduleId, setEditingScheduleId] = useState(null);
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
        if (data.rooms.length > 0 && !schedForm.room_id) {
          setSchedForm(prev => ({ ...prev, room_id: String(data.rooms[0].id) }));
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

  const runImpactCheck = async (form) => {
    if (!isAdminUser || !form.room_id || !form.effective_at) {
      setImpactWarning(null);
      return null;
    }
    setCheckingImpact(true);
    try {
      const res = await fetch('/api/settings/room-pin-schedules/check-impact', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          room_id: Number(form.room_id),
          pin_type: form.pin_type,
          effective_at: form.effective_at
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

  const handleSaveSchedule = async (e) => {
    e.preventDefault();
    if (!isAdminUser) return;
    setFeedback(null);

    if (!schedForm.effective_at) {
      setFeedback({ type: 'error', text: 'กรุณาเลือกวัน–เวลาที่มีผล (เวลาไทย)' });
      return;
    }

    const impact = await runImpactCheck(schedForm);
    if (impact && impact.hasWarnings && sysConfirm) {
      const ok = await sysConfirm(
        `คำเตือนผลกระทบต่อรายการจอง:\n\n• ${impact.warningMessages.join('\n• ')}\n\nต้องการบันทึกกำหนดการเปลี่ยนรหัสนี้ต่อหรือไม่?`
      );
      if (!ok) return;
    }

    setSubmittingSchedule(true);
    try {
      const url = editingScheduleId
        ? `/api/settings/room-pin-schedules/${editingScheduleId}`
        : '/api/settings/room-pin-schedules';
      const method = editingScheduleId ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method,
        headers: authHeaders(),
        body: JSON.stringify({
          room_id: Number(schedForm.room_id),
          pin_type: schedForm.pin_type,
          new_pin: schedForm.new_pin.trim(),
          effective_at: schedForm.effective_at
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setSchedForm(prev => ({ ...prev, new_pin: '', effective_at: '' }));
        setEditingScheduleId(null);
        setImpactWarning(null);
        await fetchSchedules();
        setFeedback({
          type: 'success',
          text: editingScheduleId ? 'แก้ไขกำหนดการเปลี่ยนรหัสเรียบร้อยแล้ว' : 'ตั้งเวลาให้รหัสใหม่มีผลใน POS เรียบร้อยแล้ว'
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

          <form onSubmit={handleSaveSchedule} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', alignItems: 'end' }}>
            <div>
              <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>ห้องประชุม</label>
              <select
                className="form-control"
                value={schedForm.room_id}
                disabled={Boolean(editingScheduleId)}
                onChange={e => {
                  const next = { ...schedForm, room_id: e.target.value };
                  setSchedForm(next);
                  runImpactCheck(next);
                }}
                style={{ height: '40px', borderRadius: '10px', width: '100%' }}
              >
                {rooms.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </div>

            <div>
              <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>ประเภทรหัส</label>
              <select
                className="form-control"
                value={schedForm.pin_type}
                onChange={e => {
                  const next = { ...schedForm, pin_type: e.target.value };
                  setSchedForm(next);
                  runImpactCheck(next);
                }}
                style={{ height: '40px', borderRadius: '10px', width: '100%' }}
              >
                <option value="general">รหัสลูกค้าทั่วไป</option>
                <option value="builtland">รหัสพนักงาน Builtland</option>
              </select>
            </div>

            <div>
              <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>รหัสใหม่</label>
              <input
                type="text"
                className="form-control"
                placeholder="เช่น 482910"
                value={schedForm.new_pin}
                onChange={e => setSchedForm({ ...schedForm, new_pin: e.target.value })}
                required
                style={{ height: '40px', borderRadius: '10px', width: '100%' }}
              />
            </div>

            <div>
              <label htmlFor="room-pin-effective-at" style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>วัน–เวลาที่มีผล (เวลาไทย)</label>
              <ThaiDateTimePicker
                id="room-pin-effective-at"
                value={schedForm.effective_at}
                onChange={(nextIso) => {
                  const next = { ...schedForm, effective_at: nextIso };
                  setSchedForm(next);
                  runImpactCheck(next);
                }}
              />
            </div>

            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="submit"
                disabled={submittingSchedule || checkingImpact}
                className="btn btn-primary"
                style={{ height: '40px', padding: '0 16px', borderRadius: '10px', fontWeight: 700, cursor: 'pointer', flex: 1 }}
              >
                {submittingSchedule ? 'กำลังบันทึก...' : (editingScheduleId ? 'บันทึกการแก้ไข' : 'บันทึกกำหนดการ')}
              </button>
              {editingScheduleId && (
                <button
                  type="button"
                  onClick={() => { setEditingScheduleId(null); setSchedForm(prev => ({ ...prev, new_pin: '', effective_at: '' })); setImpactWarning(null); }}
                  style={{ height: '40px', padding: '0 12px', borderRadius: '10px', border: '1px solid var(--border-color)', background: 'transparent', cursor: 'pointer' }}
                >
                  ยกเลิก
                </button>
              )}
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
              gap: '4px'
            }}>
              <div style={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: '6px' }}>
                <AlertTriangle size={16} /> คำเตือนผลกระทบก่อนบันทึกกำหนดการ
              </div>
              {impactWarning.warningMessages.map((msg, idx) => (
                <div key={idx}>• {msg}</div>
              ))}
            </div>
          )}

          {/* Schedules Table */}
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ backgroundColor: 'rgba(148, 163, 184, 0.08)', borderBottom: '1px solid var(--border-color)' }}>
                  <th style={{ textAlign: 'left', padding: '10px 12px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>ห้อง / ประเภท</th>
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
                    <td colSpan={6} style={{ padding: '18px', textAlign: 'center', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                      ยังไม่มีกำหนดการเปลี่ยนรหัสเข้าห้อง
                    </td>
                  </tr>
                ) : schedules.map(sched => (
                  <tr key={sched.id} style={{ borderBottom: '1px solid var(--border-color)' }}>
                    <td style={{ padding: '10px 12px', fontSize: '0.84rem' }}>
                      <div style={{ fontWeight: 700, color: 'var(--text-main)' }}>{sched.room_name}</div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                        {sched.pin_type === 'builtland' ? 'พนักงาน Builtland' : 'ลูกค้าทั่วไป'}
                      </div>
                    </td>
                    <td style={{ padding: '10px 12px', fontSize: '0.82rem', color: 'var(--text-main)' }}>
                      {formatBkkLocal(sched.effective_at)}
                    </td>
                    <td style={{ padding: '10px 12px', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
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
                            onClick={() => {
                              setEditingScheduleId(sched.id);
                              const nextForm = {
                                room_id: String(sched.room_id),
                                pin_type: sched.pin_type || 'general',
                                new_pin: sched.new_pin || '',
                                effective_at: String(sched.effective_at || '').replace(' ', 'T').slice(0, 16)
                              };
                              setSchedForm(nextForm);
                              runImpactCheck(nextForm);
                            }}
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
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

export default RoomPinSettings;
