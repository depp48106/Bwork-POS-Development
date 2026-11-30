import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Calendar as CalendarIcon,
  Clock,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  X,
  Check
} from 'lucide-react';
import {
  THAI_MONTHS_FULL,
  THAI_MONTHS_SHORT,
  THAI_WEEKDAYS_SHORT,
  getDaysInMonth,
  toBuddhistYear,
  toGregorianYear,
  getBangkokNowParts,
  parseBangkokDateTimeParts,
  buildBangkokDateTimeIso,
  formatBangkokThaiDateTimeSplit
} from '../utils/thaiDateHelper';
import './ThaiDatePicker.css';
import './ThaiDateTimePicker.css';

const HOURS_24 = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES_60 = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));

/**
 * ThaiDateTimePicker
 * Single-box two-row trigger (Date on top: DD/MM/พ.ศ., Time on bottom: HH:mm น. 24h)
 * Opens a single unified panel with Thai Buddhist Era calendar on top and 24-hour
 * hour–minute selector (00-23 : 00-59) on the bottom, anchored to Asia/Bangkok.
 *
 * Payload format: 'YYYY-MM-DDTHH:mm' (CE year, Bangkok wall-clock, zero browser TZ shift).
 */
export default function ThaiDateTimePicker({
  value = '',
  onChange,
  disabled = false,
  className = '',
  align = 'auto',
  id
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [openUpward, setOpenUpward] = useState(false);
  const [isMobileView, setIsMobileView] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState({});
  const [pickerView, setPickerView] = useState('DAY_VIEW');

  const bkkNow = getBangkokNowParts();
  const parsed = parseBangkokDateTimeParts(value);
  const splitDisplay = formatBangkokThaiDateTimeSplit(value);

  const [viewYear, setViewYear] = useState(parsed ? parsed.ceYear : bkkNow.ceYear);
  const [viewMonth, setViewMonth] = useState(parsed ? parsed.month - 1 : bkkNow.month - 1);
  const [yearPageStart, setYearPageStart] = useState(() => {
    const be = toBuddhistYear(parsed ? parsed.ceYear : bkkNow.ceYear);
    return Math.floor((be - 4) / 12) * 12 + 4;
  });

  const containerRef = useRef(null);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);

  // Sync calendar view whenever external value changes (e.g. clicking Edit on an existing schedule)
  useEffect(() => {
    const p = parseBangkokDateTimeParts(value);
    if (p) {
      setViewYear(p.ceYear);
      setViewMonth(p.month - 1);
      const be = toBuddhistYear(p.ceYear);
      setYearPageStart(Math.floor((be - 4) / 12) * 12 + 4);
    }
  }, [value]);

  useEffect(() => {
    if (isOpen) {
      setPickerView('DAY_VIEW');
      const p = parseBangkokDateTimeParts(value);
      const baseYear = p ? p.ceYear : getBangkokNowParts().ceYear;
      const baseMonth = p ? p.month - 1 : getBangkokNowParts().month - 1;
      setViewYear(baseYear);
      setViewMonth(baseMonth);
      const be = toBuddhistYear(baseYear);
      setYearPageStart(Math.floor((be - 4) / 12) * 12 + 4);
    }
  }, [isOpen]);

  // Adaptive placement & mobile bottom sheet detection
  useEffect(() => {
    if (!isOpen) return;

    const checkPlacement = () => {
      const windowWidth = window.innerWidth;
      const windowHeight = window.innerHeight;

      if (windowWidth <= 640) {
        setIsMobileView(true);
        setOpenUpward(false);
        setPopoverStyle({});
        return;
      }

      setIsMobileView(false);

      if (triggerRef.current) {
        const rect = triggerRef.current.getBoundingClientRect();
        const popoverWidth = Math.min(336, windowWidth - 24);
        const popoverHeight = popoverRef.current ? popoverRef.current.offsetHeight : 470;

        const spaceBelow = windowHeight - rect.bottom - 8;
        const spaceAbove = rect.top - 8;

        let shouldOpenUpward = false;
        if (spaceBelow >= popoverHeight) {
          shouldOpenUpward = false;
        } else if (spaceAbove >= popoverHeight) {
          shouldOpenUpward = true;
        } else {
          shouldOpenUpward = spaceAbove > spaceBelow;
        }
        setOpenUpward(shouldOpenUpward);

        let isRight = false;
        if (align === 'right') {
          isRight = true;
        } else if (align === 'left') {
          isRight = false;
        } else if (windowWidth - rect.left < popoverWidth + 20 || rect.right > windowWidth - 20) {
          isRight = true;
        }

        const targetLeft = isRight ? (rect.right - popoverWidth) : rect.left;
        const left = Math.max(12, Math.min(targetLeft, windowWidth - popoverWidth - 12));

        let top;
        if (shouldOpenUpward) {
          top = Math.max(12, rect.top - popoverHeight - 6);
        } else {
          top = Math.max(12, Math.min(windowHeight - popoverHeight - 12, rect.bottom + 6));
        }

        setPopoverStyle({
          position: 'fixed',
          top: `${Math.round(top)}px`,
          left: `${Math.round(left)}px`,
          bottom: 'auto',
          right: 'auto',
          width: `${popoverWidth}px`,
          maxHeight: `${Math.max(320, windowHeight - 24)}px`,
          overflowY: 'auto',
          zIndex: 1100
        });
      }
    };

    checkPlacement();
    const rafId = requestAnimationFrame(checkPlacement);
    window.addEventListener('resize', checkPlacement);
    window.addEventListener('scroll', checkPlacement, true);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', checkPlacement);
      window.removeEventListener('scroll', checkPlacement, true);
    };
  }, [isOpen, align, pickerView]);

  // Capture-phase Escape key to close only this panel
  useEffect(() => {
    if (!isOpen) return;
    const handleCaptureKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.stopImmediatePropagation();
        e.preventDefault();
        setIsOpen(false);
        setPickerView('DAY_VIEW');
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('keydown', handleCaptureKeyDown, true);
    return () => document.removeEventListener('keydown', handleCaptureKeyDown, true);
  }, [isOpen]);

  // Close on click outside
  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (event) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target) &&
        (!popoverRef.current || !popoverRef.current.contains(event.target))
      ) {
        setIsOpen(false);
        setPickerView('DAY_VIEW');
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  const emitDateTime = (dateIso, hourNum, minuteNum) => {
    const nextIso = buildBangkokDateTimeIso(dateIso, hourNum, minuteNum);
    if (nextIso && onChange) {
      onChange(nextIso);
    }
  };

  const handleSelectDay = (day) => {
    const dateIso = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const nowParts = getBangkokNowParts();
    const h = parsed ? parsed.hour : nowParts.hour;
    const m = parsed ? parsed.minute : nowParts.minute;
    emitDateTime(dateIso, h, m);
  };

  const handleHourChange = (e) => {
    const newHour = parseInt(e.target.value, 10);
    const nowParts = getBangkokNowParts();
    const dateIso = parsed ? parsed.dateIso : nowParts.dateIso;
    const m = parsed ? parsed.minute : nowParts.minute;
    emitDateTime(dateIso, newHour, m);
  };

  const handleMinuteChange = (e) => {
    const newMinute = parseInt(e.target.value, 10);
    const nowParts = getBangkokNowParts();
    const dateIso = parsed ? parsed.dateIso : nowParts.dateIso;
    const h = parsed ? parsed.hour : nowParts.hour;
    emitDateTime(dateIso, h, newMinute);
  };

  const handleSelectNowBangkok = () => {
    const nowParts = getBangkokNowParts();
    setViewYear(nowParts.ceYear);
    setViewMonth(nowParts.month - 1);
    setPickerView('DAY_VIEW');
    emitDateTime(nowParts.dateIso, nowParts.hour, nowParts.minute);
  };

  const handlePrevMonth = (e) => {
    e.stopPropagation();
    if (viewMonth === 0) {
      setViewMonth(11);
      setViewYear(prev => prev - 1);
    } else {
      setViewMonth(prev => prev - 1);
    }
  };

  const handleNextMonth = (e) => {
    e.stopPropagation();
    if (viewMonth === 11) {
      setViewMonth(0);
      setViewYear(prev => prev + 1);
    } else {
      setViewMonth(prev => prev + 1);
    }
  };

  // Build calendar cells (CE year, Bangkok today highlight)
  const firstDayOfMonth = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
  const daysInCurrentMonth = getDaysInMonth(viewYear, viewMonth + 1);
  const days = [];
  for (let i = 0; i < firstDayOfMonth; i++) {
    days.push({ empty: true, key: `empty-${i}` });
  }
  const bkkTodayIso = bkkNow.dateIso;
  const selectedDateIso = parsed ? parsed.dateIso : '';
  const selectedHourStr = parsed ? String(parsed.hour).padStart(2, '0') : String(bkkNow.hour).padStart(2, '0');
  const selectedMinuteStr = parsed ? String(parsed.minute).padStart(2, '0') : String(bkkNow.minute).padStart(2, '0');

  for (let day = 1; day <= daysInCurrentMonth; day++) {
    const iso = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const dow = (firstDayOfMonth + day - 1) % 7;
    days.push({
      empty: false,
      day,
      iso,
      isToday: iso === bkkTodayIso,
      isSelected: iso === selectedDateIso,
      isSunday: dow === 0,
      isSaturday: dow === 6,
      key: iso
    });
  }

  const popoverContent = (
    <div
      ref={popoverRef}
      className={`thai-datepicker-popover thai-datetime-popover ${isMobileView ? 'mobile-sheet' : ''} ${openUpward ? 'open-upward' : ''}`}
      style={isMobileView ? undefined : popoverStyle}
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-label="เลือกวันและเวลาที่มีผล (เวลาไทย 24 ชั่วโมง)"
    >
      {isMobileView && (
        <div className="thai-datepicker-sheet-header">
          <span className="thai-datepicker-sheet-title">เลือกวัน–เวลาที่มีผล (เวลาไทย)</span>
          <button
            type="button"
            className="thai-datepicker-sheet-close"
            onClick={() => {
              setIsOpen(false);
              setPickerView('DAY_VIEW');
            }}
            aria-label="ปิด"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* TOP SECTION: Thai Buddhist Era Calendar */}
      {pickerView === 'DAY_VIEW' && (
        <>
          <div className="thai-datepicker-header">
            <button
              type="button"
              className="thai-datepicker-nav-btn"
              onClick={handlePrevMonth}
              title="เดือนก่อนหน้า"
              tabIndex={-1}
            >
              <ChevronLeft size={16} />
            </button>

            <div className="thai-datepicker-view-buttons">
              <button
                type="button"
                className="thai-datepicker-title-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setPickerView('MONTH_PICKER');
                }}
                title="คลิกเพื่อเลือกเดือน"
              >
                <span>{THAI_MONTHS_FULL[viewMonth]}</span>
                <ChevronDown size={13} className="thai-datepicker-title-caret" />
              </button>

              <button
                type="button"
                className="thai-datepicker-title-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  const be = toBuddhistYear(viewYear);
                  setYearPageStart(Math.floor((be - 4) / 12) * 12 + 4);
                  setPickerView('YEAR_PICKER');
                }}
                title="คลิกเพื่อเลือกปี พ.ศ."
              >
                <span>พ.ศ. {toBuddhistYear(viewYear)}</span>
                <ChevronDown size={13} className="thai-datepicker-title-caret" />
              </button>
            </div>

            <button
              type="button"
              className="thai-datepicker-nav-btn"
              onClick={handleNextMonth}
              title="เดือนถัดไป"
              tabIndex={-1}
            >
              <ChevronRight size={16} />
            </button>
          </div>

          <div className="thai-datepicker-weekdays">
            {THAI_WEEKDAYS_SHORT.map((wd, i) => (
              <div
                key={wd}
                className={`thai-datepicker-weekday ${i === 0 ? 'sunday' : ''} ${i === 6 ? 'saturday' : ''}`}
              >
                {wd}
              </div>
            ))}
          </div>

          <div className="thai-datepicker-days-grid">
            {days.map((item) => {
              if (item.empty) {
                return <div key={item.key} className="thai-datepicker-day-empty" />;
              }
              return (
                <button
                  key={item.key}
                  type="button"
                  className={[
                    'thai-datepicker-day-cell',
                    item.isSelected ? 'selected' : '',
                    item.isToday ? 'today' : '',
                    item.isSunday ? 'sunday' : '',
                    item.isSaturday ? 'saturday' : ''
                  ].filter(Boolean).join(' ')}
                  onClick={() => handleSelectDay(item.day)}
                >
                  {item.day}
                </button>
              );
            })}
          </div>
        </>
      )}

      {pickerView === 'MONTH_PICKER' && (
        <div className="thai-datepicker-grid-view">
          <div className="thai-datepicker-header">
            <button
              type="button"
              className="thai-datepicker-nav-btn"
              onClick={(e) => {
                e.stopPropagation();
                setViewYear(prev => prev - 1);
              }}
              tabIndex={-1}
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              className="thai-datepicker-picker-title clickable"
              onClick={() => setPickerView('YEAR_PICKER')}
            >
              <span>พ.ศ. {toBuddhistYear(viewYear)}</span>
            </button>
            <button
              type="button"
              className="thai-datepicker-nav-btn"
              onClick={(e) => {
                e.stopPropagation();
                setViewYear(prev => prev + 1);
              }}
              tabIndex={-1}
            >
              <ChevronRight size={16} />
            </button>
          </div>

          <div className="thai-datepicker-month-grid">
            {THAI_MONTHS_SHORT.map((mShort, idx) => (
              <button
                key={idx}
                type="button"
                className={`thai-datepicker-month-cell ${viewMonth === idx ? 'selected' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setViewMonth(idx);
                  setPickerView('DAY_VIEW');
                }}
              >
                <span className="thai-month-short">{mShort}</span>
                <span className="thai-month-full">{THAI_MONTHS_FULL[idx]}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {pickerView === 'YEAR_PICKER' && (
        <div className="thai-datepicker-grid-view">
          <div className="thai-datepicker-header">
            <button
              type="button"
              className="thai-datepicker-nav-btn"
              onClick={(e) => {
                e.stopPropagation();
                setYearPageStart(prev => prev - 12);
              }}
              tabIndex={-1}
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              className="thai-datepicker-picker-title clickable"
              onClick={() => setPickerView('DAY_VIEW')}
            >
              <span>พ.ศ. {yearPageStart} - {yearPageStart + 11}</span>
            </button>
            <button
              type="button"
              className="thai-datepicker-nav-btn"
              onClick={(e) => {
                e.stopPropagation();
                setYearPageStart(prev => prev + 12);
              }}
              tabIndex={-1}
            >
              <ChevronRight size={16} />
            </button>
          </div>

          <div className="thai-datepicker-year-grid">
            {Array.from({ length: 12 }, (_, i) => yearPageStart + i).map((beYear) => (
              <button
                key={beYear}
                type="button"
                className={`thai-datepicker-year-cell ${toBuddhistYear(viewYear) === beYear ? 'selected' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setViewYear(toGregorianYear(beYear));
                  setPickerView('DAY_VIEW');
                }}
              >
                <span className="thai-year-number">{beYear}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* BOTTOM SECTION: 24-Hour Selector inside the SAME panel */}
      <div className="thai-datetime-time-section">
        <div className="thai-datetime-time-header">
          <span className="thai-datetime-time-label">
            <Clock size={14} />
            เวลา (24 ชั่วโมง · เวลาไทย)
          </span>
          <span className="thai-datetime-time-preview">
            {selectedHourStr}:{selectedMinuteStr} น.
          </span>
        </div>

        <div className="thai-datetime-time-controls">
          <div className="thai-datetime-select-group">
            <label className="thai-datetime-select-caption" htmlFor={`${id || 'thai-dt'}-hour`}>ชั่วโมง</label>
            <select
              id={`${id || 'thai-dt'}-hour`}
              aria-label="ชั่วโมง (00–23)"
              className="thai-datetime-select"
              value={selectedHourStr}
              onChange={handleHourChange}
            >
              {HOURS_24.map((h) => (
                <option key={h} value={h}>{h}</option>
              ))}
            </select>
          </div>

          <span className="thai-datetime-colon" aria-hidden="true">:</span>

          <div className="thai-datetime-select-group">
            <label className="thai-datetime-select-caption" htmlFor={`${id || 'thai-dt'}-minute`}>นาที</label>
            <select
              id={`${id || 'thai-dt'}-minute`}
              aria-label="นาที (00–59)"
              className="thai-datetime-select"
              value={selectedMinuteStr}
              onChange={handleMinuteChange}
            >
              {MINUTES_60.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>

          <span className="thai-datetime-unit">น.</span>
        </div>
      </div>

      {/* Footer Actions */}
      <div className="thai-datepicker-footer thai-datetime-footer">
        <button
          type="button"
          className="thai-datepicker-footer-btn today"
          onClick={handleSelectNowBangkok}
        >
          วันนี้ / ตอนนี้
        </button>
        <button
          type="button"
          className="thai-datetime-done-btn"
          onClick={() => {
            if (!parsed) {
              const nowParts = getBangkokNowParts();
              emitDateTime(nowParts.dateIso, nowParts.hour, nowParts.minute);
            }
            setIsOpen(false);
            setPickerView('DAY_VIEW');
          }}
        >
          <Check size={14} />
          ตกลง
        </button>
      </div>
    </div>
  );

  return (
    <div
      className={`thai-datetime-container ${className} ${disabled ? 'disabled' : ''}`}
      ref={containerRef}
    >
      <button
        id={id}
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={`thai-datetime-trigger ${isOpen ? 'open' : ''} ${splitDisplay ? 'has-value' : ''}`}
        onClick={() => !disabled && setIsOpen((prev) => !prev)}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
      >
        <div className="thai-datetime-trigger-rows">
          <div className="thai-datetime-row date-row">
            <CalendarIcon size={14} className="thai-datetime-row-icon" />
            <span className={splitDisplay ? 'thai-datetime-value-date' : 'thai-datetime-placeholder'}>
              {splitDisplay ? splitDisplay.dateLabel : 'เลือกวันที่ (วว/ดด/พ.ศ.)'}
            </span>
          </div>
          <div className="thai-datetime-row time-row">
            <Clock size={14} className="thai-datetime-row-icon" />
            <span className={splitDisplay ? 'thai-datetime-value-time' : 'thai-datetime-placeholder'}>
              {splitDisplay ? splitDisplay.timeLabel : 'เลือกเวลา (24 ชม.)'}
            </span>
          </div>
        </div>
        <ChevronDown
          size={16}
          className={`thai-datetime-trigger-caret ${isOpen ? 'rotated' : ''}`}
        />
      </button>

      {isOpen && (
        isMobileView
          ? createPortal(
              <div
                className="thai-datepicker-mobile-backdrop"
                onClick={() => {
                  setIsOpen(false);
                  setPickerView('DAY_VIEW');
                }}
              >
                {popoverContent}
              </div>,
              document.body
            )
          : createPortal(popoverContent, document.body)
      )}
    </div>
  );
}
