/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { lazy, Suspense, useCallback, useMemo, useState, useEffect, useRef } from 'react';
import { attendanceWindowStart, getManilaDateString } from '../shared/localDate';
import { markDtrDay, mergeAttendanceMonth, mergeRecentAttendance } from './utils/hrAttendance';
import Sidebar from './components/Sidebar';
import Header from './components/Header';
import MobileBottomNav from './components/MobileBottomNav';
import NotificationCenter from './components/NotificationCenter';
import SmsCenter from './components/SmsCenter';
import { travelOrderCovers } from '../shared/travelStatus';
import { holidaysFor } from '../shared/phHolidays';
import { applyQueuedAttendance, countQueuedAttendance, queueAttendance, readQueuedAttendance, removeQueuedTimeOut, syncQueuedAttendance } from './utils/offlineAttendance';
import { timeoutSignal } from './utils/offlineTimeIn';
import { clearOfflineSession, readOfflineSession, saveOfflineSession } from './utils/offlineSession';
import { matchesAttendanceEmployee } from './utils/attendanceIdentity';
import { apiFetch, clearSessionToken, parseApiResponse, readSessionToken, storeSessionToken } from './utils/api';
import { uploadSignedForm } from './utils/signedForms';
import { subscribeToWebPush } from './utils/webPush';
import { employeeNotificationView } from './utils/notifications';
import { HR2_DESK_VIEWS, isHr2Notice, usesHr2Desk } from '../shared/hrSteps';

const DashboardView = lazy(() => import('./components/DashboardView'));
const AttendanceView = lazy(() => import('./components/AttendanceView'));
const RequestsView = lazy(() => import('./components/RequestsView'));
const AnnouncementsView = lazy(() => import('./components/AnnouncementsView'));
const CalendarView = lazy(() => import('./components/CalendarView'));
const ProfileView = lazy(() => import('./components/ProfileView'));
const SettingsView = lazy(() => import('./components/SettingsView'));
const HelpView = lazy(() => import('./components/HelpView'));
const DocumentsView = lazy(() => import('./components/DocumentsView'));
const OfficeDirectoryView = lazy(() => import('./components/OfficeDirectoryView'));
const SupervisorView = lazy(() => import('./components/SupervisorView'));
const HRAdminProfileView = lazy(() => import('./components/HRAdminProfileView'));
const HRAdminView = lazy(() => import('./components/HRAdminView'));
const LoginView = lazy(() => import('./components/LoginView'));
const PasswordResetView = lazy(() => import('./components/PasswordResetView'));

const fetch = apiFetch;
// Positions less precise than this are not sent while a shift is open: 30 m, so a weak GPS does
// not put the employee tens of meters from where they are on HR's map (as the server checks).
const MAX_TRACKING_ACCURACY_METERS = 30;

const belongsToEmployee = (item, account) => {
  const hasRecipient = item?.employeeId || item?.employeeEmail;
  return Boolean(hasRecipient && matchesAttendanceEmployee(item, account));
};

// Notices with no recipient and no role go to every employee (for example, a new
// announcement). HR/Admins and supervisors see their role's notices and their own.
const isForEveryEmployee = item => !item?.employeeId && !item?.employeeEmail && !item?.recipientRole;
const scopeNotificationsToAccount = (items, role, account) => {
  if (role === 'employee') return items.filter(item => isForEveryEmployee(item) || belongsToEmployee(item, account));
  if (role === 'hr_admin' || role === 'supervisor') return items.filter(item => item.recipientRole === role || belongsToEmployee(item, account));
  return items;
};

const scopeMessagesToAccount = (items, role, account) => {
  if (role === 'employee') return items.filter(item => belongsToEmployee(item, account));
  if (role === 'supervisor') return items.filter(item => item.recipientRole === 'supervisor');
  if (role === 'hr_admin') return items.filter(item => item.recipientRole === 'hr_admin');
  return items;
};

