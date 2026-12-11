import React, { lazy, Suspense, useEffect, useState } from 'react';
import { Routes, Route, Link, useLocation, Navigate } from 'react-router-dom';
import { Search, CreditCard, ChevronRight, X, Clock } from 'lucide-react';
import HomePage from './pages/HomePage';
import RoomListPage from './pages/RoomListPage';
import BookingFormPage from './pages/BookingFormPage';
import ConfirmPage from './pages/ConfirmPage';
import StatusPage from './pages/StatusPage';
import LinePreviewPage from './pages/LinePreviewPage';
import HeaderSnowCanvas from './components/HeaderSnowCanvas';
import { API_BASE } from './apiConfig';

const StaffAvailabilityPage = lazy(() => import('./pages/StaffAvailabilityPage'));

function App() {
  const { pathname } = useLocation();
  if (pathname.replace(/\/$/, '') === '/staff-booking') {
    return (
      <Suspense fallback={<p role="status">กำลังเปิดปฏิทินห้องประชุม…</p>}>
        <StaffAvailabilityPage />
      </Suspense>
    );
  }
  return <CustomerApp />;
}

function CustomerApp() {
  const location = useLocation();
  const [pendingBooking, setPendingBooking] = useState(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);

  // Check pending booking in localStorage (Strict 15-Minute Expiration & Status Sync)
  useEffect(() => {
    const checkPending = async () => {
      try {
        const stored = localStorage.getItem('bwork_pending_booking');
        if (stored) {
          const parsed = JSON.parse(stored);
          const elapsed = Date.now() - (parsed.createdAt || 0);

          // Expire based on dynamic paymentWindowMinutes (fallback: 15 minutes)
          const windowMinutes = Math.max(1, parseInt(parsed.paymentWindowMinutes || 15, 10) || 15);
          if (elapsed >= windowMinutes * 60 * 1000) {
            localStorage.removeItem('bwork_pending_booking');
            setPendingBooking(null);
            return;
          }

          // Check live status from backend if booking ID is present
          if (parsed.id) {
            try {
              const res = await fetch(`${API_BASE}/api/public/bookings/${parsed.id}`, {
                headers: {
                  ...(parsed.accessToken ? { 'X-Booking-Token': parsed.accessToken } : {}),
                  ...(parsed.contact ? { 'X-Booking-Contact': parsed.contact } : {})
                }
              });
              const data = await res.json();
              if (data) {
                if (data.payment_status === 'cancelled' || data.payment_status === 'paid' || data.error) {
                  localStorage.removeItem('bwork_pending_booking');
                  setPendingBooking(null);
                  return;
                }
              }
            } catch (err) {}
          }

          setPendingBooking(parsed);
        } else {
          setPendingBooking(null);
        }
      } catch (e) {
        setPendingBooking(null);
      }
    };

    checkPending();
  }, [location.pathname]);

  // Safe LIFF initialization on app launch
  useEffect(() => {
    const initLiff = async () => {
      try {
        if (window.liff) {
          // Dynamic LIFF ID resolution:
          // 1. line_liff_id from Public Config
          // 2. import.meta.env.VITE_LIFF_ID
          // 3. Fallback: '2011136579-c1TeSWNs'
          let liffId = '';
          try {
            const configRes = await fetch(`${API_BASE}/api/public/settings/payment`);
            if (configRes.ok) {
              const configData = await configRes.json();
              if (configData && configData.line_liff_id && String(configData.line_liff_id).trim()) {
                liffId = String(configData.line_liff_id).trim();
              }
            }
          } catch (cfgErr) {
            console.warn('[LIFF] Could not fetch public config for LIFF ID:', cfgErr.message);
          }

          if (!liffId) {
            liffId = import.meta.env.VITE_LIFF_ID || '2011136579-c1TeSWNs';
          }

          await window.liff.init({ liffId, withLoginOnExternalBrowser: false });
          if (window.liff.isLoggedIn()) {
            const profile = await window.liff.getProfile();
            if (profile && profile.userId) {
              sessionStorage.setItem('line_user_id', profile.userId);
              localStorage.setItem('line_user_id', profile.userId);
              if (profile.displayName) {
                sessionStorage.setItem('line_user_name', profile.displayName);
                localStorage.setItem('line_user_name', profile.displayName);
              }
              if (profile.pictureUrl) {
                sessionStorage.setItem('line_user_pic', profile.pictureUrl);
                localStorage.setItem('line_user_pic', profile.pictureUrl);
              }
            }
          } else {
            if (window.liff.isInClient && window.liff.isInClient()) {
              window.liff.login();
            }
          }
        }
      } catch (err) {
        console.warn('LIFF init warning:', err?.message || err);
      }
    };
    initLiff();
  }, []);

  const isConfirmPage = location.pathname.startsWith('/confirm');

  // Immediate, non-blocking ice-blue press feedback on primary buttons
  useEffect(() => {
    const triggerIcePress = (e) => {
      const btn = e.target?.closest?.('.btn-primary');
      if (!btn || btn.disabled) return;
      btn.classList.remove('bwork-ice-pressed');
      // Force reflow so rapid clicks retrigger cleanly
      void btn.offsetWidth;
      btn.classList.add('bwork-ice-pressed');
      clearTimeout(btn._bworkIceTimer);
      btn._bworkIceTimer = setTimeout(() => {
        btn.classList.remove('bwork-ice-pressed');
      }, 540);
    };
    document.addEventListener('pointerdown', triggerIcePress, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', triggerIcePress);
    };
  }, []);

  return (
    <div className="app-container">
      {/* HEADER */}
      <header className="app-header">
        <HeaderSnowCanvas />
        <div className="header-inner">
          <div className="header-logo-snow-wrap">
          <Link to="/" style={{ display: 'flex', alignItems: 'center', gap: '10px', textDecoration: 'none', minWidth: 0, position: 'relative', zIndex: 2 }}>
            <div style={{
              backgroundColor: '#ffffff',
              borderRadius: '10px',
              padding: '4px 8px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              boxShadow: '0 2px 6px rgba(0,0,0,0.16)'
            }}>
              <img
                src="/BWORK-LOGO.png"
                alt="B-WORK"
                style={{
                  height: '28px',
                  width: 'auto',
                  display: 'block',
                  objectFit: 'contain'
                }}
                onError={(e) => {
                  e.target.parentElement.style.display = 'none';
                }}
              />
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="header-brand-title" style={{ fontSize: '1rem', fontWeight: 900, letterSpacing: '0.2px', color: '#ffffff', lineHeight: 1.25 }}>
                จองห้องประชุม Bwork Tower
              </div>
            </div>
          </Link>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', position: 'relative', zIndex: 2 }}>
            {pendingBooking && !isConfirmPage && (
              <Link 
                to={`/confirm?id=${pendingBooking.id}&code=${encodeURIComponent(pendingBooking.code || '')}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  background: 'linear-gradient(135deg, #10b981, #059669)',
                  border: '1px solid rgba(255, 255, 255, 0.4)',
                  color: '#ffffff',
                  padding: '6px 10px',
                  borderRadius: '999px',
                  fontSize: '0.78rem',
                  fontWeight: 800,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                  boxShadow: '0 4px 12px rgba(16, 185, 129, 0.4)',
                  textDecoration: 'none',
                  animation: 'pulse 2s infinite'
                }}
              >
                <CreditCard size={14} />
                <span className="header-btn-text-full">แนบสลิปชำระเงิน</span>
                <span className="header-btn-text-short">แนบสลิป</span>
              </Link>
            )}

            <Link 
              to="/status" 
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                background: 'rgba(255, 255, 255, 0.14)',
                border: '1px solid rgba(255, 255, 255, 0.3)',
                color: '#ffffff',
                padding: '6px 10px',
                borderRadius: '999px',
                fontSize: '0.76rem',
                fontWeight: 800,
                whiteSpace: 'nowrap',
                flexShrink: 0,
                backdropFilter: 'blur(8px)',
                boxShadow: '0 2px 8px rgba(0, 0, 0, 0.15)',
                textDecoration: 'none',
                transition: 'all 0.15s ease'
              }}
            >
              <Search size={13} strokeWidth={2.5} />
              <span className="header-btn-text-full">เช็คสถานะการจอง</span>
              <span className="header-btn-text-short">เช็คสถานะ</span>
            </Link>
          </div>
        </div>
      </header>

      {/* FLOATING / STICKY RESUME PAYMENT BANNER */}
      {pendingBooking && !isConfirmPage && !bannerDismissed && (
        <div style={{
          backgroundColor: '#0284c7',
          backgroundImage: 'linear-gradient(90deg, #0284c7, #0369a1)',
          color: '#ffffff',
          padding: '10px 16px',
          boxShadow: '0 4px 16px rgba(2, 132, 199, 0.3)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '10px',
          zIndex: 90
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '0.84rem', flex: '1 1 200px' }}>
            <div style={{ 
              width: '28px', 
              height: '28px', 
              borderRadius: '8px', 
              backgroundColor: 'rgba(255,255,255,0.2)', 
              display: 'flex', 
              alignItems: 'center', 
              justifyContent: 'center',
              flexShrink: 0
            }}>
              <Clock size={16} color="#ffffff" />
            </div>
            <div style={{ wordBreak: 'break-word' }}>
              <span style={{ fontWeight: 800 }}>คุณมีรายการจองที่รอการแนบสลิป:</span>{' '}
              <span style={{ color: '#bae6fd' }}>#{pendingBooking.code} ({pendingBooking.roomName})</span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
            <Link 
              to={`/confirm?id=${pendingBooking.id}&code=${encodeURIComponent(pendingBooking.code || '')}`}
              style={{
                backgroundColor: '#ffffff',
                color: '#0284c7',
                padding: '6px 14px',
                borderRadius: '8px',
                fontSize: '0.8rem',
                fontWeight: 900,
                textDecoration: 'none',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                boxShadow: '0 2px 6px rgba(0,0,0,0.15)',
                whiteSpace: 'nowrap'
              }}
            >
              <span>ไปที่หน้าแนบสลิป</span>
              <ChevronRight size={14} />
            </Link>

            <button 
              onClick={() => setBannerDismissed(true)}
              style={{
                background: 'transparent',
                border: 'none',
                color: '#bae6fd',
                cursor: 'pointer',
                padding: '4px',
                display: 'flex',
                alignItems: 'center'
              }}
              title="ปิดการแจ้งเตือนนี้"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}

      {/* MAIN CONTENT ROUTES */}
      <main style={{ flex: 1 }}>
        <Routes>
          <Route path="/" element={<RoomListPage />} />
          <Route path="/rooms" element={<RoomListPage />} />
          <Route path="/form" element={<BookingFormPage />} />
          <Route path="/booking" element={<BookingFormPage />} />
          <Route path="/confirm" element={<ConfirmPage />} />
          <Route path="/confirm/:bookingId" element={<ConfirmPage />} />
          <Route path="/status" element={<StatusPage />} />
          <Route path="/support/*" element={<Navigate to="/" replace />} />
          <Route path="/support" element={<Navigate to="/" replace />} />
          {import.meta.env.DEV && <Route path="/line-preview" element={<LinePreviewPage />} />}
        </Routes>
      </main>

      {/* FOOTER */}
      <footer style={{
        backgroundColor: '#0f172a',
        color: '#94a3b8',
        borderTop: '1px solid #1e293b',
        padding: '24px 16px',
        textAlign: 'center',
        fontSize: '0.8rem',
        marginTop: 'auto'
      }}>
        <div style={{ maxWidth: '1000px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ fontWeight: 800, color: '#f8fafc', fontSize: '0.86rem' }}>
            B-WORK Coworking Space & Meeting Rooms
          </div>
          <div>
            © {new Date().getFullYear()} บริษัท บิลท์ ฮาร์ท จำกัด (Built Heart Co., Ltd.) · สงวนลิขสิทธิ์
          </div>
        </div>
      </footer>
    </div>
  );
}

export default App;
