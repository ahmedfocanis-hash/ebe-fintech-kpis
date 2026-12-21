import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { db } from './db.js';
import { CATEGORIES, KPIS, CATEGORY_WEIGHTS } from './taxonomy.js';
import { calculateScorecard } from './calculator.js';
import { seedDatabase } from './seed.js';
import { writeProductionLog } from './logger.js';

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'ebe_fintech_kpi_jwt_secret_2026_prod';

// Rate Limiter: Max 15 login attempts per 15 minutes per IP
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { success: false, message: 'Too many login attempts from this IP, please try again in 15 minutes' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Middleware: Authenticate JWT Token
export function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid or expired authentication token' });
  }
}

// GET /api/users - Get all users (requires authentication)
router.get('/users', authenticateToken, async (req, res) => {
  try {
    const users = await db.all(`
      SELECT id, email, name, role, level, department, title, avatar
      FROM users
      ORDER BY 
        CASE role 
          WHEN 'TEAM_LEAD' THEN 1 
          WHEN 'EXECUTIVE_AUDITOR' THEN 2 
          ELSE 3 
        END,
        id ASC
    `);
    res.json({ success: true, users });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/auth/login - Secure login with mandatory email + password bcrypt verification
router.post('/auth/login', loginLimiter, async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(401).json({ success: false, message: 'Email and password are required' });
    }

    const user = await db.get(`
      SELECT id, email, name, role, level, department, title, avatar, password, password_hash
      FROM users 
      WHERE LOWER(TRIM(email)) = LOWER(?)
    `, [email]);

    if (!user) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const hashToCompare = user.password_hash || user.password;
    if (!hashToCompare) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    const isMatch = await bcrypt.compare(password, hashToCompare);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    // Generate signed JWT token valid for 24 hours
    const tokenPayload = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      level: user.level
    };

    const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: '24h' });

    // Omit sensitive password fields
    const { password: _, password_hash: __, ...userData } = user;
    res.json({ success: true, token, user: userData });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/taxonomy - Categories, KPIs, Weights (Public reference)
router.get('/taxonomy', (req, res) => {
  res.json({
    success: true,
    categories: CATEGORIES,
    kpis: KPIS,
    weights: CATEGORY_WEIGHTS
  });
});

// Helper: sort period strings like "Q4 2026" chronologically descending
function parsePeriodSortKey(period) {
  if (!period) return { year: 0, quarter: 0, label: '' };
  const match = String(period).trim().match(/^Q([1-4])\s*(\d{4})$/i);
  if (match) {
    return { year: Number(match[2]), quarter: Number(match[1]), label: String(period).trim() };
  }
  const yearMatch = String(period).match(/(\d{4})/);
  return { year: yearMatch ? Number(yearMatch[1]) : 0, quarter: 0, label: String(period).trim() };
}

function comparePeriodsDesc(a, b) {
  const ka = parsePeriodSortKey(a.period || a);
  const kb = parsePeriodSortKey(b.period || b);
  if (kb.year !== ka.year) return kb.year - ka.year;
  if (kb.quarter !== ka.quarter) return kb.quarter - ka.quarter;
  return String(kb.label).localeCompare(String(ka.label));
}

function computeNextPeriod(latestPeriod) {
  const match = String(latestPeriod || '').trim().match(/^Q([1-4])\s*(\d{4})$/i);
  if (!match) {
    const now = new Date();
    const q = Math.floor(now.getMonth() / 3) + 1;
    return `Q${q} ${now.getFullYear()}`;
  }
  let q = Number(match[1]);
  let year = Number(match[2]);
  if (q >= 4) {
    q = 1;
    year += 1;
  } else {
    q += 1;
  }
  return `Q${q} ${year}`;
}

