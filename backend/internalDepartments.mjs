// Internal Departments (แผนกจองภายใน) — Single Source of Truth for POS & /staff-booking
// - Admin-only management (add, rename, toggle active/inactive, delete only when unused)
// - Renaming affects new bookings only; historical bookings preserve the name saved at booking time
// - Legacy bookings without department IDs remain readable

export const DEFAULT_INTERNAL_DEPARTMENTS = [
  { id: 'dept-1', name: 'ฝ่ายการเงินและบัญชี', active: true },
  { id: 'dept-2', name: 'ฝ่ายขายและการตลาด', active: true },
  { id: 'dept-3', name: 'ฝ่ายทรัพยากรบุคคลและธุรการ (HR)', active: true },
  { id: 'dept-4', name: 'ฝ่ายเทคโนโลยีสารสนเทศ (IT)', active: true },
  { id: 'dept-5', name: 'ฝ่ายบริหารโครงการและก่อสร้าง', active: true },
  { id: 'dept-6', name: 'สำนักกรรมการผู้จัดการ / ผู้บริหาร', active: true }
];

export async function loadInternalDepartments(db) {
  let depts = DEFAULT_INTERNAL_DEPARTMENTS.map(d => ({ ...d }));
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'internal_departments'").first();
    if (row && row.value) {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed) && parsed.length > 0) {
        depts = parsed
          .filter(d => d && String(d.name || '').trim())
          .map((d, idx) => ({
            id: String(d.id || `dept-${idx + 1}`),
            name: String(d.name).trim(),
            active: d.active !== false
          }));
      }
    }
  } catch (_) {}
  return depts;
}

export async function saveInternalDepartments(db, list) {
  const jsonVal = JSON.stringify(list);
  await db.prepare(
    "INSERT INTO settings (key, value) VALUES ('internal_departments', ?) ON CONFLICT(key) DO UPDATE SET value = ?"
  ).bind(jsonVal, jsonVal).run();
}

export async function getActiveInternalDepartments(db) {
  const all = await loadInternalDepartments(db);
  return all.filter(d => d.active !== false);
}

/**
 * Counts how many historical bookings reference each department name.
 * Supports legacy records where only `department` or only `internal_department` is populated.
 */
export async function getDepartmentBookingCounts(db) {
  const counts = new Map();
  try {
    const res = await db.prepare(`
      SELECT TRIM(COALESCE(NULLIF(TRIM(internal_department), ''), NULLIF(TRIM(department), ''), '')) AS dept_name,
             COUNT(*) AS cnt
      FROM bookings
      WHERE LOWER(TRIM(COALESCE(customer_type, ''))) = 'builtland'
         OR LOWER(TRIM(COALESCE(booking_source, ''))) = 'staff'
         OR LOWER(TRIM(COALESCE(booking_channel, ''))) = 'staff_calendar'
         OR (internal_department IS NOT NULL AND TRIM(internal_department) != '')
      GROUP BY dept_name
    `).all();
    for (const row of (res?.results || [])) {
      const name = String(row.dept_name || '').trim();
      if (name && name !== '-') {
        counts.set(name, Number(row.cnt || 0));
      }
    }
  } catch (_) {}
  return counts;
}

export async function listInternalDepartmentsWithUsage(db) {
  const depts = await loadInternalDepartments(db);
  const counts = await getDepartmentBookingCounts(db);
  return depts.map(d => {
    const bookingCount = counts.get(d.name) || 0;
    return {
      ...d,
      booking_count: bookingCount,
      can_delete: bookingCount === 0
    };
  });
}

export async function validateActiveInternalDepartment(db, rawName) {
  const name = String(rawName || '').trim();
  if (!name) {
    return { ok: false, error: 'กรุณาเลือกแผนกจองภายใน' };
  }
  const active = await getActiveInternalDepartments(db);
  const matched = active.find(d => d.name === name);
  if (!matched) {
    return { ok: false, error: `แผนก "${name}" ไม่เปิดใช้งานหรือไม่พบในระบบ กรุณาเลือกแผนกที่เปิดใช้งานอยู่` };
  }
  return { ok: true, department: matched };
}

export async function addInternalDepartment(db, rawName) {
  const name = String(rawName || '').trim();
  if (!name) {
    return { ok: false, status: 400, error: 'กรุณาระบุชื่อแผนก' };
  }
  const depts = await loadInternalDepartments(db);
  if (depts.some(d => d.name.toLowerCase() === name.toLowerCase())) {
    return { ok: false, status: 400, error: `ชื่อแผนก "${name}" มีอยู่ในระบบแล้ว` };
  }
  const newDept = {
    id: `dept-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    name,
    active: true
  };
  depts.push(newDept);
  await saveInternalDepartments(db, depts);
  return {
    ok: true,
    status: 200,
    department: newDept,
    departments: await listInternalDepartmentsWithUsage(db)
  };
}

export async function updateInternalDepartment(db, deptId, updates = {}) {
  const depts = await loadInternalDepartments(db);
  const idx = depts.findIndex(d => d.id === deptId);
  if (idx === -1) {
    return { ok: false, status: 404, error: 'ไม่พบแผนกที่ต้องการแก้ไข' };
  }

  const next = { ...depts[idx] };
  if (updates.name !== undefined) {
    const newName = String(updates.name || '').trim();
    if (!newName) {
      return { ok: false, status: 400, error: 'ชื่อแผนกห้ามว่าง' };
    }
    if (depts.some((d, i) => i !== idx && d.name.toLowerCase() === newName.toLowerCase())) {
      return { ok: false, status: 400, error: `ชื่อแผนก "${newName}" ซ้ำกับแผนกอื่น` };
    }
    next.name = newName;
  }
  if (updates.active !== undefined) {
    next.active = Boolean(updates.active);
  }

  depts[idx] = next;
  await saveInternalDepartments(db, depts);
  return {
    ok: true,
    status: 200,
    department: next,
    departments: await listInternalDepartmentsWithUsage(db)
  };
}

export async function deleteInternalDepartment(db, deptId) {
  const depts = await loadInternalDepartments(db);
  const idx = depts.findIndex(d => d.id === deptId);
  if (idx === -1) {
    return { ok: false, status: 404, error: 'ไม่พบแผนกที่ต้องการลบ' };
  }

  const target = depts[idx];
  const counts = await getDepartmentBookingCounts(db);
  const usage = counts.get(target.name) || 0;
  if (usage > 0) {
    return {
      ok: false,
      status: 409,
      error: `แผนก "${target.name}" มีประวัติการจองอยู่ ${usage} รายการ ไม่สามารถลบได้ กรุณาปิดใช้งานแทน`
    };
  }

  depts.splice(idx, 1);
  await saveInternalDepartments(db, depts);
  return {
    ok: true,
    status: 200,
    deleted: target,
    departments: await listInternalDepartmentsWithUsage(db)
  };
}
