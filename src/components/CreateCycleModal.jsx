import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { createKpiCycle } from '../utils/api';
import Avatar from './Avatar';
import {
  X,
  CalendarPlus,
  ShieldCheck,
  Check,
  AlertCircle,
  Users,
  History
} from 'lucide-react';

function parseQuarterAndYear(label) {
  const match = String(label || '').trim().match(/^Q([1-4])\s*(\d{4})$/i);
  if (match) {
    return { quarter: `Q${match[1]}`, year: match[2] };
  }
  return { quarter: 'Q4', year: String(new Date().getFullYear()) };
}

export default function CreateCycleModal({ isOpen, onClose, initialPeriod }) {
  const {
    currentUser,
    users,
    suggestedNextPeriod,
    userPeriodMap,
    periods,
    showToast,
    refreshPeriods,
    setSelectedPeriod,
    triggerCycleRefresh
  } = useAuth();

  const [useCustomLabel, setUseCustomLabel] = useState(false);
  const [quarter, setQuarter] = useState('Q4');
  const [year, setYear] = useState('2026');
  const [customPeriod, setCustomPeriod] = useState('');
  const [selectedUserIds, setSelectedUserIds] = useState([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const isEmployee = currentUser?.role === 'EMPLOYEE';

  const eligibleUsers = useMemo(() => {
    return users.filter(u => u.role === 'EMPLOYEE' || u.role === 'TEAM_LEAD');
  }, [users]);

  // Reset form each time modal opens
  useEffect(() => {
    if (!isOpen) return;
    setError('');
    setUseCustomLabel(false);

    const seed = initialPeriod || suggestedNextPeriod || 'Q4 2026';
    const parsed = parseQuarterAndYear(seed);
    setQuarter(parsed.quarter);
    setYear(parsed.year);
    setCustomPeriod(seed);

    if (isEmployee && currentUser) {
      setSelectedUserIds([Number(currentUser.id)]);
    } else {
      setSelectedUserIds(eligibleUsers.map(u => Number(u.id)));
    }
  }, [isOpen, initialPeriod, suggestedNextPeriod, isEmployee, currentUser, eligibleUsers]);

  const isYearValid = useMemo(() => {
    const trimmed = String(year).trim();
    if (!/^\d{4}$/.test(trimmed)) return false;
    const num = Number(trimmed);
    return num >= 2020 && num <= 2100;
  }, [year]);

  const targetPeriod = useMemo(() => {
    if (useCustomLabel) return customPeriod.trim().replace(/\s+/g, ' ');
    if (!isYearValid) return '';
    return `${quarter} ${String(year).trim()}`;
  }, [useCustomLabel, customPeriod, quarter, year, isYearValid]);

  // Map user_id -> existing scorecard status for the selected targetPeriod
  const existingMap = useMemo(() => {
    const map = {};
    if (!targetPeriod) return map;
    const normalized = targetPeriod.toLowerCase();
    (userPeriodMap || []).forEach(entry => {
      if (String(entry.period || '').trim().toLowerCase() === normalized) {
        map[Number(entry.user_id)] = entry;
      }
    });
    return map;
  }, [userPeriodMap, targetPeriod]);

  const newUsersToCreate = useMemo(() => {
    return selectedUserIds.filter(uid => !existingMap[Number(uid)]);
  }, [selectedUserIds, existingMap]);

  const toggleUser = (uid) => {
    const numId = Number(uid);
    setSelectedUserIds(prev =>
      prev.includes(numId) ? prev.filter(id => id !== numId) : [...prev, numId]
    );
  };

  const handleSelectAll = () => {
    setSelectedUserIds(eligibleUsers.map(u => Number(u.id)));
  };

  const handleClearSelection = () => {
    setSelectedUserIds([]);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (!useCustomLabel && !isYearValid) {
      setError('Please enter a valid 4-digit year between 2020 and 2100 (e.g. 2026).');
      return;
    }

    if (!targetPeriod || targetPeriod.length < 2) {
      setError('Please enter a valid KPI cycle name (e.g. Q4 2026).');
      return;
    }

    if (/^Q[1-4]$/i.test(targetPeriod)) {
      setError('Quarter label must include a 4-digit year (e.g. Q4 2026).');
      return;
    }

    if (selectedUserIds.length === 0) {
      setError('Please select at least one team member.');
      return;
    }

    setSubmitting(true);
    try {
      const payload = isEmployee
        ? { period: targetPeriod }
        : { period: targetPeriod, userIds: selectedUserIds };

      const res = await createKpiCycle(payload);
      if (res.success) {
        await refreshPeriods(res.period || targetPeriod);
        setSelectedPeriod(res.period || targetPeriod);
        triggerCycleRefresh();
        showToast(res.message || `Created ${targetPeriod} KPI cycle!`, res.alreadyExists ? 'info' : 'success');
        onClose();
      } else {
        setError(res.message || res.error || 'Could not create KPI cycle.');
      }
    } catch (err) {
      setError('Failed to create KPI cycle: ' + err.message);
    } finally {
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#00191c]/70 backdrop-blur-sm p-4 overflow-y-auto">
      <div className="bg-white border border-[#ebebeb] rounded-[2px] max-w-xl w-full overflow-hidden my-8 animate-in fade-in duration-150">
        {/* Header */}
        <div className="px-6 py-4 bg-white border-b border-[#ebebeb] flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="p-2 bg-[#032125] rounded-[2px] text-[#abffae] border border-[#0b363b]">
              <CalendarPlus className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-[475] text-[#032125]">
                {isEmployee ? 'Create New KPI Scorecard' : 'Create New KPI Cycle'}
              </h2>
              <p className="text-xs text-[#354d51] font-[475]">
                {isEmployee
                  ? 'Start a new quarter scorecard with all 27 KPI criteria'
                  : 'Launch a new quarter for the team with all 27 KPI criteria'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-[#354d51] hover:text-[#032125] p-1.5 rounded-full hover:bg-[#fafafa] transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit}>
          <div className="p-6 space-y-5 bg-[#fffcf6] max-h-[72vh] overflow-y-auto">
            {/* History-Safe Guarantee Banner */}
            <div className="p-3.5 bg-[#eafde8] border border-[#abffae] rounded-[2px] flex items-start space-x-2.5">
              <ShieldCheck className="w-4 h-4 text-[#032125] mt-0.5 shrink-0" />
              <div className="text-xs text-[#032125] leading-relaxed font-[475]">
                <strong>History is 100% preserved.</strong> Creating a new cycle adds fresh{' '}
                <span className="font-mono">Draft</span> scorecards without clearing or overwriting any existing quarters
                {periods.length > 0 && (
                  <> ({periods.map(p => p.period).join(', ')})</>
                )}.
              </div>
            </div>

            {error && (
              <div className="p-3 bg-[#fdf0e9] border border-[#863d1c]/40 rounded-[2px] flex items-start space-x-2 text-xs text-[#863d1c]">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {/* Period Selection */}
            <div className="bg-white border border-[#ebebeb] rounded-[2px] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <label className="text-xs font-[475] text-[#032125] uppercase tracking-wider">
                  Evaluation Cycle / Quarter
                </label>
                <button
                  type="button"
                  onClick={() => setUseCustomLabel(v => !v)}
                  className="text-[11px] font-[475] text-[#123a88] hover:underline cursor-pointer"
                >
                  {useCustomLabel ? 'Use Quarter Picker' : 'Use Custom Label'}
                </button>
              </div>

              {!useCustomLabel ? (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-[#354d51] mb-1">Quarter</label>
                    <select
                      value={quarter}
                      onChange={(e) => setQuarter(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-[#ebebeb] rounded-[2px] text-sm font-mono text-[#032125] focus:outline-none focus:border-[#032125]"
                    >
                      <option value="Q1">Q1</option>
                      <option value="Q2">Q2</option>
                      <option value="Q3">Q3</option>
                      <option value="Q4">Q4</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#354d51] mb-1">Year</label>
                    <input
                      type="number"
                      required
                      min="2020"
                      max="2100"
                      step="1"
                      value={year}
                      onChange={(e) => setYear(e.target.value)}
                      className={`w-full px-3 py-2 bg-white border rounded-[2px] text-sm font-mono text-[#032125] focus:outline-none focus:border-[#032125] ${
                        isYearValid ? 'border-[#ebebeb]' : 'border-[#863d1c]'
                      }`}
                    />
                    {!isYearValid && (
                      <p className="text-[10px] text-[#863d1c] mt-1">Enter a 4-digit year (2020–2100).</p>
                    )}
                  </div>
                </div>
              ) : (
                <div>
                  <label className="block text-[11px] text-[#354d51] mb-1">Custom Cycle Name</label>
                  <input
                    type="text"
                    maxLength={40}
                    value={customPeriod}
                    onChange={(e) => setCustomPeriod(e.target.value)}
                    placeholder="e.g. Q4 2026 or H2 2026"
                    className="w-full px-3 py-2 bg-white border border-[#ebebeb] rounded-[2px] text-sm font-mono text-[#032125] focus:outline-none focus:border-[#032125]"
                  />
                </div>
              )}

              <div className="flex items-center justify-between pt-2 border-t border-[#ebebeb] text-[11px] text-[#437278]">
                <span className="flex items-center space-x-1.5">
                  <History className="w-3.5 h-3.5" />
                  <span>Selected cycle label:</span>
                </span>
                <span className="px-2 py-0.5 rounded-[2px] bg-[#032125] text-[#abffae] font-mono">
                  {targetPeriod || '—'}
                </span>
              </div>
            </div>

            {/* Target Team Members */}
            <div className="bg-white border border-[#ebebeb] rounded-[2px] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-1.5">
                  <Users className="w-3.5 h-3.5 text-[#032125]" />
                  <span className="text-xs font-[475] text-[#032125] uppercase tracking-wider">
                    {isEmployee ? 'Scorecard Owner' : 'Included Team Members'}
                  </span>
                </div>

                {!isEmployee && (
                  <div className="flex items-center space-x-2 text-[11px]">
                    <button
                      type="button"
                      onClick={handleSelectAll}
                      className="text-[#032125] hover:underline cursor-pointer"
                    >
                      Select All
                    </button>
                    <span className="text-[#ebebeb]">|</span>
                    <button
                      type="button"
                      onClick={handleClearSelection}
                      className="text-[#437278] hover:underline cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                )}
              </div>

              {isEmployee ? (
                <div className="p-3 bg-[#fafafa] border border-[#ebebeb] rounded-[2px] flex items-center justify-between">
                  <div className="flex items-center space-x-3">
                    <Avatar
                      src={currentUser.avatar}
                      name={currentUser.name}
                      role={currentUser.role}
                      level={currentUser.level}
                      className="w-8 h-8 rounded-[6px] object-cover"
                    />
                    <div>
                      <div className="text-xs font-[475] text-[#032125]">{currentUser.name}</div>
                      <div className="text-[11px] text-[#437278] font-mono">{currentUser.level} BA</div>
                    </div>
                  </div>
                  {existingMap[Number(currentUser.id)] ? (
                    <span className="px-2 py-0.5 rounded-[2px] text-[10px] font-[475] bg-[#e2f4ff] text-[#123a88] border border-[#a1c2c6]">
                      Already exists ({existingMap[Number(currentUser.id)].status})
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded-[2px] text-[10px] font-[475] bg-[#eafde8] text-[#032125] border border-[#abffae]">
                      Will create Draft
                    </span>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  {eligibleUsers.map(member => {
                    const checked = selectedUserIds.includes(Number(member.id));
                    const already = existingMap[Number(member.id)];
                    return (
                      <label
                        key={member.id}
                        className={`p-3 rounded-[2px] border flex items-center justify-between transition-colors cursor-pointer ${
                          checked
                            ? 'bg-[#fafafa] border-[#032125]'
                            : 'bg-white border-[#ebebeb] hover:bg-[#fafafa]'
                        }`}
                      >
                        <div className="flex items-center space-x-3">
                          <div
                            className={`w-4 h-4 rounded-[2px] border flex items-center justify-center shrink-0 transition-colors ${
                              checked
                                ? 'bg-[#032125] border-[#032125] text-[#abffae]'
                                : 'bg-white border-[#a1c2c6]'
                            }`}
                          >
                            {checked && <Check className="w-3 h-3" />}
                          </div>
                          <input
                            type="checkbox"
                            className="sr-only"
                            checked={checked}
                            onChange={() => toggleUser(member.id)}
                          />
                          <Avatar
                            src={member.avatar}
                            name={member.name}
                            role={member.role}
                            level={member.level}
                            className="w-8 h-8 rounded-[6px] object-cover"
                          />
                          <div>
                            <div className="text-xs font-[475] text-[#032125]">{member.name}</div>
                            <div className="text-[11px] text-[#437278] font-mono">
                              {member.role === 'TEAM_LEAD' ? 'Team Lead BA' : `${member.level} BA`}
                            </div>
                          </div>
                        </div>

                        {already ? (
                          <span className="px-2 py-0.5 rounded-[2px] text-[10px] font-[475] bg-[#e2f4ff] text-[#123a88] border border-[#a1c2c6]">
                            Exists · Will skip ({already.status})
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-[2px] text-[10px] font-[475] bg-[#eafde8] text-[#032125] border border-[#abffae]">
                            New Draft
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}

              <p className="text-[11px] text-[#437278] leading-relaxed">
                Each new scorecard starts as a clean <span className="font-mono text-[#032125]">Draft</span> with all 27 standard KPI criteria and the existing role-level weight matrix.
              </p>
            </div>
          </div>

          {/* Footer */}
          <div className="px-6 py-4 bg-white border-t border-[#ebebeb] flex items-center justify-between">
            <div className="text-[11px] text-[#354d51] font-mono">
              {newUsersToCreate.length > 0
                ? `${newUsersToCreate.length} new scorecard(s) ready`
                : 'No new scorecards to add'}
            </div>
            <div className="flex items-center space-x-2.5">
              <button
                type="button"
                onClick={onClose}
                className="rounded-full px-4 py-2 bg-white hover:bg-[#fafafa] text-[#032125] border border-[#ebebeb] text-xs font-[475] transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || !targetPeriod || newUsersToCreate.length === 0}
                className="rounded-full px-5 py-2 bg-[#abffae] hover:bg-[#96f599] text-[#032125] border border-[#0b363b] text-xs font-[475] transition-all flex items-center space-x-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed hover:shadow-glow-verdant"
              >
                <CalendarPlus className="w-3.5 h-3.5" />
                <span>
                  {submitting
                    ? 'Creating...'
                    : isEmployee
                    ? `Create My ${targetPeriod} KPI`
                    : `Create ${targetPeriod} (${newUsersToCreate.length})`}
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

