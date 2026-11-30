import React, { useState, useEffect, useCallback } from 'react';
import { Users, CheckCircle2, AlertCircle, RefreshCw, Link2, Send, Copy, Check, Clock } from 'lucide-react';
import { authManager } from '../authManager';

function isStrictAdmin(user) {
  if (!user) return false;
  const role = String(user.role || '').toLowerCase().trim();
  const username = String(user.username || '').toLowerCase().trim();
  return role === 'admin' || username === 'admin';
}

function formatThaiDateTime(isoStr) {
  if (!isoStr) return '';
  try {
    return new Intl.DateTimeFormat('th-TH', {
      timeZone: 'Asia/Bangkok',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(isoStr)) + ' น.';
  } catch (_) {
    return isoStr;
  }
}

function StaffLineGroupSettings({ sysAlert }) {
  const currentUser = authManager.getUser();
  const isAdminUser = isStrictAdmin(currentUser);

  const [staffGroupState, setStaffGroupState] = useState({
    status: 'unlinked',
    confirmed_group: null,
    pending_group: null,
    active_link_command: null
  });
  const [loading, setLoading] = useState(false);
  const [creatingLinkCode, setCreatingLinkCode] = useState(false);
  const [confirmingGroup, setConfirmingGroup] = useState(false);
  const [testingGroupMsg, setTestingGroupMsg] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [copiedCommand, setCopiedCommand] = useState(false);

  const authHeaders = () => {
    const token = authManager.getToken() || localStorage.getItem('token') || '';
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  };

  const fetchStaffGroupState = useCallback(async () => {
    if (!isAdminUser) return;
    setLoading(true);
    try {
      const res = await fetch('/api/settings/staff-line-group', { headers: authHeaders() });
      if (res.ok) {
        const data = await res.json();
        setStaffGroupState({
          status: data.status === 'linked' ? 'linked' : 'unlinked',
          confirmed_group: data.confirmed_group || null,
          pending_group: data.pending_group || null,
          active_link_command: data.active_link_command || null
        });
      }
    } catch (err) {
      console.error('Failed to load staff LINE group state:', err);
    } finally {
      setLoading(false);
    }
  }, [isAdminUser]);

  useEffect(() => {
    if (isAdminUser) fetchStaffGroupState();
  }, [isAdminUser, fetchStaffGroupState]);

  useEffect(() => {
    if (!isAdminUser || !staffGroupState.active_link_command || staffGroupState.pending_group) {
      return undefined;
    }
    const timer = setInterval(() => {
      fetchStaffGroupState();
    }, 5000);
    return () => clearInterval(timer);
  }, [isAdminUser, staffGroupState.active_link_command, staffGroupState.pending_group, fetchStaffGroupState]);

  const handleCreateLinkCode = async () => {
    if (!isAdminUser) return;
    setCreatingLinkCode(true);
    setFeedback(null);
    setCopiedCommand(false);
    try {
      const res = await fetch('/api/settings/staff-line-group/link-code', {
        method: 'POST',
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setStaffGroupState(prev => ({
          ...prev,
          active_link_command: {
            code: data.code,
            command: data.command,
            created_at: data.created_at,
            expires_at: data.expires_at
          }
        }));
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถสร้างคำสั่งเชื่อมกลุ่ม LINE ได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setCreatingLinkCode(false);
    }
  };

  const handleCopyCommand = async () => {
    const cmd = staffGroupState.active_link_command?.command;
    if (!cmd) return;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCommand(true);
      if (sysAlert) sysAlert(`คัดลอกคำสั่ง "${cmd}" เรียบร้อยแล้ว`);
      setTimeout(() => setCopiedCommand(false), 2500);
    } catch (_) {
      if (sysAlert) sysAlert('ไม่สามารถคัดลอกอัตโนมัติได้ กรุณาคัดลอกคำสั่งด้วยตนเอง');
    }
  };

  const handleConfirmGroup = async () => {
    if (!isAdminUser) return;
    setConfirmingGroup(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/settings/staff-line-group/confirm', {
        method: 'POST',
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setStaffGroupState({
          status: data.status === 'linked' ? 'linked' : 'unlinked',
          confirmed_group: data.confirmed_group || null,
          pending_group: data.pending_group || null,
          active_link_command: data.active_link_command || null
        });
        setFeedback({ type: 'success', text: data.message || 'ยืนยันกลุ่มแจ้งเตือนพนักงานเรียบร้อยแล้ว' });
        if (sysAlert) sysAlert(data.message || 'ยืนยันกลุ่มแจ้งเตือนพนักงานเรียบร้อยแล้ว');
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถยืนยันกลุ่มได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setConfirmingGroup(false);
    }
  };

  const handleSendTestMessage = async () => {
    if (!isAdminUser || staffGroupState.status !== 'linked') return;
    setTestingGroupMsg(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/settings/staff-line-group/test', {
        method: 'POST',
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setFeedback({ type: 'success', text: data.message || 'ส่งข้อความทดสอบสำเร็จ' });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ส่งข้อความทดสอบไม่สำเร็จ' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์เพื่อส่งข้อความทดสอบได้' });
    } finally {
      setTestingGroupMsg(false);
    }
  };

  if (!isAdminUser) {
    return (
      <div style={{ padding: '24px', borderRadius: '16px', background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.25)', color: '#dc2626', fontWeight: 700 }}>
        เฉพาะผู้ดูแลระบบ (Admin) เท่านั้นที่สามารถจัดการกลุ่มแจ้งเตือนพนักงานได้
      </div>
    );
  }

  return (
    <section
      aria-label="กลุ่มแจ้งเตือนพนักงาน"
      style={{
        background: 'var(--glass-bg)',
        border: '1px solid var(--glass-border)',
        borderRadius: '20px',
        padding: '24px',
        boxShadow: 'var(--glass-shadow)',
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        maxWidth: '900px',
        width: '100%'
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' }}>
        <div>
          <h3 style={{ fontSize: '1.1rem', fontWeight: 800, margin: 0, display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-main)' }}>
            <Users size={20} style={{ color: '#0ea5e9' }} />
            กลุ่มแจ้งเตือนพนักงาน
          </h3>
          <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', margin: '4px 0 0' }}>
            เชื่อมกลุ่ม LINE พนักงานผ่าน Bwork LINE OA และ Webhook URL เดิม (แยกปลายทางจากระบบแชตจองลูกค้า) — เฉพาะ Admin
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '5px 12px',
              borderRadius: '999px',
              fontSize: '0.8rem',
              fontWeight: 700,
              backgroundColor: staffGroupState.status === 'linked' ? 'rgba(16, 185, 129, 0.14)' : 'rgba(148, 163, 184, 0.18)',
              color: staffGroupState.status === 'linked' ? '#059669' : '#64748b',
              border: `1px solid ${staffGroupState.status === 'linked' ? 'rgba(16, 185, 129, 0.35)' : 'rgba(148, 163, 184, 0.35)'}`
            }}
          >
            {staffGroupState.status === 'linked' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
            {staffGroupState.status === 'linked' ? 'เชื่อมแล้ว' : 'ยังไม่เชื่อม'}
          </span>
          <button
            type="button"
            onClick={fetchStaffGroupState}
            disabled={loading}
            style={{
              height: '32px',
              padding: '0 10px',
              borderRadius: '8px',
              border: '1px solid var(--glass-border)',
              background: 'transparent',
              color: 'var(--text-muted)',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              fontSize: '0.78rem',
              fontWeight: 600
            }}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            รีเฟรช
          </button>
        </div>
      </div>

      {staffGroupState.status === 'linked' && staffGroupState.confirmed_group && (
        <div style={{
          padding: '14px 16px',
          borderRadius: '14px',
          backgroundColor: 'rgba(16, 185, 129, 0.08)',
          border: '1px solid rgba(16, 185, 129, 0.28)',
          display: 'flex',
          flexDirection: 'column',
          gap: '4px'
        }}>
          <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#059669' }}>
            กลุ่มที่ยืนยันไว้: {staffGroupState.confirmed_group.group_name}
          </div>
          {staffGroupState.confirmed_group.confirmed_at && (
            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
              ยืนยันโดย {staffGroupState.confirmed_group.confirmed_by || 'admin'} เมื่อ {formatThaiDateTime(staffGroupState.confirmed_group.confirmed_at)}
            </div>
          )}
        </div>
      )}

      {staffGroupState.pending_group && (
        <div style={{
          padding: '16px',
          borderRadius: '14px',
          backgroundColor: 'rgba(245, 158, 11, 0.1)',
          border: '1px solid rgba(245, 158, 11, 0.38)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap'
        }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <div style={{ fontSize: '0.86rem', fontWeight: 800, color: '#b45309' }}>
              พบคำสั่งเชื่อมกลุ่มใหม่ รอการยืนยัน
            </div>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: 'var(--text-main)' }}>
              ชื่อกลุ่ม LINE: {staffGroupState.pending_group.group_name}
            </div>
            {staffGroupState.pending_group.received_at && (
              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                ได้รับเมื่อ {formatThaiDateTime(staffGroupState.pending_group.received_at)}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={handleConfirmGroup}
            disabled={confirmingGroup}
            className="btn btn-primary"
            style={{
              height: '40px',
              padding: '0 18px',
              borderRadius: '10px',
              fontWeight: 700,
              backgroundColor: '#059669',
              border: 'none',
              color: '#fff',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px'
            }}
          >
            <CheckCircle2 size={16} />
            {confirmingGroup ? 'กำลังยืนยัน...' : 'ยืนยันกลุ่มนี้'}
          </button>
        </div>
      )}

      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          type="button"
          onClick={handleCreateLinkCode}
          disabled={creatingLinkCode}
          className="btn btn-primary"
          style={{
            height: '42px',
            padding: '0 18px',
            borderRadius: '12px',
            fontWeight: 700,
            backgroundColor: '#0ea5e9',
            border: 'none',
            color: '#fff',
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px'
          }}
        >
          <Link2 size={17} />
          {creatingLinkCode ? 'กำลังสร้างรหัส...' : 'เชื่อมกลุ่ม LINE'}
        </button>

        <button
          type="button"
          onClick={handleSendTestMessage}
          disabled={staffGroupState.status !== 'linked' || testingGroupMsg}
          className="btn"
          style={{
            height: '42px',
            padding: '0 18px',
            borderRadius: '12px',
            fontWeight: 700,
            backgroundColor: staffGroupState.status === 'linked' ? '#132440' : 'rgba(148, 163, 184, 0.25)',
            color: staffGroupState.status === 'linked' ? '#ffffff' : '#94a3b8',
            border: 'none',
            cursor: staffGroupState.status === 'linked' ? 'pointer' : 'not-allowed',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px'
          }}
        >
          <Send size={16} />
          {testingGroupMsg ? 'กำลังส่งข้อความทดสอบ...' : 'ส่งข้อความทดสอบ'}
        </button>
      </div>

      {staffGroupState.active_link_command && (
        <div style={{
          padding: '16px',
          borderRadius: '14px',
          backgroundColor: 'rgba(14, 165, 233, 0.08)',
          border: '1px solid rgba(14, 165, 233, 0.28)',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <code style={{
              fontSize: '1rem',
              fontWeight: 800,
              letterSpacing: '0.5px',
              padding: '8px 14px',
              borderRadius: '10px',
              backgroundColor: 'rgba(15, 23, 42, 0.06)',
              color: '#0369a1'
            }}>
              {staffGroupState.active_link_command.command}
            </code>
            <button
              type="button"
              onClick={handleCopyCommand}
              style={{
                height: '36px',
                padding: '0 14px',
                borderRadius: '10px',
                border: '1px solid rgba(14, 165, 233, 0.4)',
                background: '#ffffff',
                color: '#0369a1',
                fontWeight: 700,
                fontSize: '0.82rem',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              {copiedCommand ? <Check size={15} /> : <Copy size={15} />}
              {copiedCommand ? 'คัดลอกแล้ว' : 'คัดลอกคำสั่ง'}
            </button>
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Clock size={14} />
            หมดอายุ: <strong>{formatThaiDateTime(staffGroupState.active_link_command.expires_at)}</strong> (ใช้ได้ครั้งเดียว)
          </div>
          <ol style={{ margin: 0, paddingLeft: '18px', fontSize: '0.8rem', color: 'var(--text-main)', lineHeight: 1.6 }}>
            <li>ตรวจสอบว่าเชิญ <strong>Bwork LINE OA</strong> เข้ากลุ่ม LINE พนักงานไว้แล้ว</li>
            <li>คัดลอกคำสั่งด้านบนแล้วส่งในกลุ่ม LINE พนักงาน (ใช้ได้เฉพาะแชตกลุ่ม ไม่รับจากแชตส่วนตัว)</li>
            <li>ตรวจสอบชื่อกลุ่มที่แสดงในหน้านี้ แล้วกด <strong>“ยืนยันกลุ่มนี้”</strong> เพื่อบันทึกเป็นปลายทางแจ้งเตือน</li>
          </ol>
        </div>
      )}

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
    </section>
  );
}

export default StaffLineGroupSettings;
