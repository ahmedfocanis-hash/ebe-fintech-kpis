import { db } from './db.js';
import { KPIS } from './taxonomy.js';

export const CAIRO_TIMEZONE = 'Africa/Cairo';
export const AUTO_CYCLE_ACTIVATION_ISO = '2027-02-28T00:00:00.000Z';
export const LEGACY_UNENFORCED_PERIODS = new Set(['Q3 2026', 'Q4 2026']);

// Maps quarter number (1..4) to its starting month (Mar, Jun, Sep, Dec)
const QUARTER_TO_MONTH = {
  1: 3,
  2: 6,
  3: 9,
  4: 12,
};

const MONTH_TO_QUARTER = {
  3: 1,
  6: 2,
  9: 3,
  12: 4,
};

const cairoPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: CAIRO_TIMEZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const cairoDisplayDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: CAIRO_TIMEZONE,
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

/**
 * Returns { year, month, day, hour, minute, second } in Africa/Cairo timezone.
 */
export function getCairoDateParts(date = new Date()) {
  const parts = cairoPartsFormatter.formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

/**
 * DST-safe conversion of a Cairo local wall-clock boundary (00:00:00.000 or 23:59:59.999)
 * into a UTC ISO-8601 timestamp string.
 */
export function getCairoBoundaryUtcIso(year, month, day, endOfDay = false) {
  const hour = endOfDay ? 23 : 0;
  const minute = endOfDay ? 59 : 0;
  const second = endOfDay ? 59 : 0;
  const ms = endOfDay ? 999 : 0;
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, ms);

  let guess = targetAsUtc;
  for (let i = 0; i < 4; i++) {
    const parts = getCairoDateParts(new Date(guess));
    const asUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      ms
    );
    const offsetMs = asUtc - guess;
    const next = targetAsUtc - offsetMs;
    if (next === guess) break;
    guess = next;
  }

  return new Date(guess).toISOString();
}

/**
 * Formats a UTC ISO string into a readable Africa/Cairo date label (e.g. "Mar 20, 2027").
 */
export function formatCairoDate(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  return cairoDisplayDateFormatter.format(d);
}

/**
 * Parses a standard "Q[1-4] YYYY" period label.
 */
export function parseQuarterPeriod(period) {
  const match = String(period || '').trim().match(/^Q([1-4])\s+(\d{4})$/i);
  if (!match) return null;
  const quarter = Number(match[1]);
  const year = Number(match[2]);
  return {
    quarter,
    year,
    month: QUARTER_TO_MONTH[quarter],
    period: `Q${quarter} ${year}`,
  };
}

/**
 * Returns the next scheduled cycle after a given (year, quarter).
 */
export function getNextScheduledCycleAfter(year, quarter) {
  const nextQuarter = quarter >= 4 ? 1 : quarter + 1;
  const nextYear = quarter >= 4 ? year + 1 : year;
  const nextMonth = QUARTER_TO_MONTH[nextQuarter];
  return {
    period: `Q${nextQuarter} ${nextYear}`,
    year: nextYear,
    quarter: nextQuarter,
    month: nextMonth,
    opensAt: getCairoBoundaryUtcIso(nextYear, nextMonth, 1, false),
    closesAt: getCairoBoundaryUtcIso(nextYear, nextMonth, 20, true),
  };
}

/**
 * Determines the most recent scheduled cycle that has already started on or before `now`
 * in Africa/Cairo timezone.
 *
 * Schedule:
 *   Months 3, 4, 5   -> Q1 YYYY (opened Mar 1, closes Mar 20)
 *   Months 6, 7, 8   -> Q2 YYYY (opened Jun 1, closes Jun 20)
 *   Months 9, 10, 11 -> Q3 YYYY (opened Sep 1, closes Sep 20)
 *   Month 12         -> Q4 YYYY (opened Dec 1, closes Dec 20)
 *   Months 1, 2      -> Q4 (YYYY - 1) (opened Dec 1 prev year, closes Dec 20 prev year)
 */