export default function App() {
  const [authToken, setAuthToken] = useState(() => readSessionToken());
  const [activeRole, setActiveRole] = useState(null);
  const isEmployeeMobileApp = new URLSearchParams(window.location.search).get('platform') === 'mobile'
    && new URLSearchParams(window.location.search).get('role') === 'employee';

  const [currentView, setCurrentView] = useState('dashboard');
  // Counts page picks, so picking the HR page already open starts it over (for example,
  // Attendance goes back to monitoring from DTR Records).
  const [viewVisit, setViewVisit] = useState(0);
  // What a notification's button opens on the next page ({ employeeId } or { requestId }),
  // for that one visit only.
  const [viewFocus, setViewFocus] = useState(null);
  const [activeModal, setActiveModal] = useState(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // State initializes empty and is loaded from MongoDB-backed API state only
  const [user, setUser] = useState(null);
  const [attendanceHistory, setAttendanceHistory] = useState([]);
  // HR/Admins load attendance from the start of the previous month. Earlier months are
  // loaded when HR asks (handleLoadAttendanceMonth) and kept when the recent ones reload.
  const [loadedAttendanceMonths, setLoadedAttendanceMonths] = useState([]);
  const loadedAttendanceMonthsRef = useRef(new Set());
  const [requests, setRequests] = useState([]);
  const [events, setEvents] = useState([]);
  // The holidays (national, Marinduque's, and HR's), which are not counted as leave days and have
  // no late or undertime. A town's holiday is a day off only for the offices in that town.
  const [holidays, setHolidays] = useState([]);
  // The office orders for overtime: all of them for HR, an employee's own for an employee.
  const [overtimeOrders, setOvertimeOrders] = useState([]);
  const [announcements, setAnnouncements] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [smsAlerts, setSmsAlerts] = useState([]);
  // Whether the server can send texts; HR only (undefined for everyone else).
  const [smsConfigured, setSmsConfigured] = useState(undefined);
  const [adminNotifications, setAdminNotifications] = useState([]);
  const [adminSmsAlerts, setAdminSmsAlerts] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [dtrSubmissions, setDtrSubmissions] = useState([]);
  const [dtrReports, setDtrReports] = useState([]);
  // An employee's own holidays: the national and province-wide ones, and their town's.
  const myHolidays = useMemo(() => (activeRole === 'employee' ? holidaysFor(holidays, user) : holidays), [activeRole, holidays, user]);
  // Attendance as the DTR reads it, which the pages show. What is saved stays as it came. A record
  // on a town's holiday is a holiday only for an employee working in that town.
  const dtrAttendance = useMemo(() => {
    const townHolidayDates = new Set(holidays.filter(holiday => holiday.place).map(holiday => holiday.date));
    return attendanceHistory.map(record => {
      if (!townHolidayDates.has(record.date)) return markDtrDay(record, { holidays, overtimeOrders, requests });
      const person = activeRole === 'employee' ? user : employees.find(employee => matchesAttendanceEmployee(record, employee)) || record;
      return markDtrDay(record, { holidays: holidaysFor(holidays, person), overtimeOrders, requests });
    });
  }, [attendanceHistory, holidays, overtimeOrders, requests, activeRole, user, employees]);
  // Supervisors get only how many employee accounts can log in, not the employee list.
  const [activeEmployeeCount, setActiveEmployeeCount] = useState(null);
  const [acknowledgedAnnouncements, setAcknowledgedAnnouncements] = useState([]);
  const [loading, setLoading] = useState(true);
  // The password reset email links to /?resetToken=..., opened while signed out.
  const [resetToken, setResetToken] = useState(() => new URLSearchParams(window.location.search).get('resetToken'));
  const [showResetPage, setShowResetPage] = useState(() => Boolean(new URLSearchParams(window.location.search).get('resetToken')));
  const [profileToast, setProfileToast] = useState('');
  const [isSmallViewport, setIsSmallViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );

  useEffect(() => {
    const handleResize = () => {
      setIsSmallViewport(window.innerWidth < 768);
    };

    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Time Ins and Time Outs still waiting on the phone stay on screen when the employee's
  // attendance is reloaded from the server, so the employee never looks timed out (or not
  // timed in) until they are sent.
  const showQueuedAttendance = useCallback(owner => {
    readQueuedAttendance({ employeeId: owner?.employeeId, email: owner?.email })
      .then(items => {
        if (items.length) setAttendanceHistory(previous => applyQueuedAttendance(previous, items));
      })
      .catch(() => {});
  }, []);

  const applySyncedRecord = useCallback((action, record) => {
    setAttendanceHistory(previous => {
      if (action === 'clock-out') {
        return previous.map(item => item.id === record.id || (item.employeeId === record.employeeId && !item.timeOut && item.date === record.date) ? record : item);
      }
      // The Time In shown while it was saved on the phone is replaced by the saved one.
      const shownOffline = item => String(item.id).startsWith('offline-att-')
        && item.employeeId === record.employeeId && item.date === record.date;
      return [record, ...previous.filter(item => !shownOffline(item) && item.id !== record.id)];
    });
    // A Time Out still waiting behind this Time In stays on screen.
    if (action === 'clock-in') showQueuedAttendance({ employeeId: record.employeeId, email: record.employeeEmail });
  }, [showQueuedAttendance]);

  // Sends the owner's attendance records saved on this device. A sync already running is
  // reused, so the timer and the Settings "Sync now" button never send a record twice.
  const offlineSyncRef = useRef(null);
  // A Time In or Time Out saved on the phone that the server refused is taken off the screen,
  // and the employee is told why, since they believed it was saved. After a refused Time Out
  // the shift shows as still open, as it is on the server.
  const handleRefusedOfflineRecord = useCallback((payload, error) => {
    const { employeeId, date } = payload?.record || {};
    if (payload?.action === 'clock-in') {
      setAttendanceHistory(previous => previous.filter(item => !(
        String(item.id).startsWith('offline-att-') && item.employeeId === employeeId && item.date === date
      )));
      window.alert(`Your Time In saved offline on ${date || 'this phone'} was not accepted: ${error || 'the server refused it.'}`);
    } else if (payload?.action === 'clock-out') {
      setAttendanceHistory(previous => removeQueuedTimeOut(previous, payload.record));
      window.alert(`Your Time Out saved offline on ${date || 'this phone'} was not accepted: ${error || 'the server refused it.'} Time out again at your assigned area, or ask HR to enter your Time Out in DTR Records.`);
    }
  }, []);
  const syncOfflineAttendance = useCallback(owner => {
    if (!offlineSyncRef.current) {
      offlineSyncRef.current = syncQueuedAttendance(applySyncedRecord, owner, handleRefusedOfflineRecord).finally(() => {
        offlineSyncRef.current = null;
      });
    }
    return offlineSyncRef.current;
  }, [applySyncedRecord, handleRefusedOfflineRecord]);

  useEffect(() => {
    // Only sync while someone is signed in, and only their own queued records, so a
    // queued Time Out is never rejected (and dropped) for lack of a session or sent
    // under another person's account.
    if (!authToken || (!user?.employeeId && !user?.email)) return undefined;
    const owner = { employeeId: user.employeeId, email: user.email };
    const syncNow = () => {
      syncOfflineAttendance(owner).catch(error => {
        console.warn('Offline attendance sync unavailable:', error);
      });
    };

    window.addEventListener('online', syncNow);
    syncNow();
    const syncId = window.setInterval(syncNow, 15000);
    return () => {
      window.removeEventListener('online', syncNow);
      window.clearInterval(syncId);
    };
  }, [authToken, user?.employeeId, user?.email, syncOfflineAttendance]);

  useEffect(() => {
    if (!profileToast) return;

    const timeoutId = window.setTimeout(() => {
      setProfileToast('');
    }, 3000);

    return () => window.clearTimeout(timeoutId);
  }, [profileToast]);

  // Load persistent database dataset from Real Express Server on launch. When the app was
  // opened without internet, it loads again once the connection is back.
  const [stateLoadAttempt, setStateLoadAttempt] = useState(0);
  // Loads everything again in the background (for example, after an employee's earlier records
  // moved to their new name or Employee ID on the server).
  const reloadAppData = useCallback(() => setStateLoadAttempt(attempt => attempt + 1), []);
  useEffect(() => {
    if (!authToken || !activeRole) {
      setLoading(false);
      return undefined;
    }

    let isCurrentSession = true;
    let retryId = null;
    const loadAgain = () => setStateLoadAttempt(attempt => attempt + 1);
    apiFetch('/api/state')
      .then(res => {
        if (!res.ok) throw new Error('API server unreachable');
        return res.json();
      })
      .then(data => {
        if (isCurrentSession && data) {
          if (data.user) setUser(data.user);
          if (data.attendanceHistory) {
            setAttendanceHistory(data.attendanceHistory);
            loadedAttendanceMonthsRef.current = new Set();
            setLoadedAttendanceMonths([]);
            if (activeRole === 'employee') showQueuedAttendance(data.user || userRef.current);
          }
          if (data.requests) setRequests(data.requests);
          if (data.events) setEvents(data.events);
          if (Array.isArray(data.holidays)) setHolidays(data.holidays);
          if (Array.isArray(data.overtimeOrders)) setOvertimeOrders(data.overtimeOrders);
          if (data.announcements) setAnnouncements(data.announcements);
          if (data.notifications) {
            setNotifications(data.notifications);
            // HR's bell shows the saved notifications addressed to HR, not only ones from this session.
            if (activeRole === 'hr_admin') setAdminNotifications(scopeNotificationsToAccount(data.notifications, 'hr_admin', data.user));
          }
          if (data.smsAlerts) setSmsAlerts(data.smsAlerts);
          setSmsConfigured(typeof data.smsConfigured === 'boolean' ? data.smsConfigured : undefined);
          if (data.adminNotifications) setAdminNotifications(data.adminNotifications);
          if (data.adminSmsAlerts) setAdminSmsAlerts(data.adminSmsAlerts);
          if (data.acknowledged) setAcknowledgedAnnouncements(data.acknowledged);
          setActiveEmployeeCount(Number.isFinite(data.activeEmployeeCount) ? data.activeEmployeeCount : null);
        }
        if (isCurrentSession) setLoading(false);
      })
      .catch(err => {
        if (isCurrentSession) {
          console.error('Failed to load backend state:', err);
          setLoading(false);
          if (err instanceof TypeError) {
            window.addEventListener('online', loadAgain);
            retryId = window.setTimeout(loadAgain, 30000);
          }
        }
      });

    apiFetch('/api/requests')
      .then(res => {
        if (!res.ok) throw new Error('Requests API unavailable');
        return res.json();
      })
      .then(data => {
        if (!isCurrentSession) return;
        if (Array.isArray(data)) {
          setRequests(data);
        } else if (Array.isArray(data?.requests)) {
          setRequests(data.requests);
        }
      })
      .catch(err => {
        if (isCurrentSession) console.error('Failed to load request history:', err);
      });

    if (activeRole === 'hr_admin') {
      apiFetch('/api/employees')
        .then(async response => {
          const data = await response.json();
          if (!response.ok) {
            throw new Error(data?.error || `Employee records request failed (HTTP ${response.status}).`);
          }
          return data;
        })
        .then(data => {
          if (isCurrentSession) setEmployees(Array.isArray(data?.users) ? data.users : []);
        })
        .catch(err => {
          if (isCurrentSession) console.error('Failed to load registered employees:', err);
        });
    } else {
      setEmployees([]);
    }

    return () => {
      isCurrentSession = false;
      window.removeEventListener('online', loadAgain);
      window.clearTimeout(retryId);
    };
  }, [authToken, activeRole, stateLoadAttempt, showQueuedAttendance]);

  // The phone app keeps a copy of the employee's profile and recent attendance, so it can
  // open without internet (see the session restore below).
  useEffect(() => {
    if (isEmployeeMobileApp && authToken && activeRole === 'employee' && user) {
      saveOfflineSession(user, attendanceHistory.filter(record => matchesAttendanceEmployee(record, user)));
    }
  }, [isEmployeeMobileApp, authToken, activeRole, user, attendanceHistory]);

  // Every 15 seconds while the app is on screen, and right away when the person comes back
  // to it, the app asks the server which lists changed and downloads only those. New
  // announcements, events, notifications, requests (and the leave credits a decision
  // changes), and, for HR, Time Ins and Time Outs show up within seconds without a refresh.
  const userRef = useRef(user);
  userRef.current = user;
  useEffect(() => {
    if (!authToken || !activeRole) return undefined;

    let isCurrentSession = true;
    let checking = false;
    let lastStamps = null;
    const readJson = path => apiFetch(path).then(res => {
      if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`);
      return res.json();
    });
    const reloaders = {
      announcements: async () => {
        const list = await readJson('/api/announcements');
        if (isCurrentSession && Array.isArray(list)) setAnnouncements(list);
      },
      events: async () => {
        const list = await readJson('/api/events');
        if (isCurrentSession && Array.isArray(list)) setEvents(list);
      },
      notifications: async () => {
        const list = await readJson('/api/notifications');
        if (!isCurrentSession || !Array.isArray(list)) return;
        if (activeRole === 'hr_admin') {
          setAdminNotifications(scopeNotificationsToAccount(list, 'hr_admin', userRef.current));
        } else {
          setNotifications(list);
        }
      },
      requests: async () => {
        const [list, profile] = await Promise.all([
          readJson('/api/requests'),
          activeRole === 'employee' ? readJson('/api/profile') : null
        ]);
        if (!isCurrentSession) return;
        if (Array.isArray(list)) setRequests(list);
        if (profile?.user) setUser(profile.user);
      },
      attendance: async () => {
        const list = await readJson('/api/dtr/logs');
        if (!isCurrentSession || !Array.isArray(list)) return;
        setAttendanceHistory(previous => (activeRole === 'hr_admin'
          ? mergeRecentAttendance(previous, list, loadedAttendanceMonthsRef.current, attendanceWindowStart())
          : list));
        if (activeRole === 'employee') showQueuedAttendance(userRef.current);
      },
      // For HR, the whole SMS log; for an employee, the texts sent to them.
      sms: async () => {
        const list = await readJson('/api/sms');
        if (isCurrentSession && Array.isArray(list)) setSmsAlerts(list);
      }
    };

    const checkForUpdates = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const { stamps } = await readJson('/api/updates');
        if (!isCurrentSession || !stamps) return;
        // The first answer is the starting point: the lists were just loaded with the app.
        const previous = lastStamps;
        const changed = previous
          ? Object.keys(reloaders).filter(key => stamps[key] !== undefined && stamps[key] !== previous[key])
          : [];
        const reloaded = await Promise.all(changed.map(key => reloaders[key]().then(() => true, error => {
          console.warn(`Unable to reload ${key}:`, error);
          return false;
        })));
        // A list that failed to reload keeps its old fingerprint, so it is tried again.
        lastStamps = { ...stamps };
        changed.forEach((key, index) => { if (!reloaded[index]) lastStamps[key] = previous[key]; });
      } catch (error) {
        console.warn('Unable to check for updates:', error);
      } finally {
        checking = false;
      }
    };

    void checkForUpdates();
    const checkId = window.setInterval(checkForUpdates, 15000);
    document.addEventListener('visibilitychange', checkForUpdates);
    return () => {
      isCurrentSession = false;
      window.clearInterval(checkId);
      document.removeEventListener('visibilitychange', checkForUpdates);
    };
  }, [authToken, activeRole, showQueuedAttendance]);

  // While an employee's shift is open, their position is sent right away, every minute,
  // and whenever they come back to the app, from any page, so HR's Live GPS Map shows
  // where they are now. Browsers do not share location while the app is closed.
  const latestOwnRecord = activeRole === 'employee' && user
    ? attendanceHistory.find(record => matchesAttendanceEmployee(record, user))
    : null;
  const openShiftId = latestOwnRecord?.timeIn && !latestOwnRecord.timeOut
    ? latestOwnRecord.id || `${latestOwnRecord.date}-${latestOwnRecord.timeIn}`
    : null;
  useEffect(() => {
    if (!openShiftId || !navigator.geolocation) return undefined;

    let stopped = false;
    const sendPosition = () => {
      if (stopped || document.hidden) return;
      navigator.geolocation.getCurrentPosition(position => {
        // A laptop or desktop browser only estimates its location from the internet
        // connection (often kilometres off), so only phone-grade fixes are sent.
        if (stopped || !(position.coords.accuracy <= MAX_TRACKING_ACCURACY_METERS)) return;
        apiFetch('/api/dtr/action?action=location-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            latitude: Number(position.coords.latitude.toFixed(6)),
            longitude: Number(position.coords.longitude.toFixed(6)),
            accuracy: position.coords.accuracy || 0
          })
        })
          .then(response => {
            // The server has no open shift for this employee any more.
            if (response.status === 404) stopped = true;
          })
          .catch(error => console.warn('Location tracking error:', error));
      }, () => {}, { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 });
    };

    sendPosition();
    const trackingId = window.setInterval(sendPosition, 60000);
    document.addEventListener('visibilitychange', sendPosition);
    return () => {
      stopped = true;
      window.clearInterval(trackingId);
      document.removeEventListener('visibilitychange', sendPosition);
    };
  }, [openShiftId]);

  const normalizeRole = (role) => role?.toString().trim().toLowerCase() || 'employee';

  const roleAllowedViews = {
    employee: ['dashboard', 'attendance', 'requests', 'announcements', 'documents', 'office_directory', 'calendar', 'profile', 'settings', 'help'],
    supervisor: ['supervisor', 'announcements', 'calendar', 'profile', 'notifications'],
    hr_admin: ['hr_dashboard', 'hr_dtr', 'dtr_records', 'hr_employees', 'hr_leave_records', 'hr_records', 'hr_announcements', 'hr_directory', 'calendar', 'hr_profile', 'notifications', 'sms_log'],
    // HR 2's desk: only pre-approval and leave credits (shared/hrSteps.js).
    hr_2: HR2_DESK_VIEWS
  };
  // Shared links (such as the profile picture in the header) open HR's own version.
  const roleViewAliases = {
    hr_admin: { dashboard: 'hr_dashboard', profile: 'hr_profile', announcements: 'hr_announcements' },
    hr_2: { dashboard: HR2_DESK_VIEWS[0], hr_dashboard: HR2_DESK_VIEWS[0], profile: 'hr_profile' }
  };
  // The desk an account works at: its role's, except HR 2, who has a desk of its own.
  const deskOf = (role, account) => (role === 'hr_admin' && usesHr2Desk(account) ? 'hr_2' : role);

  const handleViewChange = (view) => {
    const normalizedRole = deskOf(normalizeRole(activeRole), userRef.current);
    const allowedViews = roleAllowedViews[normalizedRole] || roleAllowedViews.employee;
    const targetView = roleViewAliases[normalizedRole]?.[view] || view;
    setViewVisit(visit => visit + 1);
    if (allowedViews.includes(targetView)) {
      setCurrentView(targetView);
      return;
    }
    if (normalizedRole === 'hr_2') {
      setCurrentView(HR2_DESK_VIEWS[0]);
    } else if (normalizedRole === 'hr_admin') {
      setCurrentView('hr_dashboard');
    } else if (normalizedRole === 'supervisor') {
      setCurrentView('supervisor');
    } else {
      setCurrentView('dashboard');
    }
  };

  const homeViewFor = (role, account) => {
    const desk = deskOf(role, account);
    return desk === 'supervisor' ? 'supervisor' : desk === 'hr_2' ? HR2_DESK_VIEWS[0] : desk === 'hr_admin' ? 'hr_dashboard' : 'dashboard';
  };

  // `remember` keeps the session after the browser is closed ("Remember me"); the WorkMate
  // phone app always does.
  const handleLogin = (roleType, profile, token, { remember = false } = {}) => {
    const normalizedRole = normalizeRole(roleType);
    if (isEmployeeMobileApp && normalizedRole !== 'employee') {
      return;
    }
    setActiveRole(normalizedRole);
    setUser(profile);
    if (token) {
      storeSessionToken(token, isEmployeeMobileApp || remember);
      setAuthToken(token);
    }

    // Sync login profile back to modern backend server
    apiFetch('/api/user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profile)
    });

    subscribeToWebPush();
    setCurrentView(homeViewFor(normalizedRole, profile));
  };

  // After a refresh or reopening the app, a session that is still valid (sessions last 8
  // hours) signs the person back in instead of showing the login page.
  const [restoringSession, setRestoringSession] = useState(() => Boolean(authToken));
  useEffect(() => {
    if (!authToken) {
      setRestoringSession(false);
      return undefined;
    }
    let cancelled = false;
    apiFetch('/api/profile')
      .then(async response => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.user) throw new Error('The saved session has ended.');
        const role = normalizeRole(data.user.accessLevel);
        if (isEmployeeMobileApp && role !== 'employee') throw new Error('Only employee accounts can use the mobile app.');
        if (cancelled) return;
        setUser(data.user);
        setActiveRole(role);
        setCurrentView(homeViewFor(role, data.user));
        subscribeToWebPush();
      })
      .catch(error => {
        if (cancelled) return;
        // Without internet, the phone app opens with the copy it saved, so the employee can
        // still record attendance. The session is checked again once the app is online.
        const saved = isEmployeeMobileApp && error instanceof TypeError ? readOfflineSession() : null;
        if (saved) {
          setUser(saved.user);
          setAttendanceHistory(saved.attendance);
          setActiveRole('employee');
          setCurrentView(homeViewFor('employee'));
          return;
        }
        clearOfflineSession();
        clearSessionToken();
        setAuthToken('');
      })
      .finally(() => {
        if (!cancelled) setRestoringSession(false);
      });
    return () => {
      cancelled = true;
    };
    // Only once, when the app opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Clears the signed-in user's data so the next person on a shared device never sees it.
  const clearSessionData = () => {
    clearOfflineSession();
    setAuthToken('');
    setActiveRole(null);
    setUser(null);
    setAttendanceHistory([]);
    setRequests([]);
    setEvents([]);
    setHolidays([]);
    setOvertimeOrders([]);
    setAnnouncements([]);
    setNotifications([]);
    setSmsAlerts([]);
    setSmsConfigured(undefined);
    setAdminNotifications([]);
    setAdminSmsAlerts([]);
    setEmployees([]);
    setAcknowledgedAnnouncements([]);
    setDtrSubmissions([]);
    setViewFocus(null);
    setCurrentView('dashboard');
    setSidebarOpen(false);
  };

  const handleLogout = () => {
    clearSessionToken();
    clearSessionData();
  };

  useEffect(() => {
    const handleExpiredSession = () => {
      clearSessionData();
    };
    window.addEventListener('dilg:auth-expired', handleExpiredSession);
    return () => window.removeEventListener('dilg:auth-expired', handleExpiredSession);
  }, []);

  const pushSystemNotification = (notification, { admin = false, employee = false } = {}) => {
    const payload = {
      title: notification.title || 'System Update',
      message: notification.message || '',
      time: notification.time || 'Just now',
      type: notification.type || 'system',
      recipientRole: notification.recipientRole || (admin ? 'hr_admin' : ''),
      employeeId: notification.employeeId || (employee && activeRole !== 'hr_admin' && activeRole !== 'supervisor' ? user?.employeeId || '' : ''),
      employeeEmail: notification.employeeEmail || (employee && activeRole !== 'hr_admin' && activeRole !== 'supervisor' ? user?.email || '' : ''),
      // A button on the notification that opens what it is about.
      ...(notification.action ? { action: notification.action, targetId: notification.targetId } : {})
    };

    return fetch('/api/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
      .then(res => res.json())
      .then(data => {
        if (!data.success || !data.notification) return null;

        if (admin) {
          setAdminNotifications(prev => [data.notification, ...prev]);
        }
        if (employee) {
          setNotifications(prev => [data.notification, ...prev]);
        }

        if (activeRole === 'hr_admin' && !admin && !notification.recipientRole) {
          setAdminNotifications(prev => [data.notification, ...prev]);
        }
        if (activeRole !== 'hr_admin' && !employee && !notification.recipientRole) {
          setNotifications(prev => [data.notification, ...prev]);
        }

        return data.notification;
      });
  };

  const handleAdminNotification = (notification) => {
    return pushSystemNotification(notification, { admin: true, employee: false });
  };

  const handleSubmitBiometricEnrollment = async enrollment => {
    // The server checks the ID's type, number, and whether its back is needed.
    if (!enrollment?.selfieImage?.startsWith('data:image/')
      || !enrollment?.dilgIdImage?.startsWith('data:image/')) {
      throw new Error('Upload your ID and capture an enrollment selfie before submitting.');
    }
    const response = await apiFetch('/api/face-enrollment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(enrollment)
    });
    const data = await parseApiResponse(response, 'Biometric enrollment');
    if (!response.ok || !data.success) throw new Error(data?.error || 'Biometric enrollment submission failed.');
    setUser(previous => ({ ...previous, ...data.enrollment }));
    if (data.notificationWarning) console.error(data.notificationWarning);
    return data;
  };

  const handleRefreshBiometricStatus = useCallback(async () => {
    const response = await apiFetch('/api/face-enrollment?action=status', { cache: 'no-store' });
    const data = await parseApiResponse(response, 'Biometric enrollment status');
    if (!response.ok || !data.success) {
      throw new Error(data?.error || 'Unable to refresh biometric enrollment status.');
    }
    setUser(previous => ({ ...previous, ...data.enrollment }));
    return data.enrollment;
  }, []);

  // Sends a text HR typed to one person. The log reloads either way, since a text that
  // fails is saved as Failed with the reason.
  const handleSendSms = async ({ recipient, message, employeeId = '', employeeEmail = '' }) => {
    const response = await fetch('/api/sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient, message, employeeId, employeeEmail })
    });
    const data = await response.json().catch(() => ({}));
    const list = await fetch('/api/sms').then(res => (res.ok ? res.json() : null)).catch(() => null);
    if (Array.isArray(list)) setSmsAlerts(list);
    if (!response.ok || !data.success) throw new Error(data?.error || 'The text could not be sent.');
  };

  // Sends a text that was not delivered again. The log reloads either way, since a resend
  // that fails is saved as a new Failed text.
  const handleResendSms = async id => {
    const response = await fetch('/api/sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resendOf: id })
    });
    const data = await response.json().catch(() => ({}));
    const list = await fetch('/api/sms').then(res => (res.ok ? res.json() : null)).catch(() => null);
    if (Array.isArray(list)) setSmsAlerts(list);
    if (!response.ok || !data.success) throw new Error(data?.error || 'The text could not be sent again.');
  };

  // A message the employee types to HR in their SMS screen. Their texts reload either way.
  const handleEmployeeSmsReply = async message => {
    const response = await fetch('/api/sms/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message })
    });
    const data = await response.json().catch(() => ({}));
    const list = await fetch('/api/sms').then(res => (res.ok ? res.json() : null)).catch(() => null);
    if (Array.isArray(list)) setSmsAlerts(list);
    if (!response.ok || !data.success) throw new Error(data?.error || 'Your message could not be sent.');
  };

  // A Time Out saved offline keeps the time it was made (for one the phone signed, the time it
  // signed); online ones use the server clock.
  const markRecordedOffline = payload => ({ ...payload, record: { ...payload.record, recordedOfflineAt: payload.record.recordedOfflineAt || new Date().toISOString() } });

  // A Time In can be saved on the phone only when the phone signed it with its fingerprint
  // key (an offline Time In); any other Time In needs the server to check the fingerprint.
  // A Lunch Out or Lunch In is never saved on the phone: it needs internet.
  const canSaveOnPhone = payload => payload.action === 'clock-out' || (payload.action === 'clock-in' && Boolean(payload.record?.offlineTimeIn));
  const PUNCH_SEND_TIMEOUT_MS = 20000;
  const punchNames = { 'clock-in': 'Time In', 'lunch-out': 'Lunch Out', 'lunch-in': 'Lunch In', 'clock-out': 'Time Out' };

  const submitAttendance = async (payload, optimisticRecord) => {
    const saveOnPhone = async (details = {}) => {
      await queueAttendance({ payload: markRecordedOffline(payload) });
      if (optimisticRecord) {
        // A Time Out shows as saved on this phone and not sent yet until it is synced.
        setAttendanceHistory(previous => payload.action === 'clock-out'
          ? previous.map(item => item.employeeId === optimisticRecord.employeeId && !item.timeOut ? { ...optimisticRecord, timeOutNotSent: true } : item)
          : [optimisticRecord, ...previous]);
      }
      return { queued: true, record: optimisticRecord, ...details };
    };

    if (!navigator.onLine) {
      if (!canSaveOnPhone(payload)) {
        throw new Error(`An internet connection is required to verify your fingerprint and submit ${punchNames[payload.action] || 'attendance'}. Reconnect and try again.`);
      }
      return saveOnPhone();
    }

    // A Time Out made while a Time In is still waiting on the phone goes after it, since the
    // server cannot close a shift it has not received yet. Both are sent right away.
    const owner = { employeeId: user?.employeeId, email: user?.email };
    if (payload.action === 'clock-out' && await countQueuedAttendance(owner).catch(() => 0) > 0) {
      const saved = await saveOnPhone({ afterQueuedTimeIn: true });
      // A sync already running read the queue before this Time Out was added, so another
      // one follows it.
      syncOfflineAttendance(owner).catch(() => {}).finally(() => syncOfflineAttendance(owner).catch(() => {}));
      return saved;
    }

    try {
      const response = await fetch('/api/attendance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The phone's clock when it sent this, so the server can tell how far off it is.
        body: JSON.stringify({ ...payload, sentAt: new Date().toISOString() }),
        // On a phone that shows a connection but has no working internet (a weak signal, or
        // Wi-Fi or data without internet), a Time In or Time Out that can be saved on the phone
        // is saved there after a while instead of leaving the screen waiting.
        signal: canSaveOnPhone(payload) ? timeoutSignal(PUNCH_SEND_TIMEOUT_MS) : undefined
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        const error = new Error(data?.error || 'Unable to save attendance.');
        error.isAttendanceValidationError = response.status >= 400 && response.status < 500;
        throw error;
      }
      return data;
    } catch (error) {
      if (error?.isAttendanceValidationError) {
        throw error;
      }
      if (!canSaveOnPhone(payload)) throw error;
      return saveOnPhone({ error });
    }
  };

  const getCurrentCoordinates = () => new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('GPS is not available in this browser.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      position => resolve({
        latitude: Number(position.coords.latitude.toFixed(6)),
        longitude: Number(position.coords.longitude.toFixed(6)),
        gpsAccuracy: Number(position.coords.accuracy || 0)
      }),
      error => reject(error),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  });

  const handleToggleSidebar = () => {
    setSidebarOpen((prev) => !prev);
  };

  // Returns true once the server has saved the profile.
  const handleUpdateUser = async (updated) => {
    const mergedUser = {
      ...user,
      ...updated
    };

    setUser(mergedUser);

    try {
      const response = await fetch('/api/user', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...mergedUser,
          lookupEmail: user?.email || mergedUser.email
        })
      });
      const data = await response.json();
      if (!response.ok || !data.success || !data.user) {
        throw new Error(data?.error || 'MongoDB save failed.');
      }
      setUser(data.user);
      // A new name: the server moved the person's earlier records to it, so they load again.
      if (String(data.user.name || '').trim() !== String(user?.name || '').trim()) reloadAppData();
      if (data.recordsWarning) window.alert(data.recordsWarning);
      return true;
    } catch (error) {
      console.error('User update failed:', error);
      setUser(user);
      window.alert(`Unable to save changes to MongoDB: ${error.message}`);
      return false;
    }
  };

  // Clock in handle
  const handleTimeIn = (
    municipality,
    barangay,
    task,
    gpsStatus,
    lat,
    lon,
    selfieUrl,
    fingerprintVerified,
    fingerprintProof,
    employeeName,
    employeeRole,
    employeeOffice,
    employeeId,
    assignedLatitude,
    assignedLongitude,
    distanceToAssignment,
    assignmentMatch,
    employeeEmail,
    assignmentSite = null,
    gpsAccuracy = null,
    // The phone's signed record of a Time In made without internet (utils/offlineTimeIn.js).
    offlineTimeIn = null
  ) => {
    const today = getManilaDateString();
    const timeString = new Date().toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });

    const newRecord = {
      date: today,
      timeIn: timeString,
      timeOut: null,
      location: municipality,
      dutyType: assignmentSite?.mode || 'field',
      gpsStatus,
      latitude: lat,
      longitude: lon,
      gpsAccuracy: Number(gpsAccuracy),
      assignedLatitude: assignedLatitude || null,
      assignedLongitude: assignedLongitude || null,
      distanceToAssignmentMeters: distanceToAssignment,
      assignmentMatch: assignmentMatch ?? false,
      assignmentSite,
      selfieLatitude: lat,
      selfieLongitude: lon,
      status: 'Present',
      workAssignment: {
        assignmentRole: assignmentSite?.mode || 'field',
        location: assignmentSite?.mode === 'office'
          ? assignmentSite?.officeId || municipality
          : assignmentSite?.mode === 'wfh'
            ? [assignmentSite?.street, assignmentSite?.landmark, assignmentSite?.barangay, assignmentSite?.municipality].filter(Boolean).join(', ')
            : municipality,
        municipality: assignmentSite?.municipality || municipality || '',
        barangayLgu: assignmentSite?.barangay || barangay || '',
        officeId: assignmentSite?.officeId || '',
        street: assignmentSite?.street || '',
        landmark: assignmentSite?.landmark || '',
        task
      },
      selfieUrl,
      fingerprintVerified,
      fingerprintProof,
      fingerprintHash: user?.fingerprintHash || '',
      faceVerified: false,
      faceMatchConfidence: 0,
      faceVerificationProvider: 'local-face-api-v1',
      faceVerifiedAt: null,
      faceLivenessVerified: false,
      faceLivenessConfidence: 0,
      faceLivenessProvider: 'not-used',
      deviceId: '',
      employeeName: user?.name || employeeName || 'Employee',
      employeeRole: user?.role || employeeRole || 'Employee',
      employeeOffice: user?.office || employeeOffice || 'Office',
      employeeId: user?.employeeId || user?.email || employeeId || null,
      employeeEmail: user?.email || employeeEmail || null,
      ...(offlineTimeIn ? { offlineTimeIn } : {})
    };

    // Resolves with what was saved ({ record, queued }), which the attendance page shows like
    // a biometric terminal, or with null when it was not saved (the reason is shown here).
    return submitAttendance({ action: 'clock-in', record: newRecord }, { ...newRecord, id: `offline-att-${Date.now()}` })
      .then((data) => {
        if (data.record) {
          if (!data.queued) setAttendanceHistory(prev => [data.record, ...prev]);
          // Saved on this phone: the attendance page says it will be sent when online.
          if (data.queued) return data;

          // Create system notification
          const newNotif = {
            title: 'Clock-In Success',
            message: `Time In registered at ${data.record.timeIn || timeString} at ${municipality}.`,
            time: 'Just now',
            type: 'attendance',
            employeeId: user?.employeeId || '',
            employeeEmail: user?.email || ''
          };
          fetch('/api/notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(newNotif)
          })
            .then(res => res.json())
            .then(notifData => {
              if (notifData.success) {
                setNotifications(prev => [notifData.notification, ...prev]);
              }
            });

          // The server sends the SMS confirmation and returns it when one was sent.
          if (data.sms) setSmsAlerts(prev => [data.sms, ...prev]);
        }
        return data;
      })
      .catch(error => {
        window.alert(`Unable to record Time In: ${error.message}`);
        return null;
      });
  };

  // Lunch Out or Lunch In (`action`: 'lunch-out' or 'lunch-in'), made online with the GPS, the
  // `selfie`, and the server's fingerprint check (`fingerprintProof`) in `punch`. Resolves
  // once it is saved, or rejects with why it was not.
  const handleLunch = async (action, punch) => {
    const data = await submitAttendance({
      action,
      record: {
        date: getManilaDateString(),
        employeeId: user?.employeeId || user?.email,
        employeeEmail: user?.email || null,
        latitude: punch.latitude,
        longitude: punch.longitude,
        gpsAccuracy: punch.gpsAccuracy,
        selfieUrl: punch.selfie,
        fingerprintProof: punch.fingerprintProof || ''
      }
    });
    if (data.record) {
      setAttendanceHistory(previous => previous.map(record => (record.id === data.record.id ? data.record : record)));
    }
    return data.record;
  };

  // Clock out handle. `providedGps` also carries the Time Out `selfie` and the fingerprint: a
  // server check (`fingerprintProof`), or without internet the phone app's signature
  // (`offlineTimeOut`, see utils/offlineTimeIn.js).
  const handleTimeOut = async (providedGps = {}) => {
    const timeString = new Date().toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });

    let gps = providedGps;
    if (!gps.latitude || !gps.longitude) {
      try {
        gps = await getCurrentCoordinates();
      } catch (error) {
        console.warn('Clock-out GPS capture unavailable:', error);
      }
    }

    const today = getManilaDateString();
    const employeeId = user?.employeeId?.toString().toLowerCase();
    const employeeEmail = user?.email?.toString().toLowerCase();
    const activeRecord = attendanceHistory.find(record => (
      record.date === today
      && !record.timeOut
      && (
        (employeeId && record.employeeId?.toString().toLowerCase() === employeeId)
        || (employeeEmail && record.employeeEmail?.toString().toLowerCase() === employeeEmail)
      )
    ));
    const clockOutRecord = {
      date: getManilaDateString(),
      timeOut: timeString,
      employeeId: user?.employeeId || user?.email,
      employeeEmail: user?.email || null,
      timeOutLatitude: gps.latitude || null,
      timeOutLongitude: gps.longitude || null,
      timeOutGpsAccuracy: gps.gpsAccuracy || null,
      selfieUrl: activeRecord?.selfieUrl || null,
      timeOutSelfieUrl: providedGps.selfie || null
    };
    // The fingerprint goes to the server only, not into the record shown on screen. A Time Out
    // the phone signed without internet keeps the time it was signed.
    const fingerprint = providedGps.offlineTimeOut
      ? { offlineTimeOut: providedGps.offlineTimeOut, recordedOfflineAt: providedGps.offlineTimeOut.recordedAt }
      : { fingerprintProof: providedGps.fingerprintProof || '' };

    // Resolves with what was saved ({ record, queued, afterQueuedTimeIn }), which the attendance
    // page shows like a biometric terminal (with the offline notes), or with null when it was not
    // saved (the reason is shown here).
    return submitAttendance({ action: 'clock-out', record: { ...clockOutRecord, ...fingerprint } }, {
      ...activeRecord,
      ...clockOutRecord,
      id: activeRecord?.id || `offline-att-${Date.now()}`
    }).then(data => {
        if (data.record) {
          if (!data.queued) {
            setAttendanceHistory(prev => prev.map(record => record.id === data.record.id || (record.employeeId === data.record.employeeId && !record.timeOut && record.date === data.record.date) ? data.record : record));
          }

          // Create notification
          const newNotif = {
            title: 'Clock-Out Recorded',
            message: `Clock Out registered at ${data.record.timeOut || timeString}. Have a safe commute home.`,
            time: 'Just now',
            type: 'attendance',
            employeeId: user?.employeeId || '',
            employeeEmail: user?.email || ''
          };

          fetch('/api/notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(newNotif)
          })
            .then(res => res.json())
            .then(notifData => {
              if (notifData.success) {
                setNotifications(prev => [notifData.notification, ...prev]);
              }
            });

          // The server sends the SMS confirmation and returns it when one was sent.
          if (data.sms) setSmsAlerts(prev => [data.sms, ...prev]);
        }
        return data;
      })
      .catch(error => {
        window.alert(`Unable to record Time Out: ${error.message}`);
        return null;
      });
  };

  // Submit request
  const handleSubmitRequest = (
    type,
    startDate,
    endDate,
    purpose,
    extraFields
  ) => {
    const today = getManilaDateString();
    const initialStatus = extraFields?.status || 'Pending';

    const newReqInput = {
      type,
      submissionDate: today,
      startDate,
      endDate,
      purpose,
      status: initialStatus,
      employeeId: user?.employeeId || user?.email || '',
      employeeEmail: user?.email || '',
      employeePhoneNumber: user?.phoneNumber || '',
      employeeName: user?.name || '',
      employeeSignature: user?.name || '',
      employeeSignedAt: today,
      remarks: initialStatus === 'Draft' 
        ? 'Draft request saved. Not yet submitted for reviews.'
        : 'Awaiting initial HR administrative processing and review.',
      statusHistory: [{
        status: initialStatus,
        date: today,
        actor: user?.name || 'Employee'
      }],
      ...extraFields
    };

    fetch('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newReqInput)
    })
      .then(async res => {
        const data = await res.json();
        if (!res.ok || !data.success || !data.request) {
          throw new Error(data?.error || 'Unable to save request to MongoDB.');
        }
        return data;
      })
      .then(data => {
        if (data.request) {
          setRequests(prev => [data.request, ...prev]);

          // Create system notification only for real submissions
          if (initialStatus !== 'Draft') {
            const newNotif = {
              title: 'Personnel Request Logged',
              message: `Your new '${type}' was received. Reference ID: ${data.request.id}.`,
              time: 'Just now',
              type: 'request'
            };
            pushSystemNotification(newNotif, { admin: true, employee: true });
          }
        }
      })
      .catch(error => {
        console.error('Request API error:', error);
        window.alert(`Request save failed: ${error.message}`);
      });
  };

  // Simulated Admin reviewer
  const handleUpdateRequestStatus = async (
    id,
    statusOrPayload,
    approverParam,
    remarksParam
  ) => {
    let bodyPayload = {};
    let status = '';
    let approver = '';
    let remarks = '';

    if (typeof statusOrPayload === 'object' && statusOrPayload !== null) {
      bodyPayload = statusOrPayload;
      status = statusOrPayload.status || 'Pending';
      approver = statusOrPayload.approver || 'Approver';
      remarks = statusOrPayload.remarks || '';
    } else {
      status = statusOrPayload;
      approver = approverParam;
      remarks = remarksParam;
      bodyPayload = { status, approver, remarks };
    }

    const existingRequest = requests.find(req => req.id === id);
    const currentHistory = Array.isArray(existingRequest?.statusHistory) ? existingRequest.statusHistory : [];
    const nextHistory = [...currentHistory, {
      status,
      date: getManilaDateString(),
      actor: approver || (user?.name || 'System')
    }];
    bodyPayload = {
      ...bodyPayload,
      statusHistory: nextHistory
    };

    const response = await apiFetch(`/api/requests/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload)
    });
    const data = await response.json();
    if (!response.ok || !data.success || !data.request) {
      throw new Error(data.error || 'Unable to save request status.');
    }

    setRequests(prev => prev.map(req => req.id === id ? data.request : req));

    const label = data.request.type;

    // The server tells the employee, by notification and SMS. The reviewers are told here.
    if (status === 'For Supervisor') {
      pushSystemNotification({
        title: 'Request Ready for Review',
        message: `${label} ${id} was validated by HR/Admin and is ready for your review.`,
        time: 'Just now',
        type: 'request',
        recipientRole: 'supervisor',
        action: 'review_request',
        targetId: id
      });
    }
    // HR follows each request to the end, so it hears about the supervisor's decision too.
    if (activeRole === 'supervisor' && ['Approved', 'Rejected', 'Returned'].includes(status)) {
      const outcome = { Approved: 'approved', Rejected: 'disapproved', Returned: 'returned to the employee' }[status];
      pushSystemNotification({
        title: `${label} ${{ Approved: 'Approved', Rejected: 'Disapproved', Returned: 'Returned' }[status]} by Supervisor`,
        message: `${data.request.employeeName || 'An employee'}'s ${label} ${id} was ${outcome} by ${user?.name || 'the supervisor'}. Remarks: ${remarks || 'none'}`,
        time: 'Just now',
        type: 'request',
        recipientRole: 'hr_admin'
      }).catch(error => console.error('Unable to notify HR about the supervisor decision:', error));
    }

    return data.request;
  };

  // Monthly DTRs signed through WorkMate (CSC Form No. 48): the employee's own, or everyone's
  // from the past year for the Supervisor and HR. Each handler throws with the server's message.
  const loadDtrSubmissions = useCallback(async () => {
    const response = await apiFetch('/api/dtr-submissions');
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.success) setDtrSubmissions(Array.isArray(data.submissions) ? data.submissions : []);
  }, []);
  useEffect(() => {
    if (!authToken || !activeRole) return;
    loadDtrSubmissions().catch(error => console.warn('Unable to load DTR submissions:', error));
  }, [authToken, activeRole, loadDtrSubmissions]);
  const sendDtrSubmission = async (method, body) => {
    const response = await apiFetch('/api/dtr-submissions', {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success || !data.submission) throw new Error(data.error || 'Unable to save the DTR.');
    setDtrSubmissions(previous => [data.submission, ...previous.filter(item => item.id !== data.submission.id)]);
    return data.submission;
  };
  // The employee signs and submits a month's DTR, and may keep the new signature on their profile.
  const handleSubmitDtr = async ({ month, signature, password, saveSignature }) => {
    const submission = await sendDtrSubmission('POST', { month, signature, password });
    if (saveSignature && signature !== user?.signatureImage) await handleUpdateUser({ signatureImage: signature });
    return submission;
  };
  // The employee signs a filed leave application (6.D of CSC Form No. 6) with the same e-signature,
  // and may keep the new signature on their profile. Throws with the server's message.
  const handleSignLeave = async ({ id, signature, password, saveSignature }) => {
    const response = await apiFetch(`/api/requests/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'sign', signature, password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success || !data.request) throw new Error(data.error || 'Unable to sign the leave application.');
    setRequests(previous => previous.map(request => (request.id === data.request.id ? { ...request, ...data.request } : request)));
    if (saveSignature && signature !== user?.signatureImage) await handleUpdateUser({ signatureImage: signature });
    return data.request;
  };
  // HR checks a DTR, or returns it with remarks. The PD verifies DTRs by signing them with the
  // month's report (handleUploadSignedForm).
  const handleReviewDtr = async ({ id, action, remarks }) => sendDtrSubmission('PATCH', { id, action, remarks });
  // The monthly DTR reports (see shared/dtrReport.js), for HR and the PD.
  const loadDtrReports = useCallback(async () => {
    const response = await apiFetch('/api/dtr-reports');
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.success) setDtrReports(Array.isArray(data.reports) ? data.reports : []);
  }, []);
  useEffect(() => {
    if (!authToken || !['hr_admin', 'supervisor'].includes(activeRole)) return;
    loadDtrReports().catch(error => console.warn('Unable to load DTR reports:', error));
  }, [authToken, activeRole, loadDtrReports]);
  const keepDtrReport = report => setDtrReports(previous => [report, ...previous.filter(item => item.id !== report.id)].sort((a, b) => b.month.localeCompare(a.month)));
  const sendDtrReportChange = async (method, body) => {
    const response = await apiFetch('/api/dtr-reports', {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success || !data.report) throw new Error(data.error || 'Unable to save the DTR report.');
    keepDtrReport(data.report);
    return data.report;
  };
  // HR sends a month's report to the PD ({ month, rows, consolidated }); HR signs nothing.
  const handleSendDtrReport = body => sendDtrReportChange('POST', body);
  // The PD returns a report to HR with remarks, or marks a signed one forwarded.
  const handleReviewDtrReport = body => sendDtrReportChange('PATCH', body);
  const reloadDtrDesk = useCallback(() => Promise.all([loadDtrSubmissions(), loadDtrReports()]), [loadDtrSubmissions, loadDtrReports]);
  // A form signed with a digital ID, in Adobe or in WorkMate (HR 2's leave form, or the Head's leave form, Travel Order
  // or DTR): the request or DTR it belongs to is saved as the server returns it, and the next
  // reviewer is told, as a status change tells them.
  const handleUploadSignedForm = async args => {
    const data = await uploadSignedForm(args);
    if (data.submission) setDtrSubmissions(previous => [data.submission, ...previous.filter(item => item.id !== data.submission.id)]);
    if (data.report) keepDtrReport(data.report);
    const saved = data.request;
    if (saved) {
      setRequests(previous => previous.map(request => (request.id === saved.id ? saved : request)));
      if (saved.status === 'For Supervisor') {
        pushSystemNotification({
          title: 'Request Ready for Review',
          message: `${saved.type} ${saved.id} was signed by HR 2 and is ready for your review.`,
          time: 'Just now',
          type: 'request',
          recipientRole: 'supervisor',
          action: 'review_request',
          targetId: saved.id
        });
      }
      if (activeRole === 'supervisor' && ['Approved', 'Rejected'].includes(saved.status)) {
        pushSystemNotification({
          title: `${saved.type} ${saved.status === 'Approved' ? 'Approved' : 'Disapproved'} by Supervisor`,
          message: `${saved.employeeName || 'An employee'}'s ${saved.type} ${saved.id} was ${saved.status === 'Approved' ? 'approved' : 'disapproved'} and digitally signed by ${user?.name || 'the supervisor'}. Remarks: ${saved.supervisorRemarks || 'none'}`,
          time: 'Just now',
          type: 'request',
          recipientRole: 'hr_admin'
        }).catch(error => console.error('Unable to notify HR about the supervisor decision:', error));
      }
    }
    return data;
  };
  // A Travel Order as the server saved it after its certificate or report was uploaded or removed.
  const handleRequestChange = saved => {
    if (saved?.id) setRequests(previous => previous.map(request => (request.id === saved.id ? { ...request, ...saved } : request)));
  };
  // One submission with the employee, records, and Travel Orders its DTR is made from.
  const openDtrSubmission = async id => {
    const response = await apiFetch(`/api/dtr-submissions?id=${encodeURIComponent(id)}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) throw new Error(data.error || 'Unable to open the DTR.');
    return data;
  };

  // HR announcements and calendar events. Each handler throws with the server's message
  // on failure so the HR screen can show it. The server notifies employees of new ones.
  const sendBulletinChange = async (path, method, body) => {
    const response = await apiFetch(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) throw new Error(data.error || 'Unable to save. Please try again.');
    return data;
  };

  const handleAddEvent = async fields => {
    const { event } = await sendBulletinChange('/api/events', 'POST', fields);
    setEvents(previous => [...previous, event]);
    return event;
  };

  const handleCreateAnnouncement = async fields => {
    const { announcement } = await sendBulletinChange('/api/announcements', 'POST', fields);
    setAnnouncements(previous => [announcement, ...previous]);
    return announcement;
  };

  const handleUpdateAnnouncement = async (id, fields) => {
    const { announcement } = await sendBulletinChange(`/api/announcements/${encodeURIComponent(id)}`, 'PATCH', fields);
    setAnnouncements(previous => previous.map(item => item.id === id ? announcement : item));
    return announcement;
  };

  const handleDeleteAnnouncement = async id => {
    await sendBulletinChange(`/api/announcements/${encodeURIComponent(id)}`, 'DELETE');
    setAnnouncements(previous => previous.filter(item => item.id !== id));
  };

  const handleUpdateEvent = async (id, fields) => {
    const { event } = await sendBulletinChange(`/api/events/${encodeURIComponent(id)}`, 'PATCH', fields);
    setEvents(previous => previous.map(item => item.id === id ? event : item));
    return event;
  };

  const handleDeleteEvent = async id => {
    await sendBulletinChange(`/api/events/${encodeURIComponent(id)}`, 'DELETE');
    setEvents(previous => previous.filter(item => item.id !== id));
  };

  // Acknowledge announcement
  const handleAcknowledgeAnnouncement = (id) => {
    fetch('/api/announcements/acknowledge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id })
    })
      .then(res => res.json())
      .then(data => {
        if (data.success) {
          setAcknowledgedAnnouncements(data.acknowledged);

          const currentAnn = announcements.find(a => a.id === id);
          const label = currentAnn ? currentAnn.title : 'Bulletin';

          const newNotif = {
            title: 'Bulletin Acknowledged',
            message: `Read receipt recorded for: ${label}`,
            time: 'Just now',
            type: 'announcement',
            // Addressed to the reader, so it is not sent to every employee.
            employeeId: user?.employeeId || '',
            employeeEmail: user?.email || ''
          };
          fetch('/api/notifications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(newNotif)
          })
            .then(res => res.json())
            .then(notifData => {
              if (notifData.success) {
                setNotifications(prev => [notifData.notification, ...prev]);
              }
            });
        }
      });
  };

  // Notifications togglers: marks one notification read, or unread with `read` false. The
  // change shows at once, since on a phone the server can take a few seconds to answer; it
  // is undone if the server cannot save it.
  const handleMarkNotificationRead = (id, read = true) => {
    const setList = activeRole === 'hr_admin' ? setAdminNotifications : setNotifications;
    const showRead = value => setList(previous => previous.map(item => (item.id === id ? { ...item, read: value } : item)));
    showRead(read);
    fetch(`/api/notifications/${id}/${read ? 'read' : 'unread'}`, {
      method: 'POST'
    })
      .then(res => res.json())
      .then(data => {
        if (!data.success) throw new Error(data.error || 'Unable to update the notification.');
        if (activeRole === 'hr_admin') {
          setAdminNotifications(scopeNotificationsToAccount(data.notifications, 'hr_admin', user));
        } else {
          setNotifications(scopeNotificationsToAccount(data.notifications, activeRole, user));
        }
      })
      .catch(() => showRead(!read));
  };

  // Opens the employee's profile (accounts, password resets, enrollments) or the request a
  // notification is about.
  const openNotificationActionTarget = target => {
    const isRequest = target.action === 'review_request';
    // handleViewChange counts this as the next visit; the focus is for that visit only.
    setViewFocus({ visit: viewVisit + 1, ...(isRequest ? { requestId: target.targetId } : { employeeId: target.targetId }) });
    handleViewChange(isRequest ? (activeRole === 'supervisor' ? 'supervisor' : 'hr_leave_records') : 'hr_employees');
  };

  // A notification's button: marks it read and opens what it is about.
  const handleNotificationAction = (notification, target) => {
    if (!notification.read) handleMarkNotificationRead(notification.id);
    openNotificationActionTarget(target);
  };

  // Opens the page a tapped phone notification is about, as its button would in the app.
  const openNotificationTarget = target => {
    if (target.action && target.targetId && activeRole !== 'employee') {
      openNotificationActionTarget({ action: target.action, targetId: target.targetId });
      return;
    }
    const view = employeeNotificationView(target);
    // A text from HR opens the employee's SMS screen, which the header shows.
    if (view === 'sms') window.dispatchEvent(new Event('dilg-open-sms'));
    else if (view) handleViewChange(view);
  };

  // A tapped phone notification arrives from the WorkMate app, an open browser tab (the
  // service worker), or the address of a new tab, and opens once someone is signed in.
  const [notificationToOpen, setNotificationToOpen] = useState(() => {
    try {
      return JSON.parse(new URLSearchParams(window.location.search).get('openNotification') || 'null');
    } catch {
      return null;
    }
  });
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('openNotification')) {
      params.delete('openNotification');
      const query = params.toString();
      window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
    }
    const fromPhoneApp = () => {
      if (!window.__dilgOpenNotification) return;
      setNotificationToOpen(window.__dilgOpenNotification);
      window.__dilgOpenNotification = null;
    };
    const fromServiceWorker = event => {
      if (event.data?.type === 'dilg-open-notification') setNotificationToOpen(event.data.target || {});
    };
    fromPhoneApp();
    window.addEventListener('dilg-open-notification', fromPhoneApp);
    navigator.serviceWorker?.addEventListener('message', fromServiceWorker);
    return () => {
      window.removeEventListener('dilg-open-notification', fromPhoneApp);
      navigator.serviceWorker?.removeEventListener('message', fromServiceWorker);
    };
  }, []);
  useEffect(() => {
    if (!activeRole || !notificationToOpen) return;
    openNotificationTarget(notificationToOpen);
    setNotificationToOpen(null);
    // Runs when someone is signed in and a notification is waiting to open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRole, notificationToOpen]);

  // Hides every current notification; only newer ones appear afterwards.
  const handleDismissNotifications = () => {
    fetch('/api/notifications/dismiss', { method: 'POST' })
      .then(res => res.json())
      .then(data => {
        if (!data.success) return;
        if (activeRole === 'hr_admin') {
          setAdminNotifications(scopeNotificationsToAccount(data.notifications, 'hr_admin', user));
        } else {
          setNotifications(scopeNotificationsToAccount(data.notifications, activeRole, user));
        }
      });
  };

  const handleClearNotifications = () => {
    fetch('/api/notifications/clear', {
      method: 'POST'
    })
      .then(res => res.json())
      .then(data => {
        if (data.success) {
          if (activeRole === 'hr_admin') {
            setAdminNotifications(scopeNotificationsToAccount(data.notifications, 'hr_admin', user));
          } else {
            setNotifications(scopeNotificationsToAccount(data.notifications, activeRole, user));
          }
        }
      });
  };

  // Loads one earlier month ("YYYY-MM") of attendance for HR and returns how many records
  // it has.
  const handleLoadAttendanceMonth = async month => {
    const response = await apiFetch(`/api/dtr/logs?month=${encodeURIComponent(month)}`);
    const list = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(list)) throw new Error(list?.error || 'Unable to load that month.');
    loadedAttendanceMonthsRef.current.add(month);
    setLoadedAttendanceMonths([...loadedAttendanceMonthsRef.current].sort().reverse());
    setAttendanceHistory(previous => mergeAttendanceMonth(previous, list));
    return list.length;
  };

  // Administration Updates
  // Sends only the changed attendance records ({ id, ...changedFields }) and merges the
  // saved records back, so records HR did not touch are never overwritten.
  const handleUpdateAllAttendance = async (attendanceUpdates) => {
    const response = await apiFetch('/api/attendance/history', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(attendanceUpdates)
    });
    const data = await response.json();
    if (!response.ok || !data.success || !Array.isArray(data.attendanceHistory)) {
      throw new Error(data.error || 'Unable to save attendance changes.');
    }
    const savedById = new Map(data.attendanceHistory.map(record => [record.id, record]));
    setAttendanceHistory(previous => previous.map(record => savedById.get(record.id) || record));
    pushSystemNotification({
      title: 'DTR Records Updated',
      message: 'Attendance records were reviewed and corrected in the HR/Admin desk.',
      time: 'Just now',
      type: 'attendance'
    }, { admin: true, employee: false });
    return data.attendanceHistory;
  };

  // Sends review updates ({ id, ...reviewFields }) and merges the saved requests back.
  const handleUpdateAllRequests = async (requestUpdates) => {
    const response = await apiFetch('/api/requests', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestUpdates)
    });
    const data = await response.json();
    if (!response.ok || !data.success || !Array.isArray(data.requests)) {
      throw new Error(data.error || 'Unable to save request changes.');
    }
    const savedById = new Map(data.requests.map(request => [request.id, request]));
    setRequests(previous => previous.map(request => savedById.get(request.id)
      ? { ...request, ...savedById.get(request.id) }
      : request));
    return data.requests;
  };

  // Lets an employee edit, submit, or discard their own drafts, or withdraw their own
  // requests that have not been decided yet.
  const handleUpdateOwnRequest = async (id, fields) => {
    const response = await apiFetch(`/api/requests/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fields)
    });
    const data = await response.json();
    if (!response.ok || !data.success || !data.request) {
      throw new Error(data.error || 'Unable to save the draft.');
    }
    setRequests(previous => previous.map(request => request.id === id ? { ...request, ...data.request } : request));
    // A Travel Order submitted goes straight to the Provincial Director ('For Supervisor').
    if (data.request.status === 'Pending' || (data.request.type === 'Travel Order' && data.request.status === 'For Supervisor')) {
      pushSystemNotification({
        title: 'Personnel Request Logged',
        message: `Your new '${data.request.type}' was received. Reference ID: ${data.request.id}.`,
        time: 'Just now',
        type: 'request'
      }, { admin: true, employee: true });
    }
    return data.request;
  };

  // Clear system history with hard reset
  const handleClearLocalHistories = () => {
    fetch('/api/reset', {
      method: 'POST'
    })
      .then(res => res.json())
      .then(data => {
        if (data.success) {
          setActiveRole(null);
          window.location.reload();
        }
      });
  };

  if (showResetPage && !activeRole) {
    return (
      <Suspense fallback={<div className="p-6 text-center text-sm text-slate-600">Loading…</div>}>
        <PasswordResetView mode={resetToken ? 'apply' : 'request'} token={resetToken} onBackToLogin={() => { setShowResetPage(false); setResetToken(null); window.history.replaceState({}, '', window.location.pathname); }} />
      </Suspense>
    );
  }

  if (restoringSession && !activeRole) {
    return <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6 text-sm font-semibold text-slate-600">Signing you in…</div>;
  }

  if (!activeRole) {
    return (
      <Suspense fallback={<div className="p-6 text-center text-sm text-slate-600">Loading…</div>}>
        <LoginView mobileOnly={isEmployeeMobileApp} onLogin={handleLogin} onRequestPasswordReset={() => setShowResetPage(true)} />
      </Suspense>
    );
  }

  // HR 2 gets only the notices about requests (shared/hrSteps.js).
  const headerNotifications = activeRole === 'hr_admin'
    ? (usesHr2Desk(user) ? adminNotifications.filter(isHr2Notice) : adminNotifications)
    : scopeNotificationsToAccount(notifications, activeRole, user);
  const headerSmsAlerts = ['hr_admin', 'supervisor'].includes(activeRole)
    ? smsAlerts
    : scopeMessagesToAccount(smsAlerts, activeRole, user);
  const visibleEmployeeRecords = activeRole === 'employee'
    ? dtrAttendance.filter(record => matchesAttendanceEmployee(record, user))
    : dtrAttendance;
  // An employee's own requests, and the Travel Orders that include them (read-only).
  const visibleEmployeeRequests = activeRole === 'employee'
    ? requests.filter(request => ((request.employeeId || request.employeeEmail || request.employeeName) && matchesAttendanceEmployee(request, user)) || travelOrderCovers(request, user))
    : requests;
  const isWebOnlyRole = activeRole === 'supervisor' || activeRole === 'hr_admin';
  const focus = viewFocus?.visit === viewVisit ? viewFocus : null;

  if (isWebOnlyRole && isSmallViewport) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-100 px-6 text-center">
        <div className="max-w-md rounded-[28px] border border-slate-200 bg-white p-8 shadow-[0_24px_80px_-32px_rgba(15,23,42,0.35)]">
          <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-[#0B4EA2] text-xl font-black text-white shadow-sm">
            WEB
          </div>
          <h1 className="text-2xl font-extrabold tracking-tight text-slate-800">Desktop mode only</h1>
          <p className="mt-3 text-sm leading-6 text-slate-600">
            This HR/Admin and Supervisor module is only available on the desktop web version.
            Please open it on a larger screen.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="app-frame flex bg-[#f8fafc] text-slate-800 min-h-screen font-sans relative">
      {/* Subtle modern soft lighting background gradients */}
      <div className="absolute top-[-10%] right-[-10%] w-[500px] h-[500px] bg-indigo-50/50 blur-[100px] rounded-full pointer-events-none z-0"></div>
      <div className="absolute bottom-[-10%] left-[10%] w-[400px] h-[400px] bg-slate-100/50 blur-[100px] rounded-full pointer-events-none z-0"></div>

      {/* Sidebar navigation deck */}
      <Sidebar
        currentView={currentView}
        onViewChange={(view) => {
          handleViewChange(view);
          setSidebarOpen(false);
        }}
        user={user}
        activeRole={activeRole}
        onLogout={handleLogout}
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />

      {/* Main viewport flow. min-w-0 keeps it to the screen's width: "overflow: clip" on
          app-frame does not, so a long line would widen it past the edge of a phone. */}
      <div className="app-frame flex-1 min-w-0 flex flex-col h-screen relative z-10">
        {/* Persistent top-bar HUD */}
        <Header
          currentView={currentView}
          user={user}
          activeRole={activeRole}
          notifications={headerNotifications}
          smsAlerts={headerSmsAlerts}
          employees={employees}
          requests={requests}
          attendanceHistory={dtrAttendance}
          holidays={myHolidays}
          smsConfigured={smsConfigured}
          onMarkNotificationRead={handleMarkNotificationRead}
          onMarkNotificationUnread={id => handleMarkNotificationRead(id, false)}
          onClearNotifications={handleClearNotifications}
          onDismissNotifications={handleDismissNotifications}
          onNotificationAction={handleNotificationAction}
          onSendSms={handleSendSms}
          onSmsReply={activeRole === 'employee' ? handleEmployeeSmsReply : undefined}
          onResendSms={handleResendSms}
          onViewChange={handleViewChange}
          onToggleSidebar={handleToggleSidebar}
          onLogout={handleLogout}
        />

        {/* Selected Panels Layout rendering */}
        <main className="flex-1 overflow-y-auto flex flex-col relative w-full">
          <Suspense fallback={<div className="p-6 text-center text-sm text-slate-600">Loading page…</div>}>
          {currentView === 'dashboard' && (
            <DashboardView
              user={user}
              attendanceHistory={visibleEmployeeRecords}
              requests={visibleEmployeeRequests}
              holidays={myHolidays}
              announcements={announcements}
              events={events}
              onViewChange={handleViewChange}
              onQuickAction={handleViewChange}
            />
          )}

          {currentView === 'attendance' && (
            <AttendanceView
              user={user}
              attendanceHistory={visibleEmployeeRecords}
              requests={visibleEmployeeRequests}
              dtrSubmissions={dtrSubmissions}
              holidays={myHolidays}
              onTimeIn={handleTimeIn}
              onTimeOut={handleTimeOut}
              onLunch={handleLunch}
              onUpdateUser={handleUpdateUser}
            />
          )}

          {currentView === 'requests' && (
            <RequestsView
              user={user}
              activeRole={activeRole}
              requests={visibleEmployeeRequests}
              onSubmitRequest={handleSubmitRequest}
              onUpdateOwnRequest={handleUpdateOwnRequest}
              onRequestChange={handleRequestChange}
              holidays={myHolidays}
              attendanceHistory={visibleEmployeeRecords}
            />
          )}

          {currentView === 'supervisor' && (
            <SupervisorView
              user={user}
              requests={requests}
              employees={employees}
              activeEmployeeCount={activeEmployeeCount}
              onUpdateRequestStatus={handleUpdateRequestStatus}
              onUpdateUser={handleUpdateUser}
              focus={focus}
              dtrSubmissions={dtrSubmissions}
              dtrReports={dtrReports}
              onReviewDtrReport={handleReviewDtrReport}
              onOpenDtr={openDtrSubmission}
              onReloadDtrSubmissions={reloadDtrDesk}
              onUploadSignedForm={handleUploadSignedForm}
            />
          )}

          {currentView === 'notifications' && isWebOnlyRole && (
            <div className="mx-auto w-full max-w-4xl p-4 sm:p-6">
              <NotificationCenter
                variant="page"
                notifications={headerNotifications}
                context={{ role: activeRole, employees, requests }}
                onMarkRead={handleMarkNotificationRead}
                onMarkUnread={id => handleMarkNotificationRead(id, false)}
                onMarkAllRead={handleClearNotifications}
                onClearAll={handleDismissNotifications}
                onAction={handleNotificationAction}
              />
            </div>
          )}

          {currentView === 'sms_log' && activeRole === 'hr_admin' && (
            <div className="mx-auto w-full max-w-6xl p-4 sm:p-6">
              <SmsCenter variant="page" smsAlerts={headerSmsAlerts} employees={employees} smsConfigured={smsConfigured} onResend={handleResendSms} onSend={handleSendSms} />
            </div>
          )}

          {['hr_dashboard', 'hr_dtr', 'dtr_records', 'hr_employees', 'hr_leave_records', 'hr_leave_credits', 'hr_records', 'hr_announcements', 'hr_directory', 'hr_profile'].includes(currentView) && (
            <HRAdminView
              key={viewVisit}
              section={currentView}
              onReloadData={reloadAppData}
              onOpenRequest={requestId => openNotificationActionTarget({ action: 'review_request', targetId: requestId })}
              user={user}
              employees={employees}
              dtrSubmissions={dtrSubmissions}
              dtrReports={dtrReports}
              onReviewDtr={handleReviewDtr}
              onSendDtrReport={handleSendDtrReport}
              onOpenDtr={openDtrSubmission}
              attendanceHistory={dtrAttendance}
              attendanceFrom={attendanceWindowStart()}
              loadedAttendanceMonths={loadedAttendanceMonths}
              onLoadAttendanceMonth={handleLoadAttendanceMonth}
              onUpdateAttendance={handleUpdateAllAttendance}
              requests={requests}
              onUpdateRequests={handleUpdateAllRequests}
              onUpdateRequestStatus={handleUpdateRequestStatus}
              onViewChange={handleViewChange}
              onEmployeesChange={setEmployees}
              holidays={holidays}
              onHolidaysChange={setHolidays}
              overtimeOrders={overtimeOrders}
              onOvertimeOrdersChange={setOvertimeOrders}
              onUpdateUser={handleUpdateUser}
              onUploadSignedForm={handleUploadSignedForm}
              onAdminNotification={handleAdminNotification}
              announcements={announcements}
              events={events}
              onCreateAnnouncement={handleCreateAnnouncement}
              onUpdateAnnouncement={handleUpdateAnnouncement}
              onDeleteAnnouncement={handleDeleteAnnouncement}
              onCreateEvent={handleAddEvent}
              onUpdateEvent={handleUpdateEvent}
              onDeleteEvent={handleDeleteEvent}
              focus={focus}
            />
          )}

          {currentView === 'announcements' && (
            <AnnouncementsView
              announcements={announcements}
              acknowledgedIds={acknowledgedAnnouncements}
              onAcknowledge={handleAcknowledgeAnnouncement}
            />
          )}

          {currentView === 'documents' && (
            <DocumentsView
              user={user}
              requests={visibleEmployeeRequests}
              attendanceHistory={visibleEmployeeRecords}
              dtrSubmissions={dtrSubmissions}
              onSubmitDtr={handleSubmitDtr}
              onSignLeave={handleSignLeave}
            />
          )}
          {currentView === 'office_directory' && <OfficeDirectoryView />}

          {currentView === 'calendar' && (
            <CalendarView
              events={events}
              holidays={myHolidays}
              onAddEvent={activeRole === 'hr_admin' ? handleAddEvent : undefined}
            />
          )}

          {currentView === 'profile' && activeRole === 'supervisor' && (
            <div className="hr-admin-profile-screen">
              <HRAdminProfileView
                user={user}
                onUpdateUser={handleUpdateUser}
                onToast={setProfileToast}
                title="Supervisor Profile"
              />
            </div>
          )}

          {currentView === 'profile' && activeRole !== 'supervisor' && (
            <ProfileView
              user={user}
              attendanceHistory={dtrAttendance}
              requests={requests}
              holidays={myHolidays}
              onUpdateUser={handleUpdateUser}
              onSubmitEnrollment={handleSubmitBiometricEnrollment}
              onRefreshEnrollmentStatus={handleRefreshBiometricStatus}
            />
          )}

          {currentView === 'settings' && (
            <SettingsView
              user={user}
              onViewChange={handleViewChange}
              onSyncOfflineAttendance={() => syncOfflineAttendance({ employeeId: user.employeeId, email: user.email })}
            />
          )}

          {currentView === 'help' && (
            <HelpView user={user} />
          )}
          </Suspense>
        </main>
        <MobileBottomNav currentView={currentView} onViewChange={handleViewChange} activeRole={activeRole} />
      </div>

      {profileToast && (
        <div className="fixed bottom-5 right-5 z-[60] rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-800 shadow-lg">
          {profileToast}
        </div>
      )}
    </div>
  );
}
