import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { fetchUsers, loginUser, fetchPeriods } from '../utils/api.js';

const AuthContext = createContext();

export function AuthProvider({ children }) {
  const [currentUser, setCurrentUser] = useState(() => {
    const saved = localStorage.getItem('fintech_kpi_user');
    const token = localStorage.getItem('fintech_kpi_token');
    return (saved && token) ? JSON.parse(saved) : null;
  });
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState(null);

  // KPI Cycle / Period state (preserves history across quarters)
  const [periods, setPeriods] = useState([]);
  const [selectedPeriod, setSelectedPeriod] = useState('');
  const [suggestedNextPeriod, setSuggestedNextPeriod] = useState('Q1 2027');
  const [nextCycle, setNextCycle] = useState(null);
  const [currentScheduledCycle, setCurrentScheduledCycle] = useState(null);
  const [userPeriodMap, setUserPeriodMap] = useState([]);
  const [cycleRefreshKey, setCycleRefreshKey] = useState(0);

  const showToast = (message, type = 'info') => {
    setToast({ message, type, id: Date.now() });
    setTimeout(() => {
      setToast(prev => (prev?.message === message ? null : prev));
    }, 4500);
  };

  const loadUsers = useCallback(async () => {
    const token = localStorage.getItem('fintech_kpi_token');
    if (!token) {
      setUsers([]);
      setLoading(false);
      return;
    }
    try {
      const data = await fetchUsers();
      if (data.success) {
        setUsers(data.users);
      }
    } catch (err) {
      console.error('Failed to load users:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshPeriods = useCallback(async (preferPeriod) => {
    const token = localStorage.getItem('fintech_kpi_token');
    if (!token) return null;
    try {
      const data = await fetchPeriods();
      if (data.success) {
        setPeriods(data.periods || []);
        setSuggestedNextPeriod(data.suggestedNextPeriod || 'Q1 2027');
        setNextCycle(data.nextCycle || null);
        setCurrentScheduledCycle(data.currentScheduledCycle || null);
        setUserPeriodMap(data.userPeriodMap || []);
        setSelectedPeriod(prev => {
          if (preferPeriod) return preferPeriod;
          const exists = (data.periods || []).some(p => p.period === prev);
          if (prev && exists) return prev;
          return data.defaultPeriod || '';
        });
        return data;
      }
    } catch (err) {
      console.error('Failed to load periods:', err);
    }
    return null;
  }, []);

  const triggerCycleRefresh = useCallback(() => {
    setCycleRefreshKey(k => k + 1);
  }, []);

  useEffect(() => {
    if (currentUser) {
      loadUsers();
      refreshPeriods();
    } else {
      setUsers([]);
      setPeriods([]);
      setSelectedPeriod('');
      setNextCycle(null);
      setCurrentScheduledCycle(null);
      setUserPeriodMap([]);
      setLoading(false);
    }
  }, [currentUser?.id, loadUsers, refreshPeriods]);

  const login = async (credentials) => {
    try {
      const data = await loginUser(credentials);
      if (data.success && data.user) {
        if (data.token) {
          localStorage.setItem('fintech_kpi_token', data.token);
        }
        localStorage.setItem('fintech_kpi_user', JSON.stringify(data.user));
        setCurrentUser(data.user);
        showToast(`Welcome back, ${data.user.name}`, 'success');
        return { success: true };
      }
      return { success: false, message: data.message || 'Login failed' };
    } catch (err) {
      return { success: false, message: err.message };
    }
  };

  const logout = () => {
    setCurrentUser(null);
    localStorage.removeItem('fintech_kpi_user');
    localStorage.removeItem('fintech_kpi_token');
    showToast('Logged out successfully', 'info');
  };

  return (
    <AuthContext.Provider value={{
      currentUser,
      users,
      loading,
      login,
      logout,
      refreshUsers: loadUsers,
      toast,
      showToast,
      periods,
      selectedPeriod,
      setSelectedPeriod,
      suggestedNextPeriod,
      nextCycle,
      currentScheduledCycle,
      userPeriodMap,
      refreshPeriods,
      cycleRefreshKey,
      triggerCycleRefresh
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