export function getCurrentScheduledCycle(now = new Date()) {
  const { year, month } = getCairoDateParts(now);

  let cycleYear = year;
  let cycleMonth;
  if (month >= 3 && month <= 5) {
    cycleMonth = 3;
  } else if (month >= 6 && month <= 8) {
    cycleMonth = 6;
  } else if (month >= 9 && month <= 11) {
    cycleMonth = 9;
  } else if (month === 12) {
    cycleMonth = 12;
  } else {
    // January & February belong to previous year's Q4 cycle
    cycleYear = year - 1;
    cycleMonth = 12;
  }

  const quarter = MONTH_TO_QUARTER[cycleMonth];
  const period = `Q${quarter} ${cycleYear}`;
  const opensAt = getCairoBoundaryUtcIso(cycleYear, cycleMonth, 1, false);
  const closesAt = getCairoBoundaryUtcIso(cycleYear, cycleMonth, 20, true);
  const next = getNextScheduledCycleAfter(cycleYear, cycleMonth ? quarter : 1);

  const nowMs = now.getTime();
  const opensMs = Date.parse(opensAt);
  const closesMs = Date.parse(closesAt);
  const isPastDeadline = nowMs > closesMs;
  const isSubmissionOpen = nowMs >= opensMs && nowMs <= closesMs;

  return {
    period,
    year: cycleYear,
    quarter,
    month: cycleMonth,
    opensAt,
    closesAt,
    nextCyclePeriod: next.period,
    nextCycleOpensAt: next.opensAt,
    nextCycleClosesAt: next.closesAt,
    isSubmissionOpen,
    isPastDeadline,
  };
}

/**
 * Computes window & deadline enforcement metadata for any KPI cycle period.
 * Legacy cycles (Q3 2026, Q4 2026) do NOT enforce the 20-day lock unless
 * `cycleMetaRow.closes_at_override` is explicitly set.
 */
export function getCycleWindow(period, cycleMetaRow = null, now = new Date()) {
  const normalizedPeriod = String(period || '').trim();
  const parsed = parseQuarterPeriod(normalizedPeriod);

  let opensAt = cycleMetaRow?.opens_at || null;
  let closesAt = cycleMetaRow?.closes_at || null;

  if (parsed) {
    if (!opensAt) {
      opensAt = getCairoBoundaryUtcIso(parsed.year, parsed.month, 1, false);
    }
    if (!closesAt) {
      closesAt = getCairoBoundaryUtcIso(parsed.year, parsed.month, 20, true);
    }
  }

  const hasOverride = Boolean(cycleMetaRow?.closes_at_override);
  const effectiveClosesAt = hasOverride ? cycleMetaRow.closes_at_override : closesAt;
  const isLegacyUnenforced = LEGACY_UNENFORCED_PERIODS.has(normalizedPeriod.toUpperCase());
  const enforceDeadline = hasOverride || !isLegacyUnenforced;

  const nowMs = now.getTime();
  const opensMs = opensAt ? Date.parse(opensAt) : null;
  const closesMs = effectiveClosesAt ? Date.parse(effectiveClosesAt) : null;

  const isPastDeadline = Boolean(closesMs !== null && nowMs > closesMs);
  const hasOpened = Boolean(opensMs === null || nowMs >= opensMs);

  let isSubmissionOpen;
  if (!enforceDeadline) {
    isSubmissionOpen = hasOpened;
  } else {
    isSubmissionOpen = hasOpened && !isPastDeadline;
  }

  let daysRemaining = null;
  if (closesMs !== null && !isPastDeadline && hasOpened) {
    daysRemaining = Math.max(0, Math.ceil((closesMs - nowMs) / (24 * 60 * 60 * 1000)));
  } else if (isPastDeadline) {
    daysRemaining = 0;
  }

  return {
    period: normalizedPeriod,
    opensAt,
    closesAt: effectiveClosesAt,
    opensAtLabel: formatCairoDate(opensAt),
    closesAtLabel: formatCairoDate(effectiveClosesAt),
    isSubmissionOpen,
    isPastDeadline,
    daysRemaining,
    enforceDeadline,
    hasOverride,
    timezone: CAIRO_TIMEZONE,
  };
}

