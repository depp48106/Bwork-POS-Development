import React, { useState, useEffect, useCallback } from 'react';
import { Building2, Plus, Edit2, Trash2, Check, X, Power, RefreshCw, AlertCircle } from 'lucide-react';
import { authManager } from '../authManager';

function isStrictAdmin(user) {
  if (!user) return false;
  const role = String(user.role || '').toLowerCase().trim();
  const username = String(user.username || '').toLowerCase().trim();
  return role === 'admin' || username === 'admin';
}

function InternalDepartmentsSettings({ sysAlert, sysConfirm }) {
  const currentUser = authManager.getUser();
  const isAdminUser = isStrictAdmin(currentUser);

  const [departments, setDepartments] = useState([]);
  const [loading, setLoading] = useState(false);
  const [newName, setNewName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editingName, setEditingName] = useState('');
  const [feedback, setFeedback] = useState(null);

  const authHeaders = () => {
    const token = authManager.getToken() || localStorage.getItem('token') || '';
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  };

  const fetchDepartments = useCallback(async () => {
    if (!isAdminUser) return;
    setLoading(true);
    try {
      const res = await fetch('/api/settings/departments', { headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.departments)) {
        setDepartments(data.departments);
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถโหลดรายชื่อแผนกได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setLoading(false);
    }
  }, [isAdminUser]);

  useEffect(() => {
    fetchDepartments();
  }, [fetchDepartments]);

  const handleAdd = async (e) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/settings/departments', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ action: 'add', name: trimmed })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setDepartments(data.departments || []);
        setNewName('');
        setFeedback({ type: 'success', text: `เพิ่มแผนก "${trimmed}" เรียบร้อยแล้ว` });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถเพิ่มแผนกได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveRename = async (deptId) => {
    const trimmed = editingName.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/settings/departments/${encodeURIComponent(deptId)}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ name: trimmed })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setDepartments(data.departments || []);
        setEditingId(null);
        setEditingName('');
        setFeedback({ type: 'success', text: 'เปลี่ยนชื่อแผนกเรียบร้อยแล้ว (มีผลกับรายการจองใหม่ ประวัติเดิมยังคงชื่อเดิม)' });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถเปลี่ยนชื่อแผนกได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleActive = async (dept) => {
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/settings/departments/${encodeURIComponent(dept.id)}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ active: !dept.active })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setDepartments(data.departments || []);
        setFeedback({
          type: 'success',
          text: `${!dept.active ? 'เปิดใช้งาน' : 'ปิดใช้งาน'}แผนก "${dept.name}" เรียบร้อยแล้ว`
        });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถเปลี่ยนสถานะแผนกได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (dept) => {
    if (!dept.can_delete) {
      const msg = `แผนก "${dept.name}" มีประวัติการจองอยู่ ${dept.booking_count} รายการ ไม่สามารถลบได้ กรุณาปิดใช้งานแทน`;
      setFeedback({ type: 'error', text: msg });
      if (sysAlert) await sysAlert(msg);
      return;
    }
    if (sysConfirm) {
      const ok = await sysConfirm(`ยืนยันการลบแผนก "${dept.name}" ออกจากระบบหรือไม่?`);
      if (!ok) return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/settings/departments/${encodeURIComponent(dept.id)}`, {
        method: 'DELETE',
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setDepartments(data.departments || []);
        setFeedback({ type: 'success', text: `ลบแผนก "${dept.name}" เรียบร้อยแล้ว` });
      } else {
        setFeedback({ type: 'error', text: data.error || 'ไม่สามารถลบแผนกได้' });
      }
    } catch (_) {
      setFeedback({ type: 'error', text: 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้' });
    } finally {
      setSubmitting(false);
    }
  };

  if (!isAdminUser) {
    return (
      <div style={{ padding: '24px', borderRadius: '16px', background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.25)', color: '#dc2626', fontWeight: 700 }}>
        เฉพาะผู้ดูแลระบบ (Admin) เท่านั้นที่สามารถจัดการแผนกจองภายในได้
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', maxWidth: '900px', width: '100%' }}>
      {/* Header Card */}
      <div style={{
        background: 'var(--glass-bg)',
        border: '1px solid var(--glass-border)',
        borderRadius: '20px',
        padding: '22px 24px',
        boxShadow: 'var(--glass-shadow)',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '12px'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div style={{
            width: '44px',
            height: '44px',
            borderRadius: '14px',
            background: 'linear-gradient(135deg, #132440 0%, #1e3a8a 100%)',
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}>
            <Building2 size={22} />
          </div>
          <div>
            <h2 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 800, color: 'var(--text-main)' }}>
              แผนกจองภายใน
            </h2>
            <p style={{ margin: '3px 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
              ใช้รายชื่อชุดเดียวกันทั้งการจองภายในผ่าน POS และหน้าพนักงาน /staff-booking (แสดงเฉพาะแผนกที่เปิดใช้งาน)
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={fetchDepartments}
          disabled={loading}
          style={{
            height: '36px',
            padding: '0 12px',
            borderRadius: '10px',
            border: '1px solid var(--glass-border)',
            background: 'transparent',
            color: 'var(--text-muted)',
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            fontWeight: 600,
            fontSize: '0.82rem'
          }}
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          รีเฟรช
        </button>
      </div>

      {/* Add Department Form */}
      <form
        onSubmit={handleAdd}
        style={{
          background: 'var(--glass-bg)',
          border: '1px solid var(--glass-border)',
          borderRadius: '18px',
          padding: '18px 20px',
          display: 'flex',
          gap: '10px',
          flexWrap: 'wrap',
          alignItems: 'center'
        }}
      >
        <input
          type="text"
          className="form-control"
          placeholder="เพิ่มชื่อแผนกจองภายในใหม่ เช่น ฝ่ายออกแบบและพัฒนาผลิตภัณฑ์"
          value={newName}
          onChange={e => setNewName(e.target.value)}
          style={{ flex: '1 1 260px', height: '42px', borderRadius: '10px', padding: '0 14px' }}
        />
        <button
          type="submit"
          disabled={submitting || !newName.trim()}
          className="btn btn-primary"
          style={{
            height: '42px',
            padding: '0 20px',
            borderRadius: '10px',
            fontWeight: 700,
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            cursor: 'pointer'
          }}
        >
          <Plus size={16} />
          เพิ่มแผนก
        </button>
      </form>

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

      {/* Departments Table */}
      <div style={{
        background: 'var(--glass-bg)',
        border: '1px solid var(--glass-border)',
        borderRadius: '18px',
        overflow: 'hidden'
      }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ backgroundColor: 'rgba(148, 163, 184, 0.08)', borderBottom: '1px solid var(--border-color)' }}>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>ชื่อแผนก</th>
              <th style={{ textAlign: 'center', padding: '12px 12px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>สถานะ</th>
              <th style={{ textAlign: 'center', padding: '12px 12px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>ประวัติจอง</th>
              <th style={{ textAlign: 'right', padding: '12px 16px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>จัดการ</th>
            </tr>
          </thead>
          <tbody>
            {departments.map(dept => (
              <tr key={dept.id} style={{ borderBottom: '1px solid var(--border-color)' }}>
                <td style={{ padding: '12px 16px', fontSize: '0.9rem', fontWeight: 600, color: 'var(--text-main)' }}>
                  {editingId === dept.id ? (
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <input
                        type="text"
                        className="form-control"
                        value={editingName}
                        onChange={e => setEditingName(e.target.value)}
                        style={{ height: '34px', padding: '0 10px', borderRadius: '8px', flex: 1 }}
                      />
                      <button
                        type="button"
                        onClick={() => handleSaveRename(dept.id)}
                        disabled={submitting || !editingName.trim()}
                        style={{ height: '34px', padding: '0 10px', borderRadius: '8px', background: '#059669', color: '#fff', border: 'none', cursor: 'pointer' }}
                        title="บันทึกชื่อใหม่"
                      >
                        <Check size={15} />
                      </button>
                      <button
                        type="button"
                        onClick={() => { setEditingId(null); setEditingName(''); }}
                        style={{ height: '34px', padding: '0 10px', borderRadius: '8px', background: 'rgba(148,163,184,0.2)', color: 'var(--text-main)', border: 'none', cursor: 'pointer' }}
                        title="ยกเลิก"
                      >
                        <X size={15} />
                      </button>
                    </div>
                  ) : (
                    <span style={{ opacity: dept.active ? 1 : 0.6 }}>{dept.name}</span>
                  )}
                </td>
                <td style={{ padding: '12px', textAlign: 'center' }}>
                  <span style={{
                    display: 'inline-block',
                    padding: '3px 10px',
                    borderRadius: '999px',
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    backgroundColor: dept.active ? 'rgba(16, 185, 129, 0.14)' : 'rgba(148, 163, 184, 0.2)',
                    color: dept.active ? '#059669' : '#64748b'
                  }}>
                    {dept.active ? 'เปิดใช้งาน' : 'ปิดใช้งาน'}
                  </span>
                </td>
                <td style={{ padding: '12px', textAlign: 'center', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  {dept.booking_count > 0 ? `${dept.booking_count} รายการ` : 'ยังไม่มี'}
                </td>
                <td style={{ padding: '12px 16px', textAlign: 'right' }}>
                  <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                    <button
                      type="button"
                      onClick={() => { setEditingId(dept.id); setEditingName(dept.name); }}
                      disabled={submitting}
                      title="เปลี่ยนชื่อแผนก"
                      style={{ height: '32px', padding: '0 10px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'transparent', color: 'var(--text-main)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.76rem', fontWeight: 600 }}
                    >
                      <Edit2 size={13} /> เปลี่ยนชื่อ
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleActive(dept)}
                      disabled={submitting}
                      title={dept.active ? 'ปิดใช้งานแผนก' : 'เปิดใช้งานแผนก'}
                      style={{ height: '32px', padding: '0 10px', borderRadius: '8px', border: '1px solid var(--border-color)', background: dept.active ? 'rgba(245, 158, 11, 0.1)' : 'rgba(16, 185, 129, 0.1)', color: dept.active ? '#b45309' : '#059669', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.76rem', fontWeight: 700 }}
                    >
                      <Power size={13} /> {dept.active ? 'ปิดใช้งาน' : 'เปิดใช้งาน'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(dept)}
                      disabled={submitting || !dept.can_delete}
                      title={dept.can_delete ? 'ลบแผนก' : 'มีประวัติจองอยู่ ไม่สามารถลบได้ กรุณาปิดใช้งานแทน'}
                      style={{
                        height: '32px',
                        padding: '0 10px',
                        borderRadius: '8px',
                        border: 'none',
                        background: dept.can_delete ? 'rgba(239, 68, 68, 0.12)' : 'rgba(148, 163, 184, 0.14)',
                        color: dept.can_delete ? '#dc2626' : '#94a3b8',
                        cursor: dept.can_delete ? 'pointer' : 'not-allowed',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '0.76rem',
                        fontWeight: 700
                      }}
                    >
                      <Trash2 size={13} /> ลบ
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '6px' }}>
        <AlertCircle size={14} />
        แผนกที่มีประวัติจองจะถูกล็อกปุ่มลบให้ใช้การ “ปิดใช้งาน” แทน และการเปลี่ยนชื่อแผนกจะมีผลกับรายการจองใหม่เท่านั้น ประวัติเก่ายังคงแสดงชื่อที่บันทึกไว้ตอนจอง
      </div>
    </div>
  );
}

export default InternalDepartmentsSettings;
