import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { LayoutDashboard, ShoppingCart, History, Settings, LogOut, Moon, Sun, Key, Sliders, Home, Coffee, User, Lock, ChevronDown, ChevronRight, ChevronLeft, Database, KeyRound, X, Users, Cloud, Map, Clock, FileText, Receipt, Menu, Trash2, Package, Bell, CheckCircle2, Calendar, AlertCircle, Tag, LifeBuoy, Snowflake } from 'lucide-react';
import BookingPOS from './components/BookingPOS';
import Dashboard from './components/Dashboard';
import HistoryLog from './components/History';
import SettingsPanel from './components/Settings';
import PromotionSettings from './components/PromotionSettings';
import ManagementPanel from './components/Management';
import RoomLayout from './components/RoomLayout';
import PendingBookings from './components/PendingBookings';
import Quotations from './components/Quotations';
import BasecampQuotaModal from './components/BasecampQuotaModal';
import HourCredits from './components/HourCredits';
import CustomerManagement from './components/CustomerManagement';
import SupportTicketsManagement from './components/SupportTicketsManagement';
import { creditNavigationLabel } from './utils/hourCreditUI';
import LinePreview from './components/LinePreview';
import { useLiveNotifications } from './hooks/useLiveNotifications';
import NotificationCenter from './components/NotificationCenter';
import StaffAvailabilityPage from './pages/StaffAvailabilityPage';
import LiveToastContainer from './components/LiveToastContainer';
import { authManager } from './authManager';
import { getInitialFestiveThemeState, saveFestiveThemePreference } from './utils/seasonalTheme';
import FestiveSnowOverlay from './components/FestiveSnowOverlay';

function FestiveSantaHat({ className = '' }) {
  return (
    <span className={`festive-santa-hat ${className}`.trim()} data-testid="festive-santa-hat" aria-hidden="true">
      <svg viewBox="0 0 46 36" width="26" height="20" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="santaVelvetRed" x1="6" y1="6" x2="34" y2="26" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#ef4444" />
            <stop offset="52%" stopColor="#c81e1e" />
            <stop offset="100%" stopColor="#7f1d1d" />
          </linearGradient>
          <linearGradient id="santaVelvetFold" x1="28" y1="8" x2="40" y2="24" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#b91c1c" />
            <stop offset="100%" stopColor="#7f1d1d" />
          </linearGradient>
          <linearGradient id="santaFurTrim" x1="16" y1="21" x2="16" y2="31" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="72%" stopColor="#f1f5f9" />
            <stop offset="100%" stopColor="#cbd5e1" />
          </linearGradient>
          <radialGradient id="santaPomPom" cx="40%" cy="35%" r="65%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="70%" stopColor="#f1f5f9" />
            <stop offset="100%" stopColor="#cbd5e1" />
          </radialGradient>
        </defs>
        {/* Soft contact shadow where hat drapes onto active menu corner */}
        <ellipse cx="17" cy="29.5" rx="13.5" ry="2.6" fill="rgba(15, 23, 42, 0.22)" />
        {/* Drooping folded velvet tip (weighted downward on right) */}
        <path
          d="M27.5 6.8 C33.5 7.2, 38.2 12.2, 38.6 19.4 C36.2 18.8, 33.4 17.5, 31.2 14.5 C29.8 12.6, 28.2 10.6, 27.5 6.8 Z"
          fill="url(#santaVelvetFold)"
        />
        {/* Curved plush red velvet crown */}
        <path
          d="M6.2 24.4 C7.4 13.8, 15.8 5.2, 26.8 6.4 C31.6 7.0, 34.4 10.4, 34.8 14.2 C30.6 12.6, 27.8 15.0, 26.4 23.6 Z"
          fill="url(#santaVelvetRed)"
        />
        {/* Velvet fabric sheen highlight */}
        <path
          d="M11.4 19.6 C13.2 12.8, 18.8 8.8, 25.4 8.8"
          stroke="rgba(254, 202, 202, 0.42)"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
        {/* Fluffy scalloped white fur trim */}
        <path
          d="M4.2 26.2 C2.8 26.0, 2.5 23.2, 4.8 22.6 C5.8 20.8, 9.2 20.6, 10.8 22.0 C12.4 20.4, 16.4 20.4, 18.0 21.8 C19.8 20.4, 23.6 20.6, 25.0 22.2 C27.2 21.6, 29.2 23.2, 28.4 25.6 C29.2 27.6, 27.2 29.6, 24.8 29.2 C23.0 30.2, 19.8 30.2, 18.0 29.2 C16.0 30.4, 12.4 30.4, 10.4 29.2 C8.2 30.0, 5.0 29.4, 4.2 26.2 Z"
          fill="url(#santaFurTrim)"
          stroke="rgba(148, 163, 184, 0.45)"
          strokeWidth="0.7"
          strokeLinejoin="round"
        />
        {/* Fluffy white pom-pom at drooping tip */}
        <circle cx="38.8" cy="21.4" r="4.6" fill="url(#santaPomPom)" stroke="rgba(148, 163, 184, 0.45)" strokeWidth="0.7" />
        <circle cx="37.2" cy="19.8" r="1.7" fill="rgba(255, 255, 255, 0.85)" />
      </svg>
    </span>
  );
}

// Release Feature Gate: Support Tickets feature is excluded from this production release
const ENABLE_SUPPORT_TICKETS = false;