/**
 * Convenience helper to fetch a single period's metadata row from kpi_cycles.
 */
export async function getCycleMeta(period, database = db) {
  if (!period) return null;
  try {
    return await database.get(
      `SELECT period, opens_at, closes_at, closes_at_override, created_by, created_at
       FROM kpi_cycles
       WHERE LOWER(TRIM(period)) = LOWER(TRIM(?))
       LIMIT 1`,
      [period]
    );
  } catch (err) {
    return null;
  }
}

/**
 * Convenience helper to fetch all metadata rows indexed by uppercase trimmed period.
 */
export async function getCycleMetaMap(database = db) {
  const map = new Map();
  try {
    const rows = await database.all(
      `SELECT period, opens_at, closes_at, closes_at_override, created_by, created_at
       FROM kpi_cycles`
    );
    for (const row of rows) {
      map.set(String(row.period || '').trim().toUpperCase(), row);
    }
  } catch (err) {
    // Table may not exist yet in legacy isolated environments
  }
  return map;
}

// Single-flight in-memory guard & short TTL cache (keyed by period)
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const inFlightByPeriod = new Map();
const verifiedCacheByPeriod = new Map();

export function resetCycleSchedulerCache() {
  inFlightByPeriod.clear();
  verifiedCacheByPeriod.clear();
}

/**
 * Ensures the currently active scheduled KPI cycle exists in the database.
 * - No-op for any cycle whose `opensAt` is before 2027-02-28T00:00:00.000Z (activation begins with Q1 2027).
 * - Never modifies existing scorecards or backfills historical cycles.
 * - Safe under concurrent invocations across serverless containers via UNIQUE index idx_scorecards_user_period.
 */