// GET /api/periods - List all existing KPI cycles with counts (history preserved)
router.get('/periods', authenticateToken, async (req, res) => {
  try {
    const rows = await db.all(`
      SELECT
        s.period,
        COUNT(*) as total_scorecards,
        SUM(CASE WHEN s.status = 'Draft' THEN 1 ELSE 0 END) as draft_count,
        SUM(CASE WHEN s.status = 'Submitted' THEN 1 ELSE 0 END) as submitted_count,
        SUM(CASE WHEN s.status = 'Reviewed' THEN 1 ELSE 0 END) as reviewed_count,
        SUM(CASE WHEN s.status = 'Audited' THEN 1 ELSE 0 END) as audited_count,
        SUM(CASE WHEN s.status = 'Needs Revision' THEN 1 ELSE 0 END) as needs_revision_count,
        MAX(s.id) as latest_id
      FROM scorecards s
      GROUP BY s.period
    `);

    const periods = rows
      .map(r => ({
        period: r.period,
        total_scorecards: Number(r.total_scorecards) || 0,
        draft_count: Number(r.draft_count) || 0,
        submitted_count: Number(r.submitted_count) || 0,
        reviewed_count: Number(r.reviewed_count) || 0,
        audited_count: Number(r.audited_count) || 0,
        needs_revision_count: Number(r.needs_revision_count) || 0,
        latest_id: Number(r.latest_id) || 0
      }))
      .sort(comparePeriodsDesc);

    const existingUserPeriods = await db.all(`
      SELECT user_id, period, id, status FROM scorecards ORDER BY id DESC
    `);

    const defaultPeriod = periods.length > 0 ? periods[0].period : 'Q4 2026';
    const suggestedNextPeriod = periods.length > 0 ? computeNextPeriod(periods[0].period) : 'Q4 2026';

    res.json({
      success: true,
      periods,
      defaultPeriod,
      suggestedNextPeriod,
      userPeriodMap: existingUserPeriods
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function normalizeAndValidatePeriod(rawPeriod) {
  const collapsed = String(rawPeriod || '').trim().replace(/\s+/g, ' ');
  if (!collapsed || collapsed.length < 2 || collapsed.length > 40) {
    return { valid: false, message: 'Please provide a valid KPI cycle name (e.g. "Q4 2026").' };
  }
  if (/^Q[1-4]$/i.test(collapsed)) {
    return { valid: false, message: 'Quarter label must include a 4-digit year (e.g. "Q4 2026").' };
  }
  const quarterMatch = collapsed.match(/^Q([1-4])\s*(\d{4})$/i);
  if (quarterMatch) {
    return { valid: true, period: `Q${quarterMatch[1]} ${quarterMatch[2]}` };
  }
  return { valid: true, period: collapsed };
}

// POST /api/scorecards/cycles - Create a new KPI cycle (idempotent, NEVER clears history)
router.post('/scorecards/cycles', authenticateToken, async (req, res) => {
  try {
    const rawPeriod = req.body?.period;
    const requestedUserIds = req.body?.userIds;

    const normalized = normalizeAndValidatePeriod(rawPeriod);
    if (!normalized.valid) {
      return res.status(400).json({
        success: false,
        message: normalized.message
      });
    }
    const cleanPeriod = normalized.period;

    // Fetch all eligible evaluated users (EMPLOYEE and TEAM_LEAD)
    const eligibleUsers = await db.all(`
      SELECT id, name, email, role, level
      FROM users
      WHERE role IN ('EMPLOYEE', 'TEAM_LEAD')
      ORDER BY CASE role WHEN 'TEAM_LEAD' THEN 1 ELSE 2 END, id ASC
    `);

    let targetUsers = [];
    if (req.user.role === 'EMPLOYEE') {
      // Any employee can create their own scorecard for the new cycle
      const selfUser = eligibleUsers.find(u => Number(u.id) === Number(req.user.id));
      if (!selfUser) {
        return res.status(403).json({ success: false, message: 'User account is not eligible for KPI scorecards.' });
      }
      targetUsers = [selfUser];
    } else {
      // Team Lead and Executive Auditors can create for all or selected evaluated members
      if (Array.isArray(requestedUserIds) && requestedUserIds.length > 0) {
        const idSet = new Set(requestedUserIds.map(id => Number(id)));
        targetUsers = eligibleUsers.filter(u => idSet.has(Number(u.id)));
      } else {
        targetUsers = eligibleUsers;
      }
    }

    if (targetUsers.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No eligible team members selected for this KPI cycle.'
      });
    }

    // Load KPI definitions from DB (fallback to taxonomy if needed)
    let kpiRows = await db.all(`SELECT id FROM kpis ORDER BY category_id ASC, order_idx ASC`);
    if (!kpiRows || kpiRows.length === 0) {
      kpiRows = KPIS.map(k => ({ id: k.id }));
    }

    const created = [];
    const skipped = [];

    for (const user of targetUsers) {
      // Strict history-preservation guard: never overwrite or duplicate an existing (user_id, period)
      const existing = await db.get(
        `SELECT id, status FROM scorecards WHERE user_id = ? AND LOWER(TRIM(period)) = LOWER(TRIM(?)) LIMIT 1`,
        [user.id, cleanPeriod]
      );

      if (existing) {
        skipped.push({
          user_id: user.id,
          name: user.name,
          scorecard_id: existing.id,
          status: existing.status
        });
        continue;
      }

      let scRes;
      try {
        scRes = await db.run(
          `INSERT INTO scorecards (
            user_id, period, status, self_submitted_at, reviewed_at, audited_at, manager_id,
            self_composite_score, final_composite_score, tier, overall_manager_notes
          ) VALUES (?, ?, 'Draft', null, null, null, null, 0.00, 0.00, 'Pending', '')`,
          [user.id, cleanPeriod]
        );
      } catch (insertErr) {
        const isUniqueViolation =
          insertErr?.code === 'SQLITE_CONSTRAINT' ||
          insertErr?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
          /UNIQUE constraint failed/i.test(String(insertErr?.message || ''));

        if (isUniqueViolation) {
          const racedRow = await db.get(
            `SELECT id, status FROM scorecards WHERE user_id = ? AND LOWER(TRIM(period)) = LOWER(TRIM(?)) LIMIT 1`,
            [user.id, cleanPeriod]
          );
          skipped.push({
            user_id: user.id,
            name: user.name,
            scorecard_id: racedRow?.id ?? null,
            status: racedRow?.status ?? 'Draft'
          });
          continue;
        }
        throw insertErr;
      }

      const newScorecardId = Number(scRes.lastInsertRowid);

      const itemStmts = kpiRows.map(kpi => ({
        sql: `INSERT INTO scorecard_items (scorecard_id, kpi_id, self_score, manager_score, manager_notes, auditor_comment)
              VALUES (?, ?, 0, 0, '', null)`,
        args: [newScorecardId, kpi.id]
      }));
      await db.batch(itemStmts);

      await db.run(
        `INSERT INTO audit_logs (scorecard_id, author_id, author_name, action, comment, created_at)
         VALUES (?, ?, ?, 'CYCLE_CREATED', ?, CURRENT_TIMESTAMP)`,
        [
          newScorecardId,
          req.user.id,
          req.user.name || 'Portal User',
          `Initialized ${cleanPeriod} KPI scorecard with ${kpiRows.length} criteria. Previous cycles preserved as history.`
        ]
      );

      created.push({
        user_id: user.id,
        name: user.name,
        scorecard_id: newScorecardId,
        period: cleanPeriod,
        status: 'Draft'
      });
    }

    req._transitionLogged = true;
    writeProductionLog(
      `KPI cycle '${cleanPeriod}' triggered by ${req.user.name}: ${created.length} created, ${skipped.length} skipped (history preserved)`,
      req,
      201
    );

    const alreadyExists = created.length === 0 && skipped.length > 0;
    const message = alreadyExists
      ? `${cleanPeriod} scorecards already exist for the selected member(s). Existing history was preserved.`
      : `Created ${created.length} new ${cleanPeriod} scorecard(s)${skipped.length > 0 ? ` (${skipped.length} existing skipped)` : ''}. Previous cycles remain untouched.`;

    res.status(alreadyExists ? 200 : 201).json({
      success: true,
      period: cleanPeriod,
      created,
      skipped,
      alreadyExists,
      message
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/scorecards - List scorecards with RBAC filtering
router.get('/scorecards', authenticateToken, async (req, res) => {
  try {
    const { status, level, search, period } = req.query;

    const params = [];
    let latestSubquery = `SELECT MAX(id) FROM scorecards`;
    if (period && period !== 'All') {
      latestSubquery += ` WHERE period = ?`;
      params.push(period);
    }
    latestSubquery += ` GROUP BY user_id`;

    let query = `
      SELECT 
        s.id, s.user_id, s.period, s.status, s.self_submitted_at, s.reviewed_at, s.audited_at,
        s.manager_id, 
        COALESCE(s.self_composite_score, 0.0) as self_composite_score, 
        COALESCE(s.final_composite_score, 0.0) as final_composite_score, 
        COALESCE(s.tier, 'Pending') as tier, 
        s.overall_manager_notes,
        s.updated_at,
        u.name as employee_name, u.email as employee_email, u.level as employee_level,
        u.title as employee_title, u.avatar as employee_avatar, u.role as employee_role,
        m.name as manager_name
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      LEFT JOIN users m ON s.manager_id = m.id
      WHERE s.id IN (${latestSubquery})
    `;

    // RBAC:
    if (req.user.role === 'TEAM_LEAD') {
      // Explicitly fetch ALL scorecards for ALL employees (where user role is 'EMPLOYEE'),
      // plus the Team Lead's own scorecard (for self-assessment tab), regardless of their current status!
      query += ` AND (u.role = 'EMPLOYEE' OR s.user_id = ?)`;
      params.push(req.user.id);
    } else if (req.user.role === 'EMPLOYEE') {
      // Ensure the employee's fetch query returns their scorecard safely in ALL statuses ('Draft', 'Submitted', 'Reviewed', 'Needs Revision', 'Audited')
      query += ` AND s.user_id = ?`;
      params.push(req.user.id);
    } else {
      // For Executive Auditors or others, apply status filter if passed
      if (status && status !== 'All') {
        query += ` AND s.status = ?`;
        params.push(status);
      }
    }

    if (level && level !== 'All') {
      query += ` AND u.level = ?`;
      params.push(level);
    }

    if (search) {
      query += ` AND (u.name LIKE ? OR u.email LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`);
    }

    query += ` ORDER BY s.final_composite_score DESC, s.id ASC`;

    const scorecards = await db.all(query, params);
    res.json({ success: true, scorecards });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/scorecards/user/:userId - Get employee's active scorecard (optionally by period) with RBAC
router.get('/scorecards/user/:userId', authenticateToken, async (req, res) => {
  try {
    const targetUserId = Number(req.params.userId);
    const { period } = req.query;

    // RBAC: Employee can only view their own scorecard
    if (req.user.role === 'EMPLOYEE' && req.user.id !== targetUserId) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only view your own scorecard' });
    }

    const params = [targetUserId];
    let periodClause = '';
    if (period && period !== 'All') {
      periodClause = ' AND s.period = ?';
      params.push(period);
    }

    const scorecard = await db.get(`
      SELECT 
        s.*,
        COALESCE(s.self_composite_score, 0.0) as self_composite_score,
        COALESCE(s.final_composite_score, 0.0) as final_composite_score,
        COALESCE(s.tier, 'Pending') as tier,
        u.name as employee_name, u.email as employee_email, u.level as employee_level,
        u.title as employee_title, u.avatar as employee_avatar, u.role as employee_role, u.department,
        m.name as manager_name
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      LEFT JOIN users m ON s.manager_id = m.id
      WHERE s.user_id = ?${periodClause}
      ORDER BY s.id DESC
      LIMIT 1
    `, params);

    if (!scorecard) {
      return res.status(404).json({
        success: false,
        notFoundForPeriod: Boolean(period),
        period: period || null,
        message: period
          ? `No scorecard found for period ${period}`
          : 'Scorecard not found for user'
      });
    }

    // Get Items
    const items = await db.all(`
      SELECT 
        si.*,
        COALESCE(si.self_score, 0) as self_score,
        COALESCE(si.manager_score, 0) as manager_score,
        k.code, k.title, k.tooltip, k.category_id, k.order_idx
      FROM scorecard_items si
      JOIN kpis k ON si.kpi_id = k.id
      WHERE si.scorecard_id = ?
      ORDER BY k.category_id ASC, k.order_idx ASC
    `, [scorecard.id]);

    // Dynamic Calculations
    const calculations = calculateScorecard(
      scorecard.employee_level, 
      items, 
      scorecard.status === 'Draft' || scorecard.status === 'Submitted' ? 'self' : 'manager'
    );
    const selfCalculations = calculateScorecard(scorecard.employee_level, items, 'self');
    const managerCalculations = calculateScorecard(scorecard.employee_level, items, 'manager');

    // Get Audit Logs
    const auditLogs = await db.all(`
      SELECT * FROM audit_logs WHERE scorecard_id = ? ORDER BY created_at ASC
    `, [scorecard.id]);

    res.json({
      success: true,
      scorecard: {
        ...scorecard,
        items,
        calculations,
        selfCalculations,
        managerCalculations,
        auditLogs
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/scorecards/:id - Detailed Scorecard with RBAC
router.get('/scorecards/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const scorecard = await db.get(`
      SELECT 
        s.*,
        COALESCE(s.self_composite_score, 0.0) as self_composite_score,
        COALESCE(s.final_composite_score, 0.0) as final_composite_score,
        COALESCE(s.tier, 'Pending') as tier,
        u.name as employee_name, u.email as employee_email, u.level as employee_level,
        u.title as employee_title, u.avatar as employee_avatar, u.role as employee_role, u.department,
        m.name as manager_name
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      LEFT JOIN users m ON s.manager_id = m.id
      WHERE s.id = ?
    `, [id]);

    if (!scorecard) {
      return res.status(404).json({ success: false, message: 'Scorecard not found' });
    }

    // RBAC: Employee can only view their own scorecard
    if (req.user.role === 'EMPLOYEE' && req.user.id !== scorecard.user_id) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only view your own scorecard' });
    }

    // Get Items
    const items = await db.all(`
      SELECT 
        si.*,
        COALESCE(si.self_score, 0) as self_score,
        COALESCE(si.manager_score, 0) as manager_score,
        k.code, k.title, k.tooltip, k.category_id, k.order_idx
      FROM scorecard_items si
      JOIN kpis k ON si.kpi_id = k.id
      WHERE si.scorecard_id = ?
      ORDER BY k.category_id ASC, k.order_idx ASC
    `, [scorecard.id]);

    // Dynamic Calculations
    const calculations = calculateScorecard(
      scorecard.employee_level, 
      items, 
      scorecard.status === 'Draft' || scorecard.status === 'Submitted' ? 'self' : 'manager'
    );
    const selfCalculations = calculateScorecard(scorecard.employee_level, items, 'self');
    const managerCalculations = calculateScorecard(scorecard.employee_level, items, 'manager');

    // Get Audit Logs
    const auditLogs = await db.all(`
      SELECT * FROM audit_logs WHERE scorecard_id = ? ORDER BY created_at ASC
    `, [scorecard.id]);

    res.json({
      success: true,
      scorecard: {
        ...scorecard,
        items,
        calculations,
        selfCalculations,
        managerCalculations,
        auditLogs
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/scorecards/:id/self-ratings - Save Draft Self Ratings with RBAC
router.put('/scorecards/:id/self-ratings', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { items } = req.body;

    const scorecard = await db.get(`
      SELECT s.*, u.level as employee_level
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      WHERE s.id = ?
    `, [id]);

    if (!scorecard) {
      return res.status(404).json({ success: false, message: 'Scorecard not found' });
    }

    // RBAC: User must own the scorecard
    if (req.user.id !== scorecard.user_id) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only modify your own self-ratings' });
    }

    if (scorecard.status === 'Reviewed' || scorecard.status === 'Audited') {
      return res.status(400).json({ success: false, message: 'Cannot modify self-ratings after manager review is finalized.' });
    }

    if (items && Array.isArray(items) && items.length > 0) {
      const batchStmts = items.map(item => ({
        sql: `UPDATE scorecard_items SET self_score = ? WHERE scorecard_id = ? AND kpi_id = ?`,
        args: [Number(item.self_score) || 0, id, item.kpi_id]
      }));
      await db.batch(batchStmts);
    }

    // Recalculate self score
    const updatedItems = await db.all(`SELECT * FROM scorecard_items WHERE scorecard_id = ?`, [id]);
    const selfCalc = calculateScorecard(scorecard.employee_level, updatedItems, 'self');

    await db.run(`
      UPDATE scorecards
      SET self_composite_score = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [selfCalc.composite_score, id]);

    res.json({
      success: true,
      message: 'Self-ratings saved successfully',
      self_composite_score: selfCalc.composite_score,
      selfCalculations: selfCalc
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/scorecards/:id/submit - Submit for Review with RBAC
router.post('/scorecards/:id/submit', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { items, authorName, authorId } = req.body;

    const scorecard = await db.get(`
      SELECT s.*, u.level as employee_level, u.name as employee_name, u.role as employee_role
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      WHERE s.id = ?
    `, [id]);

    if (!scorecard) {
      return res.status(404).json({ success: false, message: 'Scorecard not found' });
    }

    // RBAC: User must own the scorecard
    if (req.user.id !== scorecard.user_id) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only submit your own scorecard' });
    }

    // Save any pending items first if provided
    if (items && Array.isArray(items) && items.length > 0) {
      const batchStmts = items.map(item => ({
        sql: `UPDATE scorecard_items SET self_score = ? WHERE scorecard_id = ? AND kpi_id = ?`,
        args: [Number(item.self_score) || 0, id, item.kpi_id]
      }));
      await db.batch(batchStmts);
    }

    const currentItems = await db.all(`SELECT * FROM scorecard_items WHERE scorecard_id = ?`, [id]);
    const selfCalc = calculateScorecard(scorecard.employee_level, currentItems, 'self');

    // Update status to Submitted
    const oldStatus = scorecard.status;
    await db.run(`
      UPDATE scorecards
      SET status = 'Submitted',
          self_submitted_at = CURRENT_TIMESTAMP,
          self_composite_score = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [selfCalc.composite_score, id]);

    // Log explicit state transition to production.log and console
    req._transitionLogged = true;
    writeProductionLog(`Scorecard ${id} transitioned from ${oldStatus} to Submitted by ${scorecard.employee_name}`, req, 200);

    // Insert audit log
    const isLeadEvaluation = scorecard.employee_role === 'TEAM_LEAD' || scorecard.employee_level === 'Lead';
    const logComment = isLeadEvaluation
      ? `Submitted Team Lead self-evaluation with projected score of ${selfCalc.composite_score} to Executive Management (Ahmed Nasser & Nour Asser).`
      : `Submitted self-evaluation with projected score of ${selfCalc.composite_score} for Team Lead review.`;

    await db.run(`
      INSERT INTO audit_logs (scorecard_id, author_id, author_name, action, comment, created_at)
      VALUES (?, ?, ?, 'STATUS_CHANGE', ?, CURRENT_TIMESTAMP)
    `, [
      id,
      authorId || scorecard.user_id,
      authorName || scorecard.employee_name,
      logComment
    ]);

    res.json({
      success: true,
      message: isLeadEvaluation
        ? 'Evaluation submitted to Executive Management (Ahmed Nasser & Nour Asser)'
        : 'Scorecard submitted for Team Lead review',
      status: 'Submitted',
      self_composite_score: selfCalc.composite_score
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/scorecards/:id/manager-review - Save Manager Review with RBAC
router.put('/scorecards/:id/manager-review', authenticateToken, async (req, res) => {
  try {
    // RBAC: Team Lead or Executive Auditor only
    if (req.user.role !== 'TEAM_LEAD' && req.user.role !== 'EXECUTIVE_AUDITOR') {
      return res.status(403).json({ success: false, message: 'Forbidden: Only Team Lead or Executive Management can conduct manager reviews' });
    }

    const { id } = req.params;
    const { items, overall_manager_notes, managerId } = req.body;

    const scorecard = await db.get(`
      SELECT s.*, u.level as employee_level
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      WHERE s.id = ?
    `, [id]);

    if (!scorecard) {
      return res.status(404).json({ success: false, message: 'Scorecard not found' });
    }

    if (items && Array.isArray(items) && items.length > 0) {
      const batchStmts = items.map(item => ({
        sql: `UPDATE scorecard_items SET manager_score = ?, manager_notes = ? WHERE scorecard_id = ? AND kpi_id = ?`,
        args: [
          Number(item.manager_score) || 0,
          item.manager_notes || '',
          id,
          item.kpi_id
        ]
      }));
      await db.batch(batchStmts);
    }

    const updatedItems = await db.all(`SELECT * FROM scorecard_items WHERE scorecard_id = ?`, [id]);
    const mgrCalc = calculateScorecard(scorecard.employee_level, updatedItems, 'manager');

    await db.run(`
      UPDATE scorecards
      SET final_composite_score = ?,
          tier = ?,
          overall_manager_notes = COALESCE(?, overall_manager_notes),
          manager_id = COALESCE(?, manager_id),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [
      mgrCalc.composite_score,
      mgrCalc.tier,
      overall_manager_notes,
      managerId || req.user.id,
      id
    ]);

    req._transitionLogged = true;
    writeProductionLog(`Scorecard ${id} manager review updated by ${req.user.name || 'Ahmed Hashim'} (Score: ${mgrCalc.composite_score})`, req, 200);

    res.json({
      success: true,
      message: 'Manager review draft saved',
      final_composite_score: mgrCalc.composite_score,
      tier: mgrCalc.tier,
      managerCalculations: mgrCalc
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/scorecards/:id/finalize - Finalize & Send to Management with RBAC
router.post('/scorecards/:id/finalize', authenticateToken, async (req, res) => {
  try {
    // RBAC: Team Lead or Executive Auditor only
    if (req.user.role !== 'TEAM_LEAD' && req.user.role !== 'EXECUTIVE_AUDITOR') {
      return res.status(403).json({ success: false, message: 'Forbidden: Only Team Lead or Executive Management can finalize reviews' });
    }

    const { id } = req.params;
    const { items, overall_manager_notes, managerId, managerName } = req.body;

    const scorecard = await db.get(`
      SELECT s.*, u.level as employee_level, u.name as employee_name
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      WHERE s.id = ?
    `, [id]);

    if (!scorecard) {
      return res.status(404).json({ success: false, message: 'Scorecard not found' });
    }

    if (items && Array.isArray(items) && items.length > 0) {
      const batchStmts = items.map(item => ({
        sql: `UPDATE scorecard_items SET manager_score = ?, manager_notes = ? WHERE scorecard_id = ? AND kpi_id = ?`,
        args: [
          Number(item.manager_score) || 0,
          item.manager_notes || '',
          id,
          item.kpi_id
        ]
      }));
      await db.batch(batchStmts);
    }

    const currentItems = await db.all(`SELECT * FROM scorecard_items WHERE scorecard_id = ?`, [id]);
    const mgrCalc = calculateScorecard(scorecard.employee_level, currentItems, 'manager');

    const oldStatus = scorecard.status;
    await db.run(`
      UPDATE scorecards
      SET status = 'Reviewed',
          reviewed_at = CURRENT_TIMESTAMP,
          manager_id = ?,
          final_composite_score = ?,
          tier = ?,
          overall_manager_notes = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [
      managerId || req.user.id,
      mgrCalc.composite_score,
      mgrCalc.tier,
      overall_manager_notes || '',
      id
    ]);

    // Log explicit state transition to production.log and console
    req._transitionLogged = true;
    writeProductionLog(`Scorecard ${id} transitioned from ${oldStatus} to Reviewed by ${managerName || req.user.name || 'Ahmed Hashim'}`, req, 200);

    // Insert audit log
    await db.run(`
      INSERT INTO audit_logs (scorecard_id, author_id, author_name, action, comment, created_at)
      VALUES (?, ?, ?, 'STATUS_CHANGE', ?, CURRENT_TIMESTAMP)
    `, [
      id,
      managerId || req.user.id,
      managerName || req.user.name || 'Team Lead',
      `Official manager evaluation completed. Composite Score: ${mgrCalc.composite_score} (${mgrCalc.tier}). Forwarded to Executive Auditor.`
    ]);

    res.json({
      success: true,
      message: 'Evaluation finalized and sent to Executive Management',
      status: 'Reviewed',
      final_composite_score: mgrCalc.composite_score,
      tier: mgrCalc.tier
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/scorecards/:id/audit-comment - Executive Auditor Action with RBAC
router.post('/scorecards/:id/audit-comment', authenticateToken, async (req, res) => {
  try {
    // RBAC: Executive Auditor only
    if (req.user.role !== 'EXECUTIVE_AUDITOR') {
      return res.status(403).json({ success: false, message: 'Forbidden: Only Executive Management can record audit actions' });
    }

    const { id } = req.params;
    const { authorId, authorName, comment, action } = req.body;

    const scorecard = await db.get(`
      SELECT s.*, u.name as employee_name, u.role as employee_role, u.level as employee_level
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      WHERE s.id = ?
    `, [id]);

    if (!scorecard) {
      return res.status(404).json({ success: false, message: 'Scorecard not found' });
    }

    const oldStatus = scorecard.status;
    let newStatus = scorecard.status;
    let logAction = action || 'COMMENT';

    if (action === 'APPROVED') {
      newStatus = 'Audited';
      await db.run(`
        UPDATE scorecards
        SET status = 'Audited', audited_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [id]);
      req._transitionLogged = true;
      writeProductionLog(`Scorecard ${id} transitioned from ${oldStatus} to Audited by ${authorName || req.user.name || 'Executive Auditor'}`, req, 200);
    } else if (action === 'REVISION_REQUESTED') {
      newStatus = 'Needs Revision';
      await db.run(`
        UPDATE scorecards
        SET status = 'Needs Revision', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [id]);
      req._transitionLogged = true;
      writeProductionLog(`Scorecard ${id} transitioned from ${oldStatus} to Needs Revision by ${authorName || req.user.name || 'Executive Auditor'}`, req, 200);
    }

    await db.run(`
      INSERT INTO audit_logs (scorecard_id, author_id, author_name, action, comment, created_at)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `, [
      id,
      authorId || req.user.id,
      authorName || req.user.name || 'Executive Auditor',
      logAction,
      comment
    ]);

    res.json({
      success: true,
      message: action === 'APPROVED' 
        ? 'Scorecard approved and marked as Audited' 
        : (action === 'REVISION_REQUESTED' ? 'Revision requested and status updated to Needs Revision' : 'Audit comment recorded'),
      status: newStatus
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/scorecards/:id/auditor-review - Executive Governance & Audit Review with Per-Item Notes
router.put('/scorecards/:id/auditor-review', authenticateToken, async (req, res) => {
  try {
    // RBAC: Executive Auditor only
    if (req.user.role !== 'EXECUTIVE_AUDITOR') {
      return res.status(403).json({ success: false, message: 'Forbidden: Only Executive Management can perform auditor reviews' });
    }

    const { id } = req.params;
    const { auditor_notes, overall_comment, action, authorId, authorName } = req.body;

    const scorecard = await db.get(`
      SELECT s.*, u.name as employee_name, u.role as employee_role, u.level as employee_level
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      WHERE s.id = ?
    `, [id]);

    if (!scorecard) {
      return res.status(404).json({ success: false, message: 'Scorecard not found' });
    }

    // STRICT GUARD: Update per-criterion auditor comments ONLY (never touching manager_score or self_score!)
    if (auditor_notes && Array.isArray(auditor_notes) && auditor_notes.length > 0) {
      const batchStmts = auditor_notes.map(n => ({
        sql: `UPDATE scorecard_items SET auditor_comment = ? WHERE scorecard_id = ? AND kpi_id = ?`,
        args: [n.comment !== undefined ? n.comment : null, id, n.kpi_id]
      }));
      await db.batch(batchStmts);
    }

    const oldStatus = scorecard.status;
    let newStatus = scorecard.status;
    let logAction = action || 'COMMENT';

    if (action === 'APPROVED') {
      newStatus = 'Audited';
      await db.run(`
        UPDATE scorecards
        SET status = 'Audited', audited_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [id]);
      req._transitionLogged = true;
      writeProductionLog(`Scorecard ${id} transitioned from ${oldStatus} to Audited by ${authorName || req.user.name || 'Executive Auditor'}`, req, 200);
    } else if (action === 'REVISION_REQUESTED') {
      newStatus = 'Needs Revision';
      await db.run(`
        UPDATE scorecards
        SET status = 'Needs Revision', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [id]);
      req._transitionLogged = true;
      writeProductionLog(`Scorecard ${id} transitioned from ${oldStatus} to Needs Revision by ${authorName || req.user.name || 'Executive Auditor'}`, req, 200);
    } else {
      req._transitionLogged = true;
      writeProductionLog(`Scorecard ${id} auditor review feedback saved by ${authorName || req.user.name || 'Executive Auditor'}`, req, 200);
    }

    // Insert into audit_logs
    if (overall_comment || action === 'APPROVED' || action === 'REVISION_REQUESTED') {
      const commentText = overall_comment || (
        action === 'APPROVED' 
          ? `Final Executive Sign-Off Approval granted by ${authorName || req.user.name || 'Executive Auditor'}.`
          : `Revisions requested by ${authorName || req.user.name || 'Executive Auditor'}.`
      );

      await db.run(`
        INSERT INTO audit_logs (scorecard_id, author_id, author_name, action, comment, created_at)
        VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      `, [
        id,
        authorId || req.user.id,
        authorName || req.user.name || 'Executive Auditor',
        logAction,
        commentText
      ]);
    }

    res.json({
      success: true,
      message: action === 'APPROVED'
        ? 'Scorecard approved and signed off as Audited'
        : (action === 'REVISION_REQUESTED'
            ? 'Revisions requested and sent back to Team Lead Ahmed Hashim'
            : 'Executive audit feedback saved successfully'),
      status: newStatus
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/analytics/leaderboard - Team ranking, metrics, and tiers (scoped by period)
router.get('/analytics/leaderboard', authenticateToken, async (req, res) => {
  try {
    const { period } = req.query;
    const params = [];
    let latestSubquery = `SELECT MAX(id) FROM scorecards`;
    if (period && period !== 'All') {
      latestSubquery += ` WHERE period = ?`;
      params.push(period);
    }
    latestSubquery += ` GROUP BY user_id`;

    const scorecards = await db.all(`
      SELECT 
        s.id, s.user_id, s.period, s.status, s.self_submitted_at, s.reviewed_at, s.audited_at,
        COALESCE(s.self_composite_score, 0.0) as self_composite_score,
        COALESCE(s.final_composite_score, 0.0) as final_composite_score,
        COALESCE(s.tier, 'Pending') as tier,
        u.name as employee_name, u.email as employee_email, u.level as employee_level,
        u.title as employee_title, u.avatar as employee_avatar, u.role as employee_role
      FROM scorecards s
      JOIN users u ON s.user_id = u.id
      WHERE s.id IN (${latestSubquery})
      ORDER BY s.final_composite_score DESC, s.self_composite_score DESC
    `, params);

    const counts = {
      total: scorecards.length,
      draft: scorecards.filter(s => s.status === 'Draft').length,
      submitted: scorecards.filter(s => s.status === 'Submitted').length,
      reviewed: scorecards.filter(s => s.status === 'Reviewed').length,
      audited: scorecards.filter(s => s.status === 'Audited').length,
    };

    const tiers = {
      topPerformer: scorecards.filter(s => s.tier === 'Top Performer').length,
      solidContributor: scorecards.filter(s => s.tier === 'Solid Contributor').length,
      needsImprovement: scorecards.filter(s => s.tier === 'Needs Improvement').length,
    };

    const finalized = scorecards.filter(s => s.final_composite_score > 0);
    const avgScore = finalized.length > 0
      ? Number((finalized.reduce((sum, s) => sum + s.final_composite_score, 0) / finalized.length).toFixed(2))
      : 0;

    res.json({
      success: true,
      counts,
      tiers,
      teamAverageScore: avgScore,
      leaderboard: scorecards
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/audit-feed - Manager Comments & Audit Feed across team scorecards (scoped by period)
router.get('/audit-feed', authenticateToken, async (req, res) => {
  try {
    const { period } = req.query;
    const params = [];
    let whereClause = `WHERE al.action != 'CYCLE_CREATED'`;
    if (period && period !== 'All') {
      whereClause += ` AND s.period = ?`;
      params.push(period);
    }

    const feed = await db.all(`
      SELECT 
        al.id, al.scorecard_id, al.author_id, al.author_name, al.action, al.comment, al.created_at,
        s.user_id, s.period, s.status as scorecard_status, s.final_composite_score, s.tier,
        u.name as employee_name, u.email as employee_email, u.level as employee_level, u.avatar as employee_avatar
      FROM audit_logs al
      JOIN scorecards s ON al.scorecard_id = s.id
      JOIN users u ON s.user_id = u.id
      ${whereClause}
      ORDER BY al.id DESC
    `, params);
    res.json({ success: true, feed });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/seed/reset - Reset database to fresh seed state
router.post('/seed/reset', async (req, res) => {
  try {
    await seedDatabase();
    writeProductionLog('All scorecards transitioned to Draft via Database Reset');
    res.json({ success: true, message: 'Database reset and re-seeded successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
