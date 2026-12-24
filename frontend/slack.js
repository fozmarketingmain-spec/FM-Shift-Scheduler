// Thin wrapper around the Slack Web API. Only the endpoints this project needs.

const SLACK_API = 'https://slack.com/api';

export async function sendSlackDM(botToken, slackUserId, text, blocks) {
  const res = await fetch(`${SLACK_API}/chat.postMessage`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${botToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ channel: slackUserId, text, blocks }),
  });
  const data = await res.json();
  if (!data.ok) {
    console.error('Slack sendDM failed:', data.error);
  }
  return data;
}

// Builds the "new request needs approval" DM with Approve / Reject buttons
// for Slack's Block Kit interactive components.
export function buildApprovalBlocks(request, employeeName) {
  const typeLabel = {
    AL: 'AL 申请',
    LEAVE: { AL: 'AL 申请', MC: 'MC 病假申请', Bereavement: '丧假申请', Marriage: '结婚假申请', Maternity: '产假申请', UL: 'UL 无薪假申请' }[request.leave_type] || '请假申请',
    OFF: 'Off Day (Extra) 申请',
    REPLACEMENT_OFF: 'Replacement Off 申请',
    SWAP: '换班申请',
    SWAP_OFF: '换 Off Day 申请',
    CARRY_FORWARD: '延后 Extra Off 申请',
  }[request.request_type] || request.request_type;
  let detail = `*${employeeName}* 提交 ${typeLabel}\n*日期:* ${request.request_date}`;
  if (request.half_day) detail += `(半天 · ${request.half_day})`;
  if (request.request_type === 'SWAP_OFF') {
    detail += `\n*换到日期:* ${request.swap_date || '-'}`;
  }
  if (request.request_type === 'CARRY_FORWARD') {
    detail += `\n*延后天数:* ${request.carry_days || '-'}`;
  }
  if (request.reason) detail += `\n*原因:* ${request.reason}`;

  const needsAssignee = ['AL', 'LEAVE', 'OFF', 'REPLACEMENT_OFF'].includes(request.request_type);
  if (needsAssignee) detail += `\n_这类申请需要指定代班人,请到网页审批后台处理批准。_`;

  const elements = [
    {
      type: 'button',
      text: { type: 'plain_text', text: '拒绝' },
      style: 'danger',
      action_id: 'reject_request',
      value: String(request.id),
    },
  ];
  if (!needsAssignee) {
    elements.unshift({
      type: 'button',
      text: { type: 'plain_text', text: '批准' },
      style: 'primary',
      action_id: 'approve_request',
      value: String(request.id),
    });
  }

  return [
    { type: 'section', text: { type: 'mrkdwn', text: detail } },
    {
      type: 'actions',
      block_id: 'request_actions',
      elements,
    },
  ];
}

// Exchanges the OAuth "code" Slack redirected back with, for the user's identity.
// Uses Slack's OpenID Connect (Sign in with Slack) token endpoint.
export async function exchangeSlackOAuthCode({ code, clientId, clientSecret, redirectUri }) {
  const params = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
  });
  const res = await fetch(`${SLACK_API}/openid.connect.token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  const tokenData = await res.json();
  if (!tokenData.ok && !tokenData.id_token) {
    throw new Error('Slack OAuth token exchange failed: ' + JSON.stringify(tokenData));
  }

  // Fetch the user's identity (sub = Slack user id, name, etc).
  const userRes = await fetch(`${SLACK_API}/openid.connect.userInfo`, {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  const userData = await userRes.json();
  return userData; // { sub: 'U0123...', name: '...', ... }
}