export async function ensureCurrentScheduledCycle({
  now = new Date(),
  trigger = 'auto',
  database = db,
  useCache = database === db,
} = {}) {
  const scheduled = getCurrentScheduledCycle(now);
  const { period, opensAt, closesAt } = scheduled;

  // Activation guard: only auto-create cycles starting with Q1 2027 (2027-03-01 00:00 Africa/Cairo)
  if (Date.parse(opensAt) < Date.parse(AUTO_CYCLE_ACTIVATION_ISO)) {
    return {
      period,
      opensAt,
      closesAt,
      trigger,
      activated: false,
      reason: 'Before auto-cycle activation date (starts Q1 2027 on 2027-03-01 Africa/Cairo)',
      created: [],
      skipped: [],
    };
  }

  // Short-circuit via TTL cache when running on default live DB
  if (useCache) {
    const cached = verifiedCacheByPeriod.get(period);
    if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
      return {
        ...cached.result,
        cached: true,
        trigger,
      };
    }

    const inFlight = inFlightByPeriod.get(period);
    if (inFlight) {
      return inFlight;
    }
  }

  const runWork = async () => {
    // 1. Upsert cycle metadata row (never overwriting closes_at_override)
    await database.run(
      `INSERT OR IGNORE INTO kpi_cycles (period, opens_at, closes_at, closes_at_override, created_by, created_at)
       VALUES (?, ?, ?, NULL, ?, CURRENT_TIMESTAMP)`,
      [period, opensAt, closesAt, `system:${trigger}`]
    );

    // 2. Fetch eligible evaluated users dynamically (EMPLOYEE & TEAM_LEAD; excludes EXECUTIVE_AUDITOR)
    const eligibleUsers = await database.all(`
      SELECT id, name, email, role, level
      FROM users
      WHERE role IN ('EMPLOYEE', 'TEAM_LEAD')
      ORDER BY CASE role WHEN 'TEAM_LEAD' THEN 1 ELSE 2 END, id ASC
    `);

    // 3. Load KPI definitions from DB (fallback to static taxonomy)
    let kpiRows = await database.all(`SELECT id FROM kpis ORDER BY category_id ASC, order_idx ASC`);
    if (!kpiRows || kpiRows.length === 0) {
      kpiRows = KPIS.map(k => ({ id: k.id }));
    }

    const created = [];
    const skipped = [];

    for (const user of eligibleUsers) {
      const existing = await database.get(
        `SELECT id, status FROM scorecards
         WHERE user_id = ? AND LOWER(TRIM(period)) = LOWER(TRIM(?))
         LIMIT 1`,
        [user.id, period]
      );

      if (existing) {
        skipped.push({
          user_id: Number(user.id),
          name: user.name,
          scorecard_id: Number(existing.id),
          status: existing.status,
        });
        continue;
      }

      let newScorecardId = null;
      let insertedNew = false;

      try {
        const scRes = await database.run(
          `INSERT INTO scorecards (
            user_id, period, status, self_submitted_at, reviewed_at, audited_at, manager_id,
            self_composite_score, final_composite_score, tier, overall_manager_notes
          ) VALUES (?, ?, 'Draft', null, null, null, null, 0.00, 0.00, 'Pending', '')`,
          [user.id, period]
        );
        newScorecardId = Number(scRes.lastInsertRowid);
        insertedNew = true;
      } catch (insertErr) {
        const isUniqueViolation =
          insertErr?.code === 'SQLITE_CONSTRAINT' ||
          insertErr?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
          /UNIQUE constraint failed/i.test(String(insertErr?.message || ''));

        if (isUniqueViolation) {
          const racedRow = await database.get(
            `SELECT id, status FROM scorecards
             WHERE user_id = ? AND LOWER(TRIM(period)) = LOWER(TRIM(?))
             LIMIT 1`,
            [user.id, period]
          );
          skipped.push({
            user_id: Number(user.id),
            name: user.name,
            scorecard_id: racedRow ? Number(racedRow.id) : null,
            status: racedRow?.status ?? 'Draft',
          });
          continue;
        }
        throw insertErr;
      }

      if (insertedNew && newScorecardId) {
        const itemStmts = kpiRows.map(kpi => ({
          sql: `INSERT INTO scorecard_items (scorecard_id, kpi_id, self_score, manager_score, manager_notes, auditor_comment)
                VALUES (?, ?, 0, 0, '', null)`,
          args: [newScorecardId, Number(kpi.id)],
        }));
        await database.batch(itemStmts);

        await database.run(
          `INSERT INTO audit_logs (scorecard_id, author_id, author_name, action, comment, created_at)
           VALUES (?, NULL, 'System Auto-Scheduler', 'CYCLE_CREATED', ?, CURRENT_TIMESTAMP)`,
          [
            newScorecardId,
            `Automatically initialized ${period} KPI scorecard (${kpiRows.length} criteria, window ${formatCairoDate(opensAt)} – ${formatCairoDate(closesAt)} Africa/Cairo, trigger: ${trigger}).`,
          ]
        );

        created.push({
          user_id: Number(user.id),
          name: user.name,
          scorecard_id: newScorecardId,
          period,
          status: 'Draft',
        });
      }
    }

    const result = {
      period,
      opensAt,
      closesAt,
      trigger,
      activated: true,
      created,
      skipped,
    };

    if (useCache) {
      verifiedCacheByPeriod.set(period, { checkedAt: Date.now(), result });
    }

    return result;
  };

  if (useCache) {
    const promise = runWork().finally(() => {
      inFlightByPeriod.delete(period);
    });
    inFlightByPeriod.set(period, promise);
    return promise;
  }

  return runWork();
}