function App() {
  const [activeTab, setActiveTab] = useState(() => {
    if (typeof window !== 'undefined') {
      const path = window.location.pathname.replace(/\/$/, '');
      if (path === '/staff-booking') return 'staff-booking';
    }
    return 'dashboard';
  });
  const [pendingTargetBooking, setPendingTargetBooking] = useState(null);
  const [posTargetView, setPosTargetView] = useState(null);
  const [showBasecampQuotaModal, setShowBasecampQuotaModal] = useState(false);
  const [theme, setTheme] = useState('light');
  const [festiveEnabled, setFestiveEnabled] = useState(() => getInitialFestiveThemeState());
  const [activeSettingsSubTab, setActiveSettingsSubTab] = useState('manage');

  const handleNavigateFromHome = (tab, options = {}) => {
    if (tab === 'pending' && options?.bookingId) {
      setPendingTargetBooking({
        id: options.bookingId,
        action: options.action || 'view'
      });
    } else {
      setPendingTargetBooking(null);
    }

    if (tab === 'pos' && options?.view) {
      setPosTargetView(options.view);
    } else {
      setPosTargetView(null);
    }

    setActiveTab(tab);
  };
  
  const getFirstAllowedSettingsTab = (currentUser) => {
    if (!currentUser) return 'manage';
    if (currentUser.username === 'admin' || currentUser.role === 'admin') return 'manage';
    const permString = currentUser.permissions || '';
    const perms = permString.split(',').map(p => p.trim());
    if (perms.includes('manage')) return 'manage';
    if (perms.includes('admin-users')) return 'users';
    if (perms.includes('admin-system')) return 'system';
    if (perms.includes('admin-promotion') || perms.includes('admin-promotions')) return 'promotion';
    if (perms.includes('admin-quotation')) return 'quotation';
    if (perms.includes('admin-backup')) return 'backup';
    if (perms.includes('admin-dooraccess')) return 'dooraccess';
    if (perms.includes('admin-general')) return 'general';
    return '';
  };

  const handleNavigateToSettings = () => {
    setActiveSettingsSubTab(getFirstAllowedSettingsTab(user));
    setActiveTab('settings');
  };

  const [user, setUser] = useState(null);
  const [loginForm, setLoginForm] = useState({ username: '', password: '' });
  const [loginError, setLoginError] = useState('');
  
  // Transition States (Liquid Glass Loader)
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [fadeClass, setFadeClass] = useState('');

  // Collapsible Sidebar Submenus
  const [isManageOpen, setIsManageOpen] = useState(false);
  const [isAdminOpen, setIsAdminOpen] = useState(false);

  // Hamburger Top Menu State
  const [isMenuOpen, setIsMenuOpen] = useState(false);

  // POS Checkout Cart States (lifted up for top menu display)
  const [cartCount, setCartCount] = useState(0);
  const [showCartSidebar, setShowCartSidebar] = useState(false);

  // Auto-close submenus on activeTab changes
  useEffect(() => {
    setIsAdminOpen(false);
    setIsMenuOpen(false);
  }, [activeTab]);

  // Quotation Cart State
  const [quotationCartData, setQuotationCartData] = useState(null);

  const handleExportToQuotation = (data) => {
    setQuotationCartData(data);
    setActiveTab('quotations');
  };

  // Check if a user has permission to view a tab/menu
  const checkUserPermission = (currentUser, tabKey) => {
    if (!currentUser) return false;
    if (tabKey === 'tickets') return false;
    if (currentUser.username === 'admin' || currentUser.role === 'admin') return true;
    const permString = typeof currentUser.permissions === 'string' ? currentUser.permissions : '';
    const perms = permString.split(',').map(p => p.trim()).filter(Boolean);
    if (tabKey === 'admin-management' || tabKey === 'settings') {
      return perms.includes('admin-management') || perms.includes('admin-users') || perms.includes('admin-system') || perms.includes('admin-promotion') || perms.includes('admin-promotions') || perms.includes('admin-backup') || perms.includes('admin-quotation') || perms.includes('manage') || perms.includes('admin-dooraccess') || perms.includes('admin-general');
    }
    if (tabKey === 'hour-credits') {
      return perms.includes('hour-credits');
    }
    if (tabKey === 'customers') {
      return perms.includes('customers') || perms.includes('admin-management');
    }
    if (tabKey === 'tickets') {
      return perms.includes('tickets') || perms.includes('admin-management');
    }
    // If checking a settings sub-tab, grant it if they have the main 'admin-management' permission or specific key
    if (['manage', 'admin-users', 'admin-system', 'admin-promotion', 'admin-promotions', 'admin-quotation', 'admin-backup', 'admin-dooraccess', 'admin-general'].includes(tabKey)) {
      return perms.includes('admin-management') || perms.includes(tabKey) || (tabKey === 'admin-promotion' && perms.includes('admin-promotions')) || (tabKey === 'admin-promotions' && perms.includes('admin-promotion'));
    }
    return perms.includes(tabKey);
  };

  // Check if current user has permission to view tab/menu
  const hasPermission = (tabKey) => checkUserPermission(user, tabKey);

  // Preferred fallback order:
  // 1. dashboard, if allowed
  // 2. pos, if dashboard unavailable and POS allowed
  // 3. first valid existing menu destination
  const getDefaultLandingTab = (currentUser) => {
    if (!currentUser) return 'dashboard';
    const fallbackCandidates = ['dashboard', 'pos', 'pending', 'layout', 'history', 'quotations', 'hour-credits', 'customers', 'tickets', 'settings'];
    for (const tab of fallbackCandidates) {
      if (checkUserPermission(currentUser, tab)) {
        return tab;
      }
    }
    return 'dashboard';
  };

  // Ensure current user stays on a permitted tab
  useEffect(() => {
    if (activeTab === 'staff-booking') return;

    if (user && !hasPermission(activeTab)) {
      setActiveTab(getDefaultLandingTab(user));
    }
  }, [user, activeTab]);


  // Synchronize browser history / popstate for /staff-booking
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      const path = window.location.pathname.replace(/\/$/, '');
      if (path === '/staff-booking') {
        setActiveTab('staff-booking');
      } else if (activeTab === 'staff-booking') {
        setActiveTab('dashboard');
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [activeTab]);

  // Dedicated route protection & deep-linking for /promotion-settings
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isPromoRoute = window.location.pathname === '/promotion-settings' ||
                         window.location.hash === '#/promotion-settings' ||
                         window.location.search.includes('tab=promotion-settings');
    if (isPromoRoute && user) {
      if (hasPermission('admin-promotion') || hasPermission('admin-promotions')) {
        setActiveTab('settings');
        setActiveSettingsSubTab('promotion');
      } else {
        // Unauthorized direct route access: redirect to permitted tab and reset URL
        setActiveTab(getDefaultLandingTab(user));
        if (window.history?.replaceState) {
          window.history.replaceState({}, '', '/');
        }
      }
    }
  }, [user]);

  // Ensure activeSettingsSubTab is permitted
  useEffect(() => {
    if (activeTab === 'settings' && user) {
      const isStrictAdmin = String(user.role || '').toLowerCase() === 'admin' || user.username === 'admin';
      const subTabPermMap = {
        manage: 'manage',
        users: 'admin-users',
        departments: '__admin_only__',
        'room-pins': 'admin-dooraccess',
        dooraccess: 'admin-dooraccess',
        'staff-line-group': '__admin_only__',
        system: 'admin-system',
        promotion: 'admin-promotion',
        quotation: 'admin-quotation',
        backup: 'admin-backup',
        general: 'admin-general'
      };
      const requiredPerm = subTabPermMap[activeSettingsSubTab];
      const allowed = requiredPerm === '__admin_only__'
        ? isStrictAdmin
        : (!requiredPerm || hasPermission(requiredPerm));
      if (!allowed) {
        const fallback = getFirstAllowedSettingsTab(user);
        if (fallback) {
          setActiveSettingsSubTab(fallback);
        } else {
          setActiveTab(getDefaultLandingTab(user));
        }
      }
    }
  }, [user, activeTab, activeSettingsSubTab]);

  // Synchronize browser URL bar with active view
  useEffect(() => {
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    if (activeTab === 'settings' && activeSettingsSubTab === 'promotion') {
      if (window.location.pathname !== '/promotion-settings') {
        window.history.replaceState({}, '', '/promotion-settings');
      }
    } else {
      if (window.location.pathname === '/promotion-settings') {
        window.history.replaceState({}, '', '/');
      }
    }
  }, [activeTab, activeSettingsSubTab]);

  // Ensure current user stays on a permitted settings subtab
  useEffect(() => {
    if (user && activeTab === 'settings' && activeSettingsSubTab === 'promotion') {
      if (!hasPermission('admin-promotion') && !hasPermission('admin-promotions')) {
        setActiveSettingsSubTab(getFirstAllowedSettingsTab(user));
      }
    }
  }, [user, activeTab, activeSettingsSubTab]);

  // Change Password states
  const [showChangePassModal, setShowChangePassModal] = useState(false);
  const [changePassForm, setChangePassForm] = useState({ oldPassword: '', newPassword: '', confirmPassword: '' });

  // Room pre-selection from layout status screen
  const [preselectedRoom, setPreselectedRoom] = useState(null);

  // Global Liquid Glass Custom Dialog System
  const [dialog, setDialog] = useState(null);

  const customAlert = (message) => {
    return new Promise((resolve) => {
      setDialog({ type: 'alert', message, resolve: (val) => { setDialog(null); resolve(val); } });
    });
  };

  const customConfirm = (message) => {
    return new Promise((resolve) => {
      setDialog({ type: 'confirm', message, resolve: (val) => { setDialog(null); resolve(val); } });
    });
  };

  const customPrompt = (message, defaultValue = '') => {
    return new Promise((resolve) => {
      setDialog({ type: 'prompt', message, defaultValue, resolve: (val) => { setDialog(null); resolve(val); } });
    });
  };

  // Auto-expand submenus based on activeTab
  useEffect(() => {
    if (activeTab === 'manage-rooms' || activeTab === 'manage-services') {
      setIsManageOpen(true);
    }
    if (activeTab === 'admin-users' || activeTab === 'admin-system' || activeTab === 'admin-backup') {
      setIsAdminOpen(true);
    }
  }, [activeTab]);

  // Live Notifications System (Phase 1)
  const {
    notifications,
    unreadCount,
    activeToasts,
    dismissToast,
    markAsRead,
    markAllAsRead,
    soundEnabled,
    toggleSound,
    audioStatus,
    processAlertData,
    handleNotificationClick
  } = useLiveNotifications({ onNavigate: handleNavigateFromHome });

  // Operational badges for Booking Management
  const [pendingCount, setPendingCount] = useState(0);
  const [reviewingCount, setReviewingCount] = useState(0);

  useEffect(() => {
    if (!user) return;

    const checkUpcomingAlerts = async () => {
      try {
        const res = await fetch('/api/bookings/upcoming-alerts');
        if (!res.ok) return;
        const data = await res.json();
        
        setPendingCount(data.pendingCount || 0);
        setReviewingCount(data.reviewingCount || 0);

        // Process live notification events (toasts, sound, bell center)
        processAlertData(data);
      } catch (err) {
        console.error('Failed to fetch upcoming booking alerts:', err);
      }
    };

    checkUpcomingAlerts();

    const interval = setInterval(checkUpcomingAlerts, 15000);
    return () => clearInterval(interval);
  }, [user, processAlertData]);

  // Operational badges for Customer Support Tickets
  const [ticketBadgeCount, setTicketBadgeCount] = useState(0);

  const checkTicketAlerts = useCallback(async () => {
    if (!ENABLE_SUPPORT_TICKETS || !user) return;
    try {
      const token = localStorage.getItem('pos_token') || localStorage.getItem('token');
      const res = await fetch('/api/pos/support/notifications/count', {
        headers: { ...(token ? { 'Authorization': `Bearer ${token}` } : {}) }
      });
      if (!res.ok) return;
      const data = await res.json();
      setTicketBadgeCount(data.newTicketsCount || 0);
    } catch (err) {
      console.warn('Failed to fetch ticket alerts:', err);
    }
  }, [user]);

  useEffect(() => {
    if (!ENABLE_SUPPORT_TICKETS || !user) return;
    checkTicketAlerts();
    const interval = setInterval(checkTicketAlerts, 15000);
    return () => clearInterval(interval);
  }, [user, checkTicketAlerts]);

  const handleChangePassword = async (e) => {
    e.preventDefault();
    if (changePassForm.newPassword !== changePassForm.confirmPassword) {
      await customAlert('รหัสผ่านใหม่และการยืนยันรหัสผ่านไม่ตรงกัน');
      return;
    }

    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: user.username,
          oldPassword: changePassForm.oldPassword,
          newPassword: changePassForm.newPassword
        })
      });
      const data = await res.json();
      if (res.ok) {
        await customAlert('เปลี่ยนรหัสผ่านเรียบร้อยแล้ว');
        setShowChangePassModal(false);
        setChangePassForm({ oldPassword: '', newPassword: '', confirmPassword: '' });
      } else {
        await customAlert(data.error || 'เปลี่ยนรหัสผ่านล้มเหลว');
      }
    } catch (err) {
      await customAlert('เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์');
    }
  };


  const [settings, setSettings] = useState({
    company_name: 'บริษัท บิลท์ ฮาร์ท จำกัด (สำนักงานใหญ่)',
    receipt_header: 'ใบเสร็จรับเงิน / ใบรับจองบริการ',
    receipt_footer: 'ขอบคุณที่ใช้บริการห้องประชุมของเรา',
    logo_image: '/BWORK-LOGO.png'
  });

  // Verify session with backend /api/auth/me on initial load
  useEffect(() => {
    const initAuthAndSettings = async () => {
      const savedUser = localStorage.getItem('pos_user');
      const savedToken = localStorage.getItem('pos_token');
      const savedTheme = localStorage.getItem('pos_theme') || 'light';
      setTheme(savedTheme);
      document.documentElement.setAttribute('data-theme', savedTheme);

      if (savedUser && savedToken) {
        try {
          const res = await fetch('/api/auth/me', {
            headers: { 'Authorization': `Bearer ${savedToken}` }
          });
          if (res.ok) {
            const data = await res.json();
            if (data.success && data.user) {
              setUser(data.user);
              localStorage.setItem('pos_user', JSON.stringify(data.user));
              triggerTransition();
            } else {
              // Token invalid or user no longer exists
              handleForceLogout();
            }
          } else {
            // Token expired or invalid
            handleForceLogout();
          }
        } catch (err) {
          // If server offline, keep local user
          setUser(JSON.parse(savedUser));
        }
      }
      fetchSettings();
    };

    initAuthAndSettings();
  }, []);

  const handleForceLogout = () => {
    setUser(null);
    localStorage.removeItem('pos_user');
    localStorage.removeItem('pos_token');
    localStorage.removeItem('token');
    setIsTransitioning(false);
  };

  // Fetch settings from API
  const fetchSettings = async () => {
    try {
      const token = authManager.getToken() || localStorage.getItem('pos_token') || localStorage.getItem('token');
      const res = await fetch('/api/settings', {
        headers: token ? { 'Authorization': `Bearer ${token}` } : {}
      });
      if (res.ok) {
        const data = await res.json();
        setSettings(data);
      }
    } catch (err) {
      console.error('Failed to load settings:', err);
    }
  };

  // Liquid glass transition animation trigger
  const triggerTransition = () => {
    setIsTransitioning(true);
    setFadeClass('');
    
    // Step 1: Start fading out the glass loader at 1.5 seconds
    setTimeout(() => {
      setFadeClass('fade-out');
    }, 1500);

    // Step 2: Fully unmount the loader component at 2.3 seconds
    setTimeout(() => {
      setIsTransitioning(false);
    }, 2300);
  };

  const handleLogoClick = () => {
    setActiveTab(getDefaultLandingTab(user));
    triggerTransition();
  };

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoginError('');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(loginForm)
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setUser(data.user);
        setActiveTab(getDefaultLandingTab(data.user));
        setActiveSettingsSubTab(getFirstAllowedSettingsTab(data.user));
        localStorage.setItem('pos_user', JSON.stringify(data.user));
        if (data.token) {
          localStorage.setItem('pos_token', data.token);
          localStorage.setItem('token', data.token);
          authManager.setAuth(data.token, data.user);
        }
        fetchSettings();
        triggerTransition();
      } else {
        setLoginError(data.error || 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
      }
    } catch (err) {
      setLoginError('เซิร์ฟเวอร์หลังบ้านยังไม่ได้เปิดทำงาน หรือเกิดข้อผิดพลาดในการเชื่อมต่อ');
    }
  };


  const handleLogout = async () => {
    const confirm = await customConfirm("คุณต้องการออกจากระบบใช่หรือไม่?");
    if (confirm) {
      setUser(null);
      setActiveTab('dashboard');
      setActiveSettingsSubTab('manage');
      localStorage.removeItem('pos_user');
      localStorage.removeItem('pos_token');
    localStorage.removeItem('token');
      setIsTransitioning(false);
      
      // Force theme to light on logout
      setTheme('light');
      document.documentElement.setAttribute('data-theme', 'light');
      localStorage.removeItem('pos_theme');
    }
  };

  const toggleTheme = () => {
    const nextTheme = theme === 'light' ? 'dark' : 'light';
    setTheme(nextTheme);
    document.documentElement.setAttribute('data-theme', nextTheme);
    localStorage.setItem('pos_theme', nextTheme);
  };

  const toggleFestiveTheme = () => {
    setFestiveEnabled((prev) => {
      const next = !prev;
      saveFestiveThemePreference(next);
      return next;
    });
  };

  const handleClearHistory = async () => {
    const confirmClear = await customConfirm(
      "คุณต้องการล้างประวัติการใช้งานทั้งหมด (ประวัติการจองและประวัติใบเสนอราคา) หรือไม่?\n\n*คำเตือน: ข้อมูลประวัติการใช้งานทั้งหมดจะถูกลบถาวร แต่ข้อมูลสินค้าและห้องประชุมในคลังจะไม่ได้รับผลกระทบใดๆ"
    );
    if (!confirmClear) return;

    try {
      const res = await fetch('/api/admin/clear-history', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        await customAlert(data.message);
        // Refresh to default landing screen to prevent stale data display
        setActiveTab(getDefaultLandingTab(user));
        window.location.reload();
      } else {
        await customAlert(data.error || 'เกิดข้อผิดพลาดในการล้างประวัติ');
      }
    } catch (err) {
      await customAlert('เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์');
    }
  };

  // Development-Only LINE Flex Preview Sandbox Route (Preview Only - No DB / No Auth required)
  const isLinePreview = Boolean(import.meta.env.DEV) && typeof window !== 'undefined' && (
    window.location.pathname === '/line-preview' ||
    window.location.hash === '#/line-preview' ||
    window.location.search.includes('tab=line-preview') ||
    activeTab === 'line-preview'
  );
  if (isLinePreview) {
    return <LinePreview />;
  }
  // Staff Availability Calendar Route (Accessible both anonymously with 0 PII and authenticated with staff session)
  const isStaffBooking = typeof window !== 'undefined' && (
    window.location.pathname.replace(/\/$/, '') === '/staff-booking' ||
    window.location.hash.replace(/\/$/, '') === '#/staff-booking' ||
    window.location.search.includes('tab=staff-booking') ||
    activeTab === 'staff-booking'
  );
  if (isStaffBooking) {
    return (
      <StaffAvailabilityPage
        onNavigateToPos={() => {
          setActiveTab('dashboard');
          if (typeof window !== 'undefined' && window.history?.pushState) {
            window.history.pushState({}, '', '/');
          }
        }}
      />
    );
  }



  // If there's no user, we render the login screen (no glass transition needed yet)
  if (!user) {
    return (
      <div className="login-bg" style={{ 
        position: 'relative', 
        minHeight: '100vh', 
        display: 'flex', 
        alignItems: 'center', 
        justifyContent: 'center', 
        padding: '20px', 
        overflow: 'hidden',
        backgroundColor: 'var(--bg-main)'
      }}>
        {/* Full-screen Background Image */}
        <div style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundImage: 'url("/Bworktower.jpg")',
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          opacity: theme === 'light' ? 0.45 : 0.3,
          zIndex: 1,
          pointerEvents: 'none'
        }}></div>

        {/* Overlay matching app theme colors */}
        <div style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: theme === 'light' 
            ? 'linear-gradient(135deg, rgba(240,244,248,0.3) 0%, rgba(240,244,248,0.55) 100%)'
            : 'linear-gradient(135deg, rgba(18,18,20,0.4) 0%, rgba(18,18,20,0.7) 100%)',
          zIndex: 2,
          pointerEvents: 'none'
        }}></div>

        {/* Floating Theme Toggle in Top Right of Login Page */}
        <button 
          onClick={toggleTheme} 
          className="hamburger-btn"
          style={{ 
            position: 'absolute', 
            top: '24px', 
            right: '24px', 
            width: '44px', 
            height: '44px', 
            borderRadius: '12px',
            zIndex: 100,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--glass-bg)',
            border: '1px solid var(--glass-border)',
            boxShadow: 'var(--glass-shadow)',
            cursor: 'pointer',
            transition: 'all 0.2s'
          }}
          title={theme === 'light' ? 'สลับเป็นโหมดมืด' : 'สลับเป็นโหมดสว่าง'}
        >
          {theme === 'light' ? <Moon size={20} style={{ color: 'var(--text-main)' }} /> : <Sun size={20} style={{ color: '#fbbf24' }} />}
        </button>

        {/* Seasonal Snowfall + 6-point rotating crystals on Login screen (respects saved toggle from frame 1) */}
        {festiveEnabled && (
          <FestiveSnowOverlay key="login" theme={theme} includeCrystals />
        )}

        {/* Glowing Orbs */}
        <div className="bg-glow-orb-1" style={{ zIndex: 3 }}></div>
        <div className="bg-glow-orb-2" style={{ zIndex: 3 }}></div>

        {/* Centered Login Card */}
        <div className="login-card" style={{ zIndex: 4, border: '1px solid var(--glass-border)', boxShadow: 'var(--glass-shadow)', maxWidth: '440px', width: '100%', padding: '36px 32px' }}>
          <div className="login-logo-container">
            <div className="festive-logo-wrap">
              {festiveEnabled && <FestiveSantaHat className="festive-santa-hat--login-logo" />}
              <img src="/BWORK-LOGO.png" alt="Bwork Logo" style={{ width: '80px', height: '80px', borderRadius: '20px', objectFit: 'contain', backgroundColor: '#ffffff', padding: '6px', boxShadow: '0 4px 12px rgba(0,0,0,0.05)' }} />
            </div>
          </div>
          <h2 className="login-title" style={{ marginTop: '16px', fontSize: '1.65rem', fontWeight: 800 }}>Bwork POS</h2>
          <p className="login-subtitle" style={{ marginBottom: '18px' }}>ระบบบริหารจัดการจุดขายและห้องประชุม</p>

          {loginError && (
            <div style={{
              backgroundColor: 'var(--danger-bg)',
              color: 'var(--danger-color)',
              padding: '12px 16px',
              borderRadius: '14px',
              fontSize: '0.825rem',
              marginBottom: '18px',
              fontWeight: 650,
              width: '100%',
              border: '1px solid rgba(239, 68, 68, 0.2)',
              textAlign: 'center'
            }}>
              ⚠️ {loginError}
            </div>
          )}

          <form onSubmit={handleLogin} style={{ width: '100%' }}>
            <div className="login-input-group">
              <input
                id="username"
                type="text"
                className="login-input"
                placeholder="ชื่อผู้ใช้งาน (Username)"
                required
                value={loginForm.username}
                onChange={e => setLoginForm({ ...loginForm, username: e.target.value })}
              />
              <User size={18} className="login-input-icon" />
            </div>

            <div className="login-input-group" style={{ marginBottom: '24px' }}>
              <input
                id="password"
                type="password"
                className="login-input"
                placeholder="รหัสผ่าน (Password)"
                required
                value={loginForm.password}
                onChange={e => setLoginForm({ ...loginForm, password: e.target.value })}
              />
              <Lock size={18} className="login-input-icon" />
            </div>

            <button type="submit" className="login-button">
              <Key size={18} />
              <span>เข้าสู่ระบบ (Login)</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  // Once the user is logged in, we render the app layout.
  // If isTransitioning is true, the liquid-glass loading overlay sits on top of this,
  // blurring the main app UI layout beneath it.
  return (
    <div className="app-container">
      <div className="bg-glow-orb-1"></div>
      <div className="bg-glow-orb-2"></div>
      {/* Liquid Glass Transition Overlay */}
      {isTransitioning && (
        <div className={`liquid-glass-overlay ${fadeClass}`}>
          <div className="liquid-logo-container" style={{ position: 'relative', overflow: 'visible' }}>
            {festiveEnabled && <FestiveSantaHat className="festive-santa-hat--loading-logo" />}
            <img src="/BWORK-LOGO.png" alt="Logo" />
          </div>
        </div>
      )}

      {/* Seasonal Snow Overlay (Loading uses crystals & resets cleanly when entering POS or switching POS menus) */}
      {festiveEnabled && (
        <FestiveSnowOverlay
          key={isTransitioning ? 'loading' : `pos-${activeTab}`}
          theme={theme}
          includeCrystals={isTransitioning}
        />
      )}

      {/* Top Navbar Header Section */}
      <header className="top-navbar">
        {/* Left Side: Logo, Desktop Navigation Bar & Hamburger Button */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: '16px',
          flex: 1
        }}>
          {/* Logo */}
          <div style={{
            width: '62px',
            height: '62px',
            borderRadius: '14px',
            backgroundColor: '#ffffff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: 'var(--glass-shadow)',
            border: '1px solid var(--border-color)',
            transition: 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
            cursor: 'pointer'
          }}
          onClick={handleLogoClick}
          onMouseEnter={(e) => {
            e.currentTarget.style.transform = 'scale(1.06)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.transform = 'scale(1)';
          }}
          >
            <img src="/BWORK-LOGO.png" alt="Logo" style={{ width: '52px', height: '52px', borderRadius: '10px', objectFit: 'contain' }} />
          </div>

          {/* Horizontal Desktop Menu Bar */}
          <nav className="desktop-menu-bar" style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: '12px' }}>
            {hasPermission('dashboard') && (
              <button 
                type="button"
                className={`top-menu-item ${activeTab === 'dashboard' ? 'active' : ''}`}
                onClick={() => setActiveTab('dashboard')}
              >
                {festiveEnabled && activeTab === 'dashboard' && <FestiveSantaHat />}
                <LayoutDashboard size={15} />
                <span>Today Overview</span>
              </button>
            )}
            {hasPermission('pos') && (
              <button 
                type="button"
                className={`top-menu-item ${activeTab === 'pos' ? 'active' : ''}`}
                onClick={() => setActiveTab('pos')}
              >
                {festiveEnabled && activeTab === 'pos' && <FestiveSantaHat />}
                <ShoppingCart size={15} />
                <span>POS</span>
              </button>
            )}
            {hasPermission('pending') && (
              <button 
                type="button"
                className={`top-menu-item ${activeTab === 'pending' ? 'active' : ''}`}
                onClick={() => setActiveTab('pending')}
                style={{ position: 'relative' }}
              >
                {festiveEnabled && activeTab === 'pending' && <FestiveSantaHat />}
                <Clock size={15} />
                <span>Booking Management</span>
                {pendingCount > 0 && (
                  <span style={{
                    backgroundColor: reviewingCount > 0 ? '#ef4444' : '#f59e0b',
                    color: '#ffffff',
                    fontSize: '0.68rem',
                    fontWeight: 800,
                    padding: '1px 6px',
                    borderRadius: '999px',
                    marginLeft: '4px',
                    boxShadow: '0 2px 6px rgba(0,0,0,0.2)'
                  }}>
                    {pendingCount}
                  </span>
                )}
              </button>
            )}
            {hasPermission('layout') && (
              <button 
                type="button"
                className={`top-menu-item ${activeTab === 'layout' ? 'active' : ''}`}
                onClick={() => setActiveTab('layout')}
              >
                {festiveEnabled && activeTab === 'layout' && <FestiveSantaHat />}
                <Map size={15} />
                <span>Rooms</span>
              </button>
            )}
            {hasPermission('history') && (
              <button 
                type="button"
                className={`top-menu-item ${activeTab === 'history' ? 'active' : ''}`}
                onClick={() => setActiveTab('history')}
              >
                {festiveEnabled && activeTab === 'history' && <FestiveSantaHat />}
                <History size={15} />
                <span>Booking History</span>
              </button>
            )}

            {hasPermission('quotations') && (
              <button 
                type="button"
                className={`top-menu-item ${activeTab === 'quotations' ? 'active' : ''}`}
                onClick={() => setActiveTab('quotations')}
              >
                {festiveEnabled && activeTab === 'quotations' && <FestiveSantaHat />}
                <FileText size={15} />
                <span>Quotations</span>
              </button>
            )}
            {hasPermission('hour-credits') && (
              <button
                type="button"
                className={`top-menu-item ${activeTab === 'hour-credits' ? 'active' : ''}`}
                onClick={() => setActiveTab('hour-credits')}
              >
                {festiveEnabled && activeTab === 'hour-credits' && <FestiveSantaHat />}
                <Clock size={15} />
                <span>Hour Credits</span>
              </button>
            )}
            {hasPermission('customers') && (
              <button
                type="button"
                className={`top-menu-item ${activeTab === 'customers' ? 'active' : ''}`}
                onClick={() => setActiveTab('customers')}
              >
                {festiveEnabled && activeTab === 'customers' && <FestiveSantaHat />}
                <Users size={15} />
                <span>จัดการลูกค้า</span>
              </button>
            )}
            {hasPermission('tickets') && (
              <button
                type="button"
                className={`top-menu-item ${activeTab === 'tickets' ? 'active' : ''}`}
                onClick={() => setActiveTab('tickets')}
                style={{ position: 'relative' }}
              >
                {festiveEnabled && activeTab === 'tickets' && <FestiveSantaHat />}
                <LifeBuoy size={15} />
                <span>แจ้งปัญหา</span>
                {ticketBadgeCount > 0 && (
                  <span style={{
                    backgroundColor: '#ef4444',
                    color: '#ffffff',
                    fontSize: '0.68rem',
                    fontWeight: 800,
                    padding: '1px 6px',
                    borderRadius: '999px',
                    marginLeft: '4px',
                    boxShadow: '0 2px 6px rgba(0,0,0,0.2)'
                  }}>
                    {ticketBadgeCount}
                  </span>
                )}
              </button>
            )}
          </nav>

          {/* Hamburger Menu Toggle (Only visible on mobile screens) */}
          <button 
            className="hamburger-btn hamburger-menu-toggle"
            style={{ width: '38px', height: '38px', borderRadius: '10px', marginLeft: 'auto' }}
            onClick={() => setIsMenuOpen(!isMenuOpen)}
          >
            {isMenuOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>

        {/* Right Side: User info text, Cart, Theme Toggle & Logout */}
        <div className="top-navbar-controls" style={{ display: 'flex', alignItems: 'center', gap: '12px', justifyContent: 'flex-end', position: 'relative', zIndex: 1 }}>
          {hasPermission('admin-management') && (
            <button 
              type="button"
              className={`top-menu-item ${activeTab === 'settings' ? 'active' : ''}`}
              onClick={handleNavigateToSettings}
              style={{ gap: '6px' }}
            >
              {festiveEnabled && activeTab === 'settings' && <FestiveSantaHat />}
              <Settings size={15} />
              <span>Settings</span>
            </button>
          )}

          {/* User Info Badge */}
          <div 
            style={{ 
              display: 'flex', 
              alignItems: 'center', 
              gap: '8px', 
              padding: '4px 10px', 
              borderRadius: '12px', 
              background: 'rgba(255, 255, 255, 0.05)', 
              border: '1px solid var(--border-color)',
              marginRight: '4px'
            }}
          >
            <div style={{
              width: '28px',
              height: '28px',
              borderRadius: '8px',
              background: user.role === 'admin' ? 'linear-gradient(135deg, #3b82f6, #6366f1)' : 'linear-gradient(135deg, #10b981, #059669)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#ffffff',
              fontSize: '0.8rem',
              fontWeight: 800
            }}>
              {(user.fullname || user.username || 'U').charAt(0).toUpperCase()}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', textAlign: 'left', lineHeight: 1.15 }}>
              <span style={{ fontSize: '0.8rem', fontWeight: 800, color: 'var(--text-main)' }}>
                {user.fullname || user.username}
              </span>
              <span style={{ fontSize: '0.675rem', fontWeight: 700, color: user.role === 'admin' ? '#3b82f6' : '#10b981' }}>
                {user.role === 'admin' ? 'ผู้ดูแลระบบ (Admin)' : 'พนักงานต้อนรับ (Staff)'}
              </span>
            </div>
          </div>

          {/* Cart Toggle Icon Button with Red Badge (Only on POS tab) */}
          {activeTab === 'pos' && (
            <button 
              onClick={() => setShowCartSidebar(!showCartSidebar)}
              type="button"
              className="hamburger-btn"
              style={{
                position: 'relative',
                background: showCartSidebar ? 'var(--primary-color)' : 'transparent',
                color: showCartSidebar ? '#ffffff' : 'var(--text-main)',
                width: '38px',
                height: '38px',
                borderRadius: '10px'
              }}
              title="ดูสินค้าในตะกร้า"
            >
              <ShoppingCart size={18} />
              {cartCount > 0 && (
                <span style={{
                  position: 'absolute',
                  top: '-4px',
                  right: '-4px',
                  backgroundColor: 'var(--danger-color)',
                  color: '#ffffff',
                  fontSize: '0.6rem',
                  fontWeight: 'bold',
                  borderRadius: '50%',
                  width: '16px',
                  height: '16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}>
                  {cartCount}
                </span>
              )}
            </button>
          )}

          {/* Upcoming Meeting Alert & Live Notification Center */}
          <NotificationCenter
            notifications={notifications}
            unreadCount={unreadCount}
            onNotificationClick={handleNotificationClick}
            onMarkAllRead={markAllAsRead}
            soundEnabled={soundEnabled}
            onToggleSound={toggleSound}
            audioStatus={audioStatus}
          />

          {/* Seasonal Festive Theme Toggle Switch */}
          <button
            type="button"
            onClick={toggleFestiveTheme}
            className={`hamburger-btn festive-theme-toggle ${festiveEnabled ? 'festive-theme-toggle--active' : ''}`}
            data-testid="festive-theme-toggle"
            aria-pressed={festiveEnabled}
            aria-label="ธีมเทศกาล"
            title={festiveEnabled ? 'ปิดธีมเทศกาล' : 'เปิดธีมเทศกาล'}
          >
            <Snowflake size={16} className="festive-theme-toggle__icon" />
            <span className="festive-theme-toggle__label-desktop">ธีมเทศกาล</span>
            <span className="festive-theme-toggle__label-mobile">เทศกาล</span>
          </button>

          {/* Theme display switcher */}
          <button 
            onClick={toggleTheme} 
            className="hamburger-btn"
            style={{ width: '38px', height: '38px', borderRadius: '10px' }}
            title={theme === 'light' ? 'สลับเป็นโหมดมืด' : 'สลับเป็นโหมดสว่าง'}
          >
            {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
          </button>

          {/* Switch User / Logout button */}
          <button 
            className="hamburger-btn"
            onClick={handleLogout}
            style={{ width: '38px', height: '38px', borderRadius: '10px', color: '#ef4444', backgroundColor: 'rgba(239, 68, 68, 0.08)', borderColor: 'rgba(239, 68, 68, 0.2)' }}
            title="สลับผู้ใช้ / ออกจากระบบ"
          >
            <LogOut size={18} />
          </button>
        </div>
      </header>

      {/* Hamburger Liquid Glass Dropdown Menu */}
      {isMenuOpen && (
        <div className="menu-overlay">
          <div>
            <div className="menu-section-title">เมนูหลัก / Services</div>
            <div className="menu-grid">
              {hasPermission('dashboard') && (
                <div className={`menu-card ${activeTab === 'dashboard' ? 'active' : ''}`} onClick={() => setActiveTab('dashboard')}>
                  {festiveEnabled && activeTab === 'dashboard' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <LayoutDashboard size={20} />
                  </div>
                  <span>Today Overview</span>
                </div>
              )}
              {hasPermission('pos') && (
                <div className={`menu-card ${activeTab === 'pos' ? 'active' : ''}`} onClick={() => setActiveTab('pos')}>
                  {festiveEnabled && activeTab === 'pos' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <ShoppingCart size={20} />
                  </div>
                  <span>POS</span>
                </div>
              )}
              {hasPermission('pending') && (
                <div
                  className={`menu-card ${activeTab === 'pending' ? 'active' : ''}`}
                  onClick={() => setActiveTab('pending')}
                  style={{ position: 'relative' }}
                >
                  {festiveEnabled && activeTab === 'pending' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <Clock size={20} />
                  </div>
                  <span>Booking Management</span>
                  {pendingCount > 0 && (
                    <span style={{
                      position: 'absolute',
                      top: '12px',
                      right: '12px',
                      backgroundColor: reviewingCount > 0 ? '#ef4444' : '#f59e0b',
                      color: '#ffffff',
                      fontSize: '0.72rem',
                      fontWeight: 800,
                      padding: '2px 7px',
                      borderRadius: '999px',
                      boxShadow: '0 2px 6px rgba(0,0,0,0.2)'
                    }}>
                      {pendingCount}
                    </span>
                  )}
                </div>
              )}
              {hasPermission('layout') && (
                <div className={`menu-card ${activeTab === 'layout' ? 'active' : ''}`} onClick={() => setActiveTab('layout')}>
                  {festiveEnabled && activeTab === 'layout' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <Map size={20} />
                  </div>
                  <span>Rooms</span>
                </div>
              )}
              {hasPermission('history') && (
                <div className={`menu-card ${activeTab === 'history' ? 'active' : ''}`} onClick={() => setActiveTab('history')}>
                  {festiveEnabled && activeTab === 'history' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <History size={20} />
                  </div>
                  <span>Booking History</span>
                </div>
              )}
              {hasPermission('quotations') && (
                <div className={`menu-card ${activeTab === 'quotations' ? 'active' : ''}`} onClick={() => setActiveTab('quotations')}>
                  {festiveEnabled && activeTab === 'quotations' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <FileText size={20} />
                  </div>
                  <span>Quotations</span>
                </div>
              )}
              {hasPermission('hour-credits') && (
                <button className={`menu-card ${activeTab === 'hour-credits' ? 'active' : ''}`} onClick={() => setActiveTab('hour-credits')}>
                  {festiveEnabled && activeTab === 'hour-credits' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <Clock size={20} />
                  </div>
                  <span>Hour Credits</span>
                </button>
              )}
              {hasPermission('customers') && (
                <div className={`menu-card ${activeTab === 'customers' ? 'active' : ''}`} onClick={() => setActiveTab('customers')}>
                  {festiveEnabled && activeTab === 'customers' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <Users size={20} />
                  </div>
                  <span>จัดการลูกค้า</span>
                </div>
              )}
              {hasPermission('tickets') && (
                <div
                  className={`menu-card ${activeTab === 'tickets' ? 'active' : ''}`}
                  onClick={() => setActiveTab('tickets')}
                  style={{ position: 'relative' }}
                >
                  {festiveEnabled && activeTab === 'tickets' && <FestiveSantaHat className="festive-santa-hat--mobile-card" />}
                  <div className="menu-card-icon-wrapper">
                    <LifeBuoy size={20} />
                  </div>
                  <span>แจ้งปัญหา</span>
                  {ticketBadgeCount > 0 && (
                    <span style={{
                      position: 'absolute',
                      top: '12px',
                      right: '12px',
                      backgroundColor: '#ef4444',
                      color: '#ffffff',
                      fontSize: '0.72rem',
                      fontWeight: 900,
                      padding: '2px 8px',
                      borderRadius: '999px',
                      boxShadow: '0 2px 6px rgba(0,0,0,0.2)'
                    }}>
                      {ticketBadgeCount}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {hasPermission('admin-management') && (
            <div>
              <div className="menu-section-title">ตั้งค่าระบบ / Settings</div>
              <div className="menu-grid">
                <div 
                  className={`menu-card ${activeTab === 'settings' ? 'active' : ''}`} 
                  onClick={() => {
                    handleNavigateToSettings();
                    setIsMenuOpen(false);
                  }}
                >
                  <div className="menu-card-icon-wrapper">
                    <Settings size={20} />
                  </div>
                  <span>Settings</span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Main Content Workspace */}
      <main className="main-content" style={{ 
        marginLeft: 0, 
        marginTop: 0, 
        paddingTop: activeTab === 'pos' ? '66px' : '78px', 
        paddingBottom: activeTab === 'pos' ? '6px' : '24px', 
        paddingLeft: activeTab === 'pos' ? '12px' : '16px',
        paddingRight: activeTab === 'pos' ? '12px' : '16px',
        height: activeTab === 'pos' ? '100vh' : 'auto',
        minHeight: '100vh',
        boxSizing: 'border-box', 
        overflow: activeTab === 'pos' ? 'hidden' : 'auto', 
        display: 'flex', 
        flexDirection: 'column' 
      }}>
        {activeTab === 'pos' && (
          <BookingPOS
            user={user}
            settings={settings}
            sysAlert={customAlert}
            preselectedRoom={preselectedRoom}
            clearPreselectedRoom={() => setPreselectedRoom(null)}
            posTargetView={posTargetView}
            clearPosTargetView={() => setPosTargetView(null)}
            onNavigate={handleNavigateFromHome}
            onExportToQuotation={handleExportToQuotation}
            showCartSidebar={showCartSidebar}
            setShowCartSidebar={setShowCartSidebar}
            onCartCountChange={setCartCount}
          />
        )}
        {activeTab === 'layout' && <RoomLayout sysAlert={customAlert} onNavigateToBook={(room) => { setPreselectedRoom(room); setActiveTab('pos'); }} />}
        {activeTab === 'pending' && (
          <PendingBookings
            settings={settings}
            sysAlert={customAlert}
            sysConfirm={customConfirm}
            targetBooking={pendingTargetBooking}
            clearTargetBooking={() => setPendingTargetBooking(null)}
          />
        )}
        {activeTab === 'dashboard' && hasPermission('dashboard') && (
          <Dashboard
            user={user}
            hasPermission={hasPermission}
            onNavigate={handleNavigateFromHome}
            sysAlert={customAlert}
            sysConfirm={customConfirm}
          />
        )}
        {activeTab === 'history' && <HistoryLog settings={settings} sysAlert={customAlert} sysConfirm={customConfirm} />}
        {activeTab === 'hour-credits' && hasPermission('hour-credits') && <HourCredits sysConfirm={customConfirm}/>}
        {activeTab === 'quotations' && <Quotations user={user} settings={settings} sysAlert={customAlert} sysConfirm={customConfirm} quotationCartData={quotationCartData} clearQuotationCartData={() => setQuotationCartData(null)} onNavigate={setActiveTab} />}
        {activeTab === 'customers' && hasPermission('customers') && (
          <CustomerManagement
            user={user}
            sysAlert={customAlert}
            sysConfirm={customConfirm}
          />
        )}
        {activeTab === 'tickets' && hasPermission('tickets') && (
          <SupportTicketsManagement
            user={user}
            sysAlert={customAlert}
            sysConfirm={customConfirm}
            onRefreshBadge={checkTicketAlerts}
          />
        )}
        
        {activeTab === 'settings' && hasPermission('admin-management') && (
          <div style={{
            display: 'flex',
            height: '100%',
            width: '100%',
            overflow: 'hidden',
            backgroundColor: 'var(--bg-main)'
          }}>
            {/* Left Sidebar */}
            <div style={{
              width: '280px',
              borderRight: '1px solid var(--border-color)',
              padding: '24px 16px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              flexShrink: 0,
              backgroundColor: 'rgba(255, 255, 255, 0.01)',
              textAlign: 'left'
            }}>
              <h2 style={{ fontSize: '1.5rem', fontWeight: 800, margin: '0 0 10px 8px', color: 'var(--text-main)' }}>Settings</h2>

              {(() => {
                const isStrictAdmin = Boolean(user && (String(user.role || '').toLowerCase() === 'admin' || user.username === 'admin'));
                const btnStyle = {
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                  width: '100%',
                  textAlign: 'left',
                  justifyContent: 'flex-start',
                  boxSizing: 'border-box',
                  height: '42px'
                };
                const groupLabelStyle = {
                  fontSize: '0.72rem',
                  fontWeight: 800,
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  color: 'var(--text-muted)',
                  padding: '10px 8px 4px',
                  marginTop: '4px'
                };

                const showProductsGroup = hasPermission('manage');
                const showUsersGroup = hasPermission('admin-users') || isStrictAdmin;
                const showBookingAccessGroup = hasPermission('admin-dooraccess') || isStrictAdmin;
                const showSalesDocsGroup = hasPermission('admin-system') || hasPermission('admin-promotion') || hasPermission('admin-promotions') || hasPermission('admin-quotation');
                const showSystemGroup = hasPermission('admin-backup') || hasPermission('admin-general');

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', overflowY: 'auto' }}>
                    {/* 1. สินค้าและห้อง */}
                    {showProductsGroup && (
                      <>
                        <div style={groupLabelStyle}>สินค้าและห้อง</div>
                        {hasPermission('manage') && (
                          <button
                            onClick={() => setActiveSettingsSubTab('manage')}
                            className={`top-menu-item ${activeSettingsSubTab === 'manage' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Package size={16} />
                            <span>จัดการคลังสินค้า</span>
                          </button>
                        )}
                      </>
                    )}

                    {/* 2. ผู้ใช้และสิทธิ์ */}
                    {showUsersGroup && (
                      <>
                        <div style={groupLabelStyle}>ผู้ใช้และสิทธิ์</div>
                        {hasPermission('admin-users') && (
                          <button
                            onClick={() => setActiveSettingsSubTab('users')}
                            className={`top-menu-item ${activeSettingsSubTab === 'users' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Users size={16} />
                            <span>จัดการผู้ใช้ & บทบาท</span>
                          </button>
                        )}
                        {isStrictAdmin && (
                          <button
                            onClick={() => setActiveSettingsSubTab('departments')}
                            className={`top-menu-item ${activeSettingsSubTab === 'departments' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Home size={16} />
                            <span>แผนกจองภายใน</span>
                          </button>
                        )}
                      </>
                    )}

                    {/* 3. การจองและการเข้าห้อง */}
                    {showBookingAccessGroup && (
                      <>
                        <div style={groupLabelStyle}>การจองและการเข้าห้อง</div>
                        {hasPermission('admin-dooraccess') && (
                          <button
                            onClick={() => setActiveSettingsSubTab('room-pins')}
                            className={`top-menu-item ${activeSettingsSubTab === 'room-pins' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Key size={16} />
                            <span>รหัสเข้าห้อง</span>
                          </button>
                        )}
                        {hasPermission('admin-dooraccess') && (
                          <button
                            onClick={() => setActiveSettingsSubTab('dooraccess')}
                            className={`top-menu-item ${activeSettingsSubTab === 'dooraccess' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <KeyRound size={16} />
                            <span>ระบบจอง LINE & รหัสเข้าห้อง</span>
                          </button>
                        )}
                        {isStrictAdmin && (
                          <button
                            onClick={() => setActiveSettingsSubTab('staff-line-group')}
                            className={`top-menu-item ${activeSettingsSubTab === 'staff-line-group' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Bell size={16} />
                            <span>กลุ่มแจ้งเตือนพนักงาน</span>
                          </button>
                        )}
                      </>
                    )}

                    {/* 4. การขายและเอกสาร */}
                    {showSalesDocsGroup && (
                      <>
                        <div style={groupLabelStyle}>การขายและเอกสาร</div>
                        {hasPermission('admin-system') && (
                          <button
                            onClick={() => setActiveSettingsSubTab('system')}
                            className={`top-menu-item ${activeSettingsSubTab === 'system' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Receipt size={16} />
                            <span>ตั้งค่าระบบ & ใบเสร็จ</span>
                          </button>
                        )}
                        {(hasPermission('admin-promotion') || hasPermission('admin-promotions')) && (
                          <button
                            onClick={() => {
                              setActiveSettingsSubTab('promotion');
                              if (typeof window !== 'undefined' && window.history?.pushState) {
                                window.history.pushState({}, '', '/promotion-settings');
                              }
                            }}
                            className={`top-menu-item ${activeSettingsSubTab === 'promotion' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Tag size={16} />
                            <span>ตั้งค่าโปรโมชั่น</span>
                          </button>
                        )}
                        {hasPermission('admin-quotation') && (
                          <button
                            onClick={() => setActiveSettingsSubTab('quotation')}
                            className={`top-menu-item ${activeSettingsSubTab === 'quotation' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <FileText size={16} />
                            <span>ตั้งค่าใบเสนอราคา</span>
                          </button>
                        )}
                      </>
                    )}

                    {/* 5. ระบบ */}
                    {showSystemGroup && (
                      <>
                        <div style={groupLabelStyle}>ระบบ</div>
                        {hasPermission('admin-backup') && (
                          <button
                            onClick={() => setActiveSettingsSubTab('backup')}
                            className={`top-menu-item ${activeSettingsSubTab === 'backup' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Database size={16} />
                            <span>สำรองข้อมูล (Backup)</span>
                          </button>
                        )}
                        {hasPermission('admin-general') && (
                          <button
                            onClick={() => setActiveSettingsSubTab('general')}
                            className={`top-menu-item ${activeSettingsSubTab === 'general' ? 'active' : ''}`}
                            style={btnStyle}
                          >
                            <Sliders size={16} />
                            <span>ทั่วไป</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                );
              })()}
            </div>

            {/* Right Work Area */}
            <div style={{
              flex: 1,
              overflowY: 'auto',
              padding: '32px',
              display: 'flex',
              flexDirection: 'column'
            }}>
              {activeSettingsSubTab === 'users' && hasPermission('admin-users') && <SettingsPanel viewMode="users" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} />}
              {activeSettingsSubTab === 'departments' && (String(user?.role || '').toLowerCase() === 'admin' || user?.username === 'admin') && <SettingsPanel viewMode="departments" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} />}
              {activeSettingsSubTab === 'manage' && hasPermission('manage') && <ManagementPanel sysAlert={customAlert} sysConfirm={customConfirm} />}
              {activeSettingsSubTab === 'room-pins' && hasPermission('admin-dooraccess') && <SettingsPanel viewMode="room-pins" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} />}
              {activeSettingsSubTab === 'staff-line-group' && (String(user?.role || '').toLowerCase() === 'admin' || user?.username === 'admin') && <SettingsPanel viewMode="staff-line-group" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} />}
              {activeSettingsSubTab === 'system' && hasPermission('admin-system') && <SettingsPanel viewMode="system" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} />}
              {activeSettingsSubTab === 'promotion' && (hasPermission('admin-promotion') || hasPermission('admin-promotions')) && <PromotionSettings sysAlert={customAlert} />}
              {activeSettingsSubTab === 'quotation' && hasPermission('admin-quotation') && <SettingsPanel viewMode="quotation" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} />}
              {activeSettingsSubTab === 'backup' && hasPermission('admin-backup') && <SettingsPanel viewMode="backup" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} onClearHistory={handleClearHistory} />}
              {activeSettingsSubTab === 'dooraccess' && hasPermission('admin-dooraccess') && <SettingsPanel viewMode="dooraccess" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} />}
              {activeSettingsSubTab === 'general' && hasPermission('admin-general') && <SettingsPanel viewMode="general" currentUser={user} onUserUpdate={setUser} onSettingsUpdate={fetchSettings} sysAlert={customAlert} sysConfirm={customConfirm} sysPrompt={customPrompt} />}
            </div>
          </div>
        )}
      </main>

      {/* ========================================================= */}
      {/* 🔮 SELF-SERVICE CHANGE PASSWORD MODAL                     */}
      {/* ========================================================= */}
      {showChangePassModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(15, 23, 42, 0.45)',
          backdropFilter: 'blur(16px)',
          WebkitBackdropFilter: 'blur(16px)',
          zIndex: 2000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px'
        }}>
          <div className="card" style={{
            width: '100%',
            maxWidth: '420px',
            padding: '32px',
            boxShadow: '0 20px 60px rgba(0,0,0,0.35)',
            border: '1px solid var(--glass-border)',
            position: 'relative'
          }}>
            <button 
              style={{ position: 'absolute', right: '20px', top: '20px', background: 'transparent', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}
              onClick={() => setShowChangePassModal(false)}
            >
              <X size={20} />
            </button>

            <h2 style={{ fontSize: '1.25rem', fontWeight: 800, marginBottom: '24px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <KeyRound size={22} className="text-primary" />
              เปลี่ยนรหัสผ่านส่วนตัว
            </h2>

            <form onSubmit={handleChangePassword}>
              <div className="form-group">
                <label>รหัสผ่านเดิม</label>
                <input 
                  type="password" 
                  className="form-control" 
                  required 
                  placeholder="กรอกรหัสผ่านปัจจุบัน"
                  value={changePassForm.oldPassword} 
                  onChange={e => setChangePassForm({...changePassForm, oldPassword: e.target.value})} 
                />
              </div>
              <div className="form-group">
                <label>รหัสผ่านใหม่</label>
                <input 
                  type="password" 
                  className="form-control" 
                  required 
                  placeholder="ขั้นต่ำ 4 ตัวอักษร"
                  value={changePassForm.newPassword} 
                  onChange={e => setChangePassForm({...changePassForm, newPassword: e.target.value})} 
                />
              </div>
              <div className="form-group" style={{ marginBottom: '28px' }}>
                <label>ยืนยันรหัสผ่านใหม่</label>
                <input 
                  type="password" 
                  className="form-control" 
                  required 
                  placeholder="กรอกรหัสผ่านใหม่อีกครั้ง"
                  value={changePassForm.confirmPassword} 
                  onChange={e => setChangePassForm({...changePassForm, confirmPassword: e.target.value})} 
                />
              </div>

              <div style={{ display: 'flex', gap: '10px' }}>
                <button 
                  type="button" 
                  className="btn btn-secondary" 
                  style={{ flex: 1 }} 
                  onClick={() => setShowChangePassModal(false)}
                >
                  ยกเลิก
                </button>
                <button 
                  type="submit" 
                  className="btn btn-primary" 
                  style={{ flex: 2 }}
                >
                  ยืนยันการเปลี่ยน
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* ========================================================= */}
      {/* 🔮 IN-APP LIQUID GLASS DIALOG MODAL                       */}
      {/* ========================================================= */}
      {dialog && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(15, 23, 42, 0.45)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
          zIndex: 100000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px'
        }}>
          <div className="card" style={{
            width: '100%',
            maxWidth: '440px',
            padding: '32px',
            boxShadow: '0 24px 70px rgba(0,0,0,0.4)',
            border: '1px solid var(--glass-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: '20px',
            position: 'relative'
          }}>
            <h3 style={{ fontSize: '1.15rem', fontWeight: 800, color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
              {dialog.type === 'alert' && '🔔 แจ้งเตือนจากระบบ'}
              {dialog.type === 'confirm' && '❓ ยืนยันการทำรายการ'}
              {dialog.type === 'prompt' && '📝 กรอกข้อมูลเพิ่มเติม'}
            </h3>
            
            <p style={{ fontSize: '0.925rem', lineHeight: 1.6, color: 'var(--text-main)', whiteSpace: 'pre-line', margin: 0 }}>
              {dialog.message}
            </p>

            {dialog.type === 'prompt' && (
              <input
                id="custom-dialog-input"
                type="text"
                className="form-control"
                defaultValue={dialog.defaultValue}
                autoFocus
                style={{ width: '100%', padding: '12px 16px', borderRadius: '14px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-color)', color: 'var(--text-main)' }}
              />
            )}

            <div style={{ display: 'flex', gap: '10px', marginTop: '10px', justifyContent: 'flex-end' }}>
              {dialog.type !== 'alert' && (
                <button 
                  className="btn btn-secondary" 
                  style={{ minWidth: '100px', padding: '10px 18px' }}
                  onClick={() => dialog.resolve(dialog.type === 'confirm' ? false : null)}
                >
                  ยกเลิก
                </button>
              )}
              <button 
                className="btn btn-primary" 
                style={{ minWidth: '100px', padding: '10px 18px' }}
                onClick={() => {
                  if (dialog.type === 'prompt') {
                    const val = document.getElementById('custom-dialog-input')?.value || '';
                    dialog.resolve(val);
                  } else {
                    dialog.resolve(true);
                  }
                }}
              >
                ตกลง
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Live Toast Notification Container */}
      <LiveToastContainer
        toasts={activeToasts}
        onDismiss={dismissToast}
        onToastClick={handleNotificationClick}
      />
    </div>
  );
}

export default App;
