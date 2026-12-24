import { createSessionToken, verifySessionToken, verifySlackSignature } from './lib/crypto.js';
import { sendSlackDM, buildApprovalBlocks, exchangeSlackOAuthCode } from './lib/slack.js';
import * as db from './lib/db.js';

function json(data, init = {}) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(), ...(init.headers || {}) },
  });
}

function corsHeaders() {
  // Same-origin GitHub Pages site calls this API cross-origin, so allow it explicitly.
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  };
}

async function requireAuth(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const payload = token ? await verifySessionToken(env.SESSION_SECRET, token) : null;
  if (!payload) return null;
  const employee = await db.getEmployeeById(env.DB, payload.employeeId);
  return employee || null;
}

// Sends the "tomorrow's shift" reminder DMs. Shared by the daily cron and the
// admin's manual "send now" button. Returns how many DMs were sent.
async function sendTomorrowShiftReminders(env, ctx) {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const dateStr = tomorrow.toISOString().slice(0, 10); // 'YYYY-MM-DD'

  const holiday = await db.getPublicHoliday(env.DB, dateStr);
  const shifts = await db.getShiftsForDate(env.DB, dateStr);
  for (const shift of shifts) {
    const isMorning = shift.shift_type === 'Morning';
    let text = `Hi ${shift.name}，明天 (${dateStr}) 上${isMorning ? '早班' : '晚班'}！${isMorning ? ':sunny:' : ':crescent_moon:'}`;
    if (holiday) {
      text += ` 明天是公共假期 ${holiday.name}`;
      if (isMorning) text += '，需要负责 FM & Beta 售后';
    }
    ctx.waitUntil(sendSlackDM(env.SLACK_BOT_TOKEN, shift.slack_user_id, text));
  }
  return shifts.length;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders() });

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // ---- Auth: "Sign in with Slack" -----------------------------------
      if (path === '/api/auth/slack/callback' && request.method === 'POST') {
        const { code, redirectUri } = await request.json();
        const identity = await exchangeSlackOAuthCode({
          code,
          clientId: env.SLACK_CLIENT_ID,
          clientSecret: env.SLACK_CLIENT_SECRET,
          redirectUri,
        });
        const employee = await db.getEmployeeBySlackId(env.DB, identity.sub);
        if (!employee) {
          return json({ error: '你的 Slack 帐号还没被加入班表系统,请联系 Shellie 加入。' }, { status: 403 });
        }
        if (!employee.active) {
          return json({ error: '这个帐号已被停用,请联系 Shellie。' }, { status: 403 });
        }
        const token = await createSessionToken(env.SESSION_SECRET, { employeeId: employee.id });
        return json({ token, employee: { id: employee.id, name: employee.name, role: employee.role } });
      }

      // ---- Who am I? (used by frontend on page load) ---------------------
      if (path === '/api/me' && request.method === 'GET') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        return json({ id: employee.id, name: employee.name, role: employee.role });
      }

      // ---- Employees list (for building the swap-with dropdown) ---------
      if (path === '/api/employees' && request.method === 'GET') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        const activeOnly = url.searchParams.get('active') === '1';
        return json(activeOnly ? await db.listActiveEmployees(env.DB) : await db.listEmployees(env.DB));
      }

      // ---- Admin: add a new employee (name + Slack Member ID) -------------
      if (path === '/api/employees' && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const body = await request.json();
        if (!body.name || !body.slack_user_id) {
          return json({ error: 'name and slack_user_id are required' }, { status: 400 });
        }
        try {
          const id = await db.createEmployee(env.DB, {
            name: body.name,
            slackUserId: body.slack_user_id,
            role: body.role,
            sendReminders: body.send_reminders !== false,
            extraOffEligible: !!body.extra_off_eligible,
            showInSummary: body.show_in_summary !== false,
          });
          return json({ id }, { status: 201 });
        } catch (err) {
          if (String(err).includes('UNIQUE')) {
            return json({ error: '这个 Slack Member ID 已经被其他员工使用了。' }, { status: 400 });
          }
          throw err;
        }
      }

      // ---- Admin: edit an existing employee --------------------------------
      const employeeEditMatch = path.match(/^\/api\/employees\/(\d+)$/);
      if (employeeEditMatch && request.method === 'PUT') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const body = await request.json();
        if (!body.name || !body.slack_user_id) {
          return json({ error: 'name and slack_user_id are required' }, { status: 400 });
        }
        try {
          await db.updateEmployee(env.DB, Number(employeeEditMatch[1]), {
            name: body.name,
            slackUserId: body.slack_user_id,
            role: body.role,
            sendReminders: body.send_reminders !== false,
            extraOffEligible: !!body.extra_off_eligible,
            showInSummary: body.show_in_summary !== false,
          });
          return json({ ok: true });
        } catch (err) {
          if (String(err).includes('UNIQUE')) {
            return json({ error: '这个 Slack Member ID 已经被其他员工使用了。' }, { status: 400 });
          }
          throw err;
        }
      }

      // ---- Admin: delete an employee (blocked if they have history; use force=1 to override) ----
      if (employeeEditMatch && request.method === 'DELETE') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const id = Number(employeeEditMatch[1]);
        const force = url.searchParams.get('force') === '1';
        const safe = await db.canDeleteEmployee(env.DB, id);
        if (!safe && !force) {
          return json(
            { error: '这个人名下已经有班表/请假/OT 等历史记录,直接删除会影响这些资料。建议改用「停用」。', canForce: true },
            { status: 400 }
          );
        }
        if (force) await db.deleteEmployeeHard(env.DB, id);
        else await db.deleteEmployee(env.DB, id);
        return json({ ok: true });
      }

      // ---- Month schedule for the calendar -------------------------------
      if (path === '/api/shifts' && request.method === 'GET') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        const month = url.searchParams.get('month'); // 'YYYY-MM'
        if (!month) return json({ error: 'month query param required, e.g. ?month=2026-08' }, { status: 400 });
        return json(await db.getMonthSchedule(env.DB, month));
      }

      // ---- My leave balances (Extra Off / Replacement Off remaining) -----
      if (path === '/api/balances' && request.method === 'GET') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        const month = url.searchParams.get('month') || new Date().toISOString().slice(0, 7);
        return json(await db.getBalances(env.DB, employee.id, month));
      }

      // ---- Public holidays for a month (for calendar highlighting) --------
      if (path === '/api/holidays' && request.method === 'GET') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        const month = url.searchParams.get('month');
        if (!month) return json({ error: 'month query param required' }, { status: 400 });
        return json(await db.getPublicHolidaysForMonth(env.DB, month));
      }

      // ---- Admin: add/update a public holiday ------------------------------
      if (path === '/api/holidays' && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const body = await request.json();
        if (!body.date || !body.name) return json({ error: 'date and name are required' }, { status: 400 });
        await db.addPublicHoliday(env.DB, body.date, body.name);
        return json({ ok: true }, { status: 201 });
      }

      // ---- Admin: remove a public holiday -----------------------------------
      const holidayDeleteMatch = path.match(/^\/api\/holidays\/(\d{4}-\d{2}-\d{2})$/);
      if (holidayDeleteMatch && request.method === 'DELETE') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        await db.deletePublicHoliday(env.DB, holidayDeleteMatch[1]);
        return json({ ok: true });
      }

      // ---- Submit AL / Off Day / Replacement Off / Swap / Carry Forward --
      if (path === '/api/requests' && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role === 'HR') return json({ error: 'HR 帐号仅供查看,无法提交申请。' }, { status: 403 });
        const body = await request.json();
        const validTypes = ['LEAVE', 'OFF', 'REPLACEMENT_OFF', 'SWAP', 'SWAP_OFF', 'CARRY_FORWARD'];
        if (!validTypes.includes(body.request_type)) {
          return json({ error: `request_type must be one of ${validTypes.join(', ')}` }, { status: 400 });
        }
        if (body.request_type === 'LEAVE' && !['AL', 'MC', 'Bereavement', 'Marriage', 'Maternity', 'UL'].includes(body.leave_type)) {
          return json({ error: 'leave_type must be one of AL, MC, Bereavement, Marriage, Maternity, UL' }, { status: 400 });
        }
        // Half-day (AM/PM) only makes sense for AL.
        if (body.half_day && !(body.request_type === 'LEAVE' && body.leave_type === 'AL' && ['AM', 'PM'].includes(body.half_day))) {
          return json({ error: 'half_day is only valid for AL leave, and must be AM or PM' }, { status: 400 });
        }

        // Server-side guard: don't let people submit OFF/REPLACEMENT_OFF requests
        // they don't have balance for (frontend also disables this, this is the backstop).
        const monthKey = body.request_date ? body.request_date.slice(0, 7) : new Date().toISOString().slice(0, 7);
        const balances = await db.getBalances(env.DB, employee.id, monthKey);
        if (body.request_type === 'OFF' && (balances.extraOffRemaining === null || balances.extraOffRemaining <= 0)) {
          return json({ error: '本月 Extra Off 额度已用完(或你不适用此额度)。' }, { status: 400 });
        }
        if (body.request_type === 'REPLACEMENT_OFF' && balances.replacementOffRemaining <= 0) {
          return json({ error: '目前没有可用的 Replacement Off 额度。' }, { status: 400 });
        }
        // NOTE: assignee (代班人) is now chosen by the approver, not the requester —
        // no requirement here anymore.
        if (body.request_type === 'SWAP_OFF' && !body.swap_date) {
          return json({ error: '请选择要换到哪个日期。' }, { status: 400 });
        }
        if (['LEAVE', 'CARRY_FORWARD', 'SWAP', 'SWAP_OFF'].includes(body.request_type) && !(body.reason && body.reason.trim())) {
          return json({ error: '这个类型的申请必须填写原因。' }, { status: 400 });
        }

        const id = await db.createRequest(env.DB, { ...body, employee_id: employee.id });
        const request_ = await db.getRequestById(env.DB, id);

        // Notify every ADMIN via Slack DM with approve/reject buttons.
        const employees = await db.listEmployees(env.DB);
        const admins = employees.filter((e) => e.role === 'ADMIN');
        const blocks = buildApprovalBlocks(request_, employee.name);
        for (const admin of admins) {
          ctx.waitUntil(sendSlackDM(env.SLACK_BOT_TOKEN, admin.slack_user_id, `${employee.name} 提交申请`, blocks));
        }

        return json({ id, status: 'pending' }, { status: 201 });
      }

      // ---- List requests (admin dashboard) --------------------------------
      if (path === '/api/requests' && request.method === 'GET') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const status = url.searchParams.get('status');
        return json(await db.listRequests(env.DB, status));
      }

      // ---- Approve / reject a request (from the web admin dashboard) ------
      const decisionMatch = path.match(/^\/api\/requests\/(\d+)\/(approve|reject)$/);
      if (decisionMatch && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });

        const [, requestId, action] = decisionMatch;
        const body = await request.json().catch(() => ({}));
        const decision = action === 'approve' ? 'approved' : 'rejected';

        if (decision === 'approved') {
          const target = await db.getRequestById(env.DB, Number(requestId));
          if (target && ['AL', 'LEAVE', 'OFF', 'REPLACEMENT_OFF'].includes(target.request_type) && !body.assignee_id) {
            return json({ error: '批准这类申请需要先选择代班人。' }, { status: 400 });
          }
        }

        let updated, notify;
        try {
          ({ request: updated, notify } = await db.decideRequest(env.DB, Number(requestId), decision, employee.id, body.note, body.assignee_id));
        } catch (err) {
          return json({ error: String(err.message || err) }, { status: 400 });
        }

        for (const n of notify) {
          const emp = await db.getEmployeeById(env.DB, n.employeeId);
          if (emp) ctx.waitUntil(sendSlackDM(env.SLACK_BOT_TOKEN, emp.slack_user_id, n.message));
        }

        return json(updated);
      }

      // ---- Slack interactive button callback -------------------------------
      // Slack requires responding within 3s and verifying the request signature.
      if (path === '/api/slack/interactive' && request.method === 'POST') {
        const rawBody = await request.text();
        const valid = await verifySlackSignature(env.SLACK_SIGNING_SECRET, request, rawBody);
        if (!valid) return new Response('invalid signature', { status: 401 });

        const params = new URLSearchParams(rawBody);
        const payload = JSON.parse(params.get('payload'));
        const action = payload.actions?.[0];
        if (!action) return new Response('no action', { status: 400 });

        const requestId = Number(action.value);
        const decision = action.action_id === 'approve_request' ? 'approved' : 'rejected';
        const actor = await db.getEmployeeBySlackId(env.DB, payload.user.id);
        if (!actor || actor.role !== 'ADMIN') {
          return json({ text: '只有管理员可以处理申请。' });
        }

        // Off / Replacement Off approvals need an assignee picked — Slack buttons
        // can't collect that, so send them to the web dashboard for those two types.
        const target = await db.getRequestById(env.DB, requestId);
        if (decision === 'approved' && target && ['AL', 'LEAVE', 'OFF', 'REPLACEMENT_OFF'].includes(target.request_type)) {
          return json({ text: '这类申请需要指定代班人,请到网页的审批后台处理。' });
        }

        let updated, notify;
        try {
          ({ request: updated, notify } = await db.decideRequest(env.DB, requestId, decision, actor.id));
        } catch (err) {
          return json({ text: `处理失败: ${err.message || err}` });
        }
        const requester = await db.getEmployeeById(env.DB, updated.employee_id);
        for (const n of notify) {
          const emp = await db.getEmployeeById(env.DB, n.employeeId);
          if (emp) ctx.waitUntil(sendSlackDM(env.SLACK_BOT_TOKEN, emp.slack_user_id, n.message));
        }

        // Replace the original message so the buttons don't stay clickable.
        const label = decision === 'approved' ? '已批准 ✅' : '已拒绝 ❌';
        return json({
          replace_original: true,
          text: `${requester.name} 的 ${updated.request_date} 申请 — ${label}(处理人: ${actor.name})`,
        });
      }

      // ---- Month summary (mirrors the old Excel "Summary" tab) ------------
      if (path === '/api/summary' && request.method === 'GET') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        const month = url.searchParams.get('month') || new Date().toISOString().slice(0, 7);
        return json(await db.getMonthSummary(env.DB, month));
      }

      // ---- Admin logs an OT entry for someone ------------------------------
      if (path === '/api/ot' && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const body = await request.json();
        if (!body.employee_id || !body.month || !['PH', 'Normal'].includes(body.ot_type) || !body.hours) {
          return json({ error: 'employee_id, month, ot_type (PH|Normal), and hours are required' }, { status: 400 });
        }
        await db.addOtRecord(env.DB, {
          employeeId: body.employee_id,
          month: body.month,
          otType: body.ot_type,
          hours: Number(body.hours),
          note: body.note,
          actorId: employee.id,
        });
        return json({ ok: true }, { status: 201 });
      }

      // ---- Admin manually overrides a Summary cell -------------------------
      if (path === '/api/summary/override' && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const body = await request.json();
        const validFields = [
          'monthlyOff_total', 'monthlyOff_used', 'monthlyOff_carryForward',
          'replacement_total', 'replacement_settle', 'replacement_carryForward',
          'ot_ph', 'ot_normal',
        ];
        if (!body.employee_id || !body.month || !validFields.includes(body.field) || body.value === undefined) {
          return json({ error: `employee_id, month, field (${validFields.join('|')}), value are required` }, { status: 400 });
        }
        await db.setSummaryOverride(env.DB, {
          employeeId: body.employee_id,
          month: body.month,
          field: body.field,
          value: Number(body.value),
          actorId: employee.id,
        });
        return json({ ok: true });
      }

      // ---- Admin clears a manual override, reverting to the computed value -
      if (path === '/api/summary/override' && request.method === 'DELETE') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const body = await request.json();
        if (!body.employee_id || !body.month || !body.field) {
          return json({ error: 'employee_id, month, field are required' }, { status: 400 });
        }
        await db.clearSummaryOverride(env.DB, { employeeId: body.employee_id, month: body.month, field: body.field });
        return json({ ok: true });
      }

      // ---- Admin: directly edit a single day's full schedule (bypasses the request/approval flow) ----
      if (path === '/api/day' && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const body = await request.json();
        if (!body.date) return json({ error: 'date is required' }, { status: 400 });
        // Still grants the Replacement Off credit (creditedTo) when someone is newly
        // put to work on their own fixed off day — just no longer sends a Slack DM
        // about it (per team decision; people can see their balance in Summary).
        const { creditedTo } = await db.setDaySchedule(env.DB, body.date, {
          morning: body.morning || [],
          night: body.night || [],
          off: body.off || [],
        });
        return json({ ok: true, creditedTo });
      }

      // ---- Admin: deactivate / reactivate an employee (soft delete) -------
      const employeeActiveMatch = path.match(/^\/api\/employees\/(\d+)\/(deactivate|reactivate)$/);
      if (employeeActiveMatch && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const [, id, action] = employeeActiveMatch;
        await db.setEmployeeActive(env.DB, Number(id), action === 'reactivate');
        return json({ ok: true });
      }

      // ---- Admin: delete an employee (only if no historical data is attached;
      //      otherwise suggest deactivating instead so records stay intact) ----
      const employeeDeleteMatch = path.match(/^\/api\/employees\/(\d+)$/);
      if (employeeDeleteMatch && request.method === 'DELETE') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const id = Number(employeeDeleteMatch[1]);
        const canDelete = await db.canDeleteEmployee(env.DB, id);
        if (!canDelete) {
          return json(
            { error: '这个人已经有排班/请假/OT 等历史记录,直接删除会破坏历史数据。请改用「停用」。' },
            { status: 400 }
          );
        }
        await db.deleteEmployee(env.DB, id);
        return json({ ok: true });
      }

      // ---- Admin: manually trigger tomorrow's shift reminders right now ---
      if (path === '/api/admin/send-reminders-now' && request.method === 'POST') {
        const employee = await requireAuth(request, env);
        if (!employee) return json({ error: 'unauthorized' }, { status: 401 });
        if (employee.role !== 'ADMIN') return json({ error: 'forbidden' }, { status: 403 });
        const count = await sendTomorrowShiftReminders(env, ctx);
        return json({ ok: true, sent: count });
      }

      return json({ error: 'not found' }, { status: 404 });
    } catch (err) {
      console.error(err);
      return json({ error: 'internal error', detail: String(err) }, { status: 500 });
    }
  },

  // ---- Daily cron: remind everyone on tomorrow's shift, mention PH -------
  // (The old monthly-24th balance-nudge DM was removed per team decision —
  // people check their own Monthly/Replacement Off balance in Summary instead.)
  async scheduled(event, env, ctx) {
    await sendTomorrowShiftReminders(env, ctx);
  },
};
