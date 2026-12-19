import express from 'express';
import {
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { PermissionFlagsBits } from 'discord.js';
import { getGuildConfig, setGuildConfig } from '../services/config/guildConfig.js';
import {
  getVerificationScanState,
  getVerificationWebSettings,
  startVerificationMemberScan,
} from '../services/webVerificationService.js';
import { logger } from '../utils/logger.js';

const OAUTH_STATES = new Map();
const DASHBOARD_SESSIONS = new Map();
const ACTION_TIMESTAMPS = new Map();
const STATE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const SESSION_COOKIE = 'boberbot_dashboard_session';
const OAUTH_STATE_COOKIE = 'boberbot_dashboard_oauth_state';
const MAX_OAUTH_STATES = 1000;
const MAX_DASHBOARD_SESSIONS = 2000;
const ACTION_COOLDOWN_MS = 1200;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function getBaseUrl() {
  const raw = process.env.VERIFY_PUBLIC_URL?.trim();
  if (!raw) throw new Error('Public URL is not configured.');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('The public URL must be a clean HTTPS origin.');
  }
  return url;
}

function getRedirectUri() {
  const base = getBaseUrl();
  const configured = process.env.DASHBOARD_REDIRECT_URI?.trim();
  const redirect = new URL(configured || '/dashboard/callback', base);
  if (
    redirect.protocol !== 'https:' ||
    redirect.origin !== base.origin ||
    redirect.pathname !== '/dashboard/callback' ||
    redirect.search ||
    redirect.hash
  ) {
    throw new Error('Invalid dashboard redirect configuration.');
  }
  return redirect.toString();
}

function getOAuthConfig() {
  const clientId = process.env.CLIENT_ID?.trim();
  const clientSecret = process.env.DISCORD_CLIENT_SECRET?.trim();
  if (!clientId || !/^\d{17,20}$/.test(clientId) || !clientSecret) {
    throw new Error('OAuth2 is not configured.');
  }
  return { clientId, clientSecret, redirectUri: getRedirectUri() };
}

function setPageHeaders(res) {
  res.set({
    'Cache-Control': 'no-store, private',
    'Pragma': 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-Permitted-Cross-Domain-Policies': 'none',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Strict-Transport-Security': 'max-age=31536000',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
}

function pageShell(content, title = 'BoberBot Dashboard') {
  return '<!doctype html>\n' +
    '<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow">' +
    '<meta name="referrer" content="no-referrer">' +
    '<meta name="theme-color" content="#080d18">' +
    '<title>' + escapeHtml(title) + '</title>' +
    '<style>' +
    '*{box-sizing:border-box}body{margin:0;min-height:100vh;padding:28px;background:radial-gradient(ellipse at 50% 0%,#172b50 0,#0b1222 48%,#080d18 100%);color:#edf2ff;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}' +
    'main{width:min(100%,1080px);margin:0 auto;padding:clamp(20px,4vw,36px);border:1px solid #293750;border-radius:22px;background:rgba(13,22,39,.97);box-shadow:0 24px 80px #0008}' +
    '.topbar{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:26px}' +
    '.brand{display:flex;align-items:center;gap:12px}.logo{width:44px;height:44px;display:grid;place-items:center;border-radius:14px;background:#233e70;font-size:24px}.muted{color:#a7b5ce;line-height:1.55}.small{font-size:13px}.eyebrow{color:#89a9df;font-size:11px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase}' +
    'h1{font-size:clamp(27px,4vw,40px);letter-spacing:-1px;margin:6px 0 10px}h2{font-size:17px;margin:0 0 8px}h3{font-size:14px;margin:0 0 12px}p{line-height:1.55}.section{margin-top:24px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:13px;margin-top:16px}' +
    '.card,.guild{padding:18px;border:1px solid #293750;border-radius:15px;background:#101b2e}.guild{display:flex;flex-direction:column;justify-content:space-between;gap:18px;min-height:140px}.value{font-size:23px;font-weight:750;letter-spacing:-.4px;margin-top:7px;overflow-wrap:anywhere}.meta{font-size:12px;color:#91a2bd;margin-top:8px;line-height:1.5}' +
    '.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:42px;padding:10px 15px;border:1px solid transparent;border-radius:10px;background:#3978df;color:#fff;text-decoration:none;font:inherit;font-weight:700;cursor:pointer}.btn:hover{filter:brightness(1.1)}.btn.secondary{background:#263650;border-color:#344763}.btn.danger{background:#7d3445}.btn.success{background:#237b58}.btn.smallbtn{min-height:36px;padding:8px 12px;font-size:13px}' +
    '.actions{display:flex;flex-wrap:wrap;gap:9px;margin-top:14px}.form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:13px}.field{display:flex;flex-direction:column;gap:6px}.field label{font-size:12px;color:#a7b5ce;font-weight:650}.field input,.field select{width:100%;min-height:42px;padding:9px 11px;border:1px solid #344763;border-radius:9px;background:#0a1425;color:#edf2ff;font:inherit}.field input:focus,.field select:focus{outline:2px solid #3978df;outline-offset:1px}' +
    '.notice{margin:18px 0 0;padding:13px 15px;border:1px solid #315c80;border-radius:12px;background:#12243a;color:#cfe1ff}.notice.error{border-color:#75404c;background:#2c1822;color:#ffc3ca}.notice.success{border-color:#28644d;background:#10291f;color:#b9f4d5}.checkbox{display:flex;align-items:center;gap:9px;color:#d4def0;font-size:13px;margin:10px 0}.checkbox input{width:16px;height:16px}' +
    '.pill{display:inline-block;padding:6px 10px;border:1px solid #344763;border-radius:999px;color:#b8c8e3;font-size:12px}.status{display:inline-flex;align-items:center;gap:8px}.dot{width:8px;height:8px;border-radius:50%;background:#73839b}.dot.active{background:#43c58b}.dot.paused{background:#e2a04b}.dot.failed{background:#e26d78}' +
    'a{color:#9bc0ff}.footer{margin-top:25px;padding-top:16px;border-top:1px solid #25334a;color:#71819c;font-size:12px;text-align:center}.empty{padding:22px;border:1px dashed #344763;border-radius:14px;color:#a7b5ce}.server-title{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap}' +
    '@media(max-width:600px){body{padding:10px}main{padding:18px;border-radius:16px}.topbar{align-items:flex-start}}' +
    '</style></head><body><main>' + content +
    '<div class="footer">BoberBot</div></main></body></html>';
}

function csrfField(token) {
  return '<input type="hidden" name="_csrf" value="' + escapeHtml(token) + '">';
}

function logoutForm(token) {
  return '<form method="post" action="/dashboard/logout">' + csrfField(token) +
    '<button class="btn secondary smallbtn" type="submit">Log out</button></form>';
}

function renderLoginPage() {
  return pageShell(
    '<div class="topbar"><div class="brand"><div class="logo">🦫</div><div><strong>BoberBot</strong><div class="muted small">Server management</div></div></div></div>' +
    '<div class="eyebrow">Control panel</div><h1>Web Dashboard</h1>' +
    '<p class="muted">Manage verification on a Discord server where you have permission to manage the server and BoberBot is installed.</p>' +
    '<section class="card section"><h2>Sign in securely</h2><p class="muted">Continue on Discord. Your Discord password is never entered on this website.</p>' +
    '<a class="btn" href="/dashboard/login">Continue with Discord</a></section>',
    'BoberBot · Sign in'
  );
}

function renderGuildList(session) {
  const displayName = session.user.global_name || session.user.username || 'Discord user';
  const guildCards = session.guilds.map(guild =>
    '<article class="guild"><div><h2>' + escapeHtml(guild.name) + '</h2>' +
    '<span class="pill">' + (guild.owner ? 'Owner' : 'Server manager') + '</span></div>' +
    '<a class="btn" href="/dashboard/server/' + encodeURIComponent(guild.id) + '">Open dashboard</a></article>'
  ).join('');

  return pageShell(
    '<div class="topbar"><div class="brand"><div class="logo">🦫</div><div><strong>BoberBot</strong><div class="muted small">Signed in as ' + escapeHtml(displayName) + '</div></div></div>' +
    logoutForm(session.csrfToken) + '</div>' +
    '<div class="eyebrow">Your servers</div><h1>Choose a server</h1>' +
    '<p class="muted">Only servers where you currently have server-management permission and BoberBot is installed are available.</p>' +
    (guildCards ? '<div class="grid">' + guildCards + '</div>' :
      '<div class="empty section">No eligible servers found. Check your Discord permissions and make sure BoberBot is in the server.</div>'),
    'BoberBot · Choose server'
  );
}

function scanStatus(scan) {
  if (!scan) return 'No activity yet';
  if (scan.status === 'running') return 'Running';
  if (scan.status === 'completed') return 'Completed';
  if (scan.status === 'failed') return 'Needs attention';
  return 'Not started';
}

function formatDate(value) {
  const date = Number(value);
  return Number.isFinite(date) && date > 0
    ? new Date(date).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
    : '—';
}

function getNotice(key) {
  const notices = {
    saved: ['success', 'Settings saved.'],
    paused: ['success', 'Verification paused. Existing links remain valid until they expire.'],
    resumed: ['success', 'Verification resumed. Fresh links are being sent to members who still need verification.'],
    scan: ['success', 'Member rescan started. Progress appears in Statistics.'],
    resend: ['success', 'The link resend task started. Progress appears in Statistics.'],
    reset: ['success', 'Verification-message cleanup and fresh-link delivery started. Other bot messages are not affected.'],
    running: ['info', 'A member scan is already running. Check Statistics for progress.'],
    invalid: ['error', 'The submitted settings are invalid. No changes were saved.'],
    unavailable: ['error', 'This action is unavailable right now. Please try again later.'],
    failed: ['error', 'The action could not be completed. Please try again.'],
    csrf: ['error', 'Your session expired or the request could not be verified. Reload the page and try again.'],
    setup: ['info', 'Run /verify-auto-setup once in Discord to create the verification roles and channel. You can manage everything else here.'],
  };
  return notices[String(key || '')] || null;
}

function formButton(guildId, action, label, csrfToken, style, dangerous = false) {
  return '<form method="post" action="/dashboard/server/' + encodeURIComponent(guildId) + '/' + action + '">' +
    csrfField(csrfToken) +
    (dangerous ? '<label class="checkbox"><input type="checkbox" name="confirm" value="yes" required> I understand that old verification links and code messages will be deleted.</label>' : '') +
    '<button class="btn ' + style + '" type="submit">' + label + '</button></form>';
}

function renderServerDashboard(session, guild, config, scan, noticeKey) {
  const verification = config?.verification || {};
  const settings = getVerificationWebSettings(config);
  const configured = Boolean(verification.enabled && verification.mode === 'web' && verification.web);
  const enabled = configured && settings.enabled !== false;
  const notice = getNotice(noticeKey);
  const verifyChannel = verification.channelId ? guild.channels.cache.get(verification.channelId) : null;
  const verifiedRole = verification.verifiedRoleId || verification.roleId;
  const verifiedRoleObject = verifiedRole ? guild.roles.cache.get(verifiedRole) : null;
  const unverifiedRoleObject = verification.unverifiedRoleId ? guild.roles.cache.get(verification.unverifiedRoleId) : null;
  const statusClass = !configured ? '' : enabled ? 'active' : 'paused';

  const scanCard = scan
    ? '<div class="grid">' +
      '<div class="card"><div class="eyebrow">Scan status</div><div class="value">' + escapeHtml(scanStatus(scan)) + '</div><div class="meta">Last update: ' + escapeHtml(formatDate(scan.updatedAt)) + '</div></div>' +
      '<div class="card"><div class="eyebrow">Members processed</div><div class="value">' + Number(scan.processed || 0) + '</div><div class="meta">Verified: ' + Number(scan.verified || 0) + ' · Unverified: ' + Number(scan.unverified || 0) + '</div></div>' +
      '<div class="card"><div class="eyebrow">Direct messages sent</div><div class="value">' + Number(scan.dmsSent || 0) + '</div><div class="meta">Delivery failures: ' + Number(scan.dmsFailed || 0) + '</div></div>' +
      '<div class="card"><div class="eyebrow">Verification messages deleted</div><div class="value">' + Number(scan.deletedDms || 0) + '</div><div class="meta">Delete errors: ' + Number(scan.dmDeleteFailed || 0) + ' · Other errors: ' + Number(scan.errors || 0) + '</div></div>' +
      '</div>'
    : '<div class="empty">No member scan has been recorded yet.</div>';

  const setupContent = configured
    ? '<div class="grid">' +
      '<div class="card"><div class="eyebrow">Verification channel</div><div class="value">' + escapeHtml(verifyChannel ? '#' + verifyChannel.name : 'Unavailable') + '</div></div>' +
      '<div class="card"><div class="eyebrow">Verified role</div><div class="value">' + escapeHtml(verifiedRoleObject ? verifiedRoleObject.name : 'Unavailable') + '</div></div>' +
      '<div class="card"><div class="eyebrow">Unverified role</div><div class="value">' + escapeHtml(unverifiedRoleObject ? unverifiedRoleObject.name : 'Unavailable') + '</div></div>' +
      '</div>'
    : '<div class="notice">Web verification is not configured for this server. Run <strong>/verify-auto-setup</strong> once in Discord. After that, all routine management is available here.</div>';

  const controls = configured
    ? '<section class="section"><div class="server-title"><div><div class="eyebrow">Controls</div><h2>Verification management</h2><p class="muted small">These controls match the Discord verification admin panel.</p></div>' +
      '<div class="actions">' +
      formButton(guild.id, 'toggle', enabled ? 'Pause verification' : 'Resume verification', session.csrfToken, enabled ? 'danger' : 'success') +
      formButton(guild.id, 'rescan', 'Rescan members', session.csrfToken, 'secondary') +
      formButton(guild.id, 'resend', 'Resend links', session.csrfToken, 'secondary') +
      '<a class="btn secondary" href="#statistics">Statistics</a></div></div>' +
      '<div class="card section"><h3>Verification settings</h3>' +
      '<form method="post" action="/dashboard/server/' + encodeURIComponent(guild.id) + '/settings">' + csrfField(session.csrfToken) +
      '<div class="form-grid">' +
      '<div class="field"><label for="linkTtlMinutes">Link lifetime (10–1440 minutes)</label><input id="linkTtlMinutes" name="linkTtlMinutes" type="number" min="10" max="1440" step="1" required value="' + Number(settings.linkTtlMinutes) + '"></div>' +
      '<div class="field"><label for="codeTtlMinutes">Code lifetime (1–15 minutes)</label><input id="codeTtlMinutes" name="codeTtlMinutes" type="number" min="1" max="15" step="1" required value="' + Number(settings.codeTtlMinutes) + '"></div>' +
      '<div class="field"><label for="maxCodeAttempts">Maximum code attempts (3–10)</label><input id="maxCodeAttempts" name="maxCodeAttempts" type="number" min="3" max="10" step="1" required value="' + Number(settings.maxCodeAttempts) + '"></div>' +
      '<div class="field"><label for="lockoutMinutes">Lockout duration (1–1440 minutes)</label><input id="lockoutMinutes" name="lockoutMinutes" type="number" min="1" max="1440" step="1" required value="' + Number(settings.lockoutMinutes) + '"></div>' +
      '<div class="field"><label for="dmEnabled">Send verification DMs</label><select id="dmEnabled" name="dmEnabled"><option value="yes"' + (settings.dmEnabled ? ' selected' : '') + '>Enabled</option><option value="no"' + (!settings.dmEnabled ? ' selected' : '') + '>Disabled</option></select></div>' +
      '</div><div class="actions"><button class="btn" type="submit">Save settings</button></div></form></div>' +
      '<div class="card section"><h3>Verification-message cleanup</h3><p class="muted small">Deletes only BoberBot messages containing personal verification links or verification codes, then sends fresh links to members who still need verification. Other direct messages are not deleted.</p>' +
      formButton(guild.id, 'reset-dms', 'Delete old verification messages + send new links', session.csrfToken, 'danger', true) + '</div></section>'
    : '';

  const displayName = session.user.global_name || session.user.username || 'Discord user';
  const noticeMarkup = notice
    ? '<div class="notice ' + (notice[0] === 'error' ? 'error' : notice[0] === 'success' ? 'success' : '') + '">' + notice[1] + '</div>'
    : '';

  return pageShell(
    '<div class="topbar"><div class="brand"><div class="logo">🦫</div><div><strong>BoberBot</strong><div class="muted small">Signed in as ' + escapeHtml(displayName) + '</div></div></div>' +
    '<div class="actions"><a class="btn secondary smallbtn" href="/dashboard">Your servers</a>' + logoutForm(session.csrfToken) + '</div></div>' +
    '<div class="server-title"><div><div class="eyebrow">Server dashboard</div><h1>' + escapeHtml(guild.name) + '</h1><p class="muted">Verification configuration and activity.</p></div>' +
    '<span class="pill status"><span class="dot ' + statusClass + '"></span>' + (configured ? (enabled ? 'Enabled' : 'Paused') : 'Not configured') + '</span></div>' +
    noticeMarkup +
    '<section class="section"><div class="eyebrow">Current settings</div>' +
    (configured ? '<div class="grid">' +
      '<div class="card"><div class="eyebrow">Link lifetime</div><div class="value">' + Number(settings.linkTtlMinutes) + ' min</div></div>' +
      '<div class="card"><div class="eyebrow">Code lifetime</div><div class="value">' + Number(settings.codeTtlMinutes) + ' min</div></div>' +
      '<div class="card"><div class="eyebrow">Allowed attempts</div><div class="value">' + Number(settings.maxCodeAttempts) + '</div></div>' +
      '<div class="card"><div class="eyebrow">Lockout</div><div class="value">' + Number(settings.lockoutMinutes) + ' min</div></div>' +
      '<div class="card"><div class="eyebrow">Verification DMs</div><div class="value">' + (settings.dmEnabled ? 'Enabled' : 'Disabled') + '</div></div>' +
      '</div>' : '<div class="empty">No verification settings are available yet.</div>') +
    '</section>' + setupContent + controls +
    '<section class="section" id="statistics"><div class="eyebrow">Statistics</div><h2>Member activity</h2>' + scanCard + '</section>',
    guild.name + ' · BoberBot'
  );
}

function readCookie(req, name) {
  const cookieHeader = req.headers.cookie || '';
  const prefix = name + '=';
  const entry = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith(prefix));
  if (!entry) return null;
  try { return decodeURIComponent(entry.slice(prefix.length)); } catch { return null; }
}

function getSession(req) {
  const sessionId = readCookie(req, SESSION_COOKIE);
  if (!sessionId) return null;
  const session = DASHBOARD_SESSIONS.get(sessionId);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    DASHBOARD_SESSIONS.delete(sessionId);
    return null;
  }
  return { id: sessionId, ...session };
}

function setSessionCookie(res, sessionId) {
  res.append('Set-Cookie', SESSION_COOKIE + '=' + encodeURIComponent(sessionId) + '; HttpOnly; Secure; SameSite=Lax; Path=/dashboard; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000));
}

function clearSessionCookie(res) {
  res.append('Set-Cookie', SESSION_COOKIE + '=; HttpOnly; Secure; SameSite=Lax; Path=/dashboard; Max-Age=0');
}

function setOAuthStateCookie(res, state) {
  res.append('Set-Cookie', OAUTH_STATE_COOKIE + '=' + encodeURIComponent(state) + '; HttpOnly; Secure; SameSite=Lax; Path=/dashboard; Max-Age=600');
}

function clearOAuthStateCookie(res) {
  res.append('Set-Cookie', OAUTH_STATE_COOKIE + '=; HttpOnly; Secure; SameSite=Lax; Path=/dashboard; Max-Age=0');
}

function hasGuildAdminPermission(guild) {
  let permissions = 0n;
  try {
    permissions = BigInt(guild.permissions || '0');
  } catch {
    return false;
  }
  return Boolean(guild.owner) ||
    (permissions & PermissionFlagsBits.Administrator) === PermissionFlagsBits.Administrator ||
    (permissions & PermissionFlagsBits.ManageGuild) === PermissionFlagsBits.ManageGuild;
}

function safeTokenEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  try {
    return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
  } catch {
    return false;
  }
}

function trustedPostOrigin(req) {
  try {
    const expected = getBaseUrl().origin;
    const origin = req.get('origin');
    if (origin) return new URL(origin).origin === expected;
    const referer = req.get('referer');
    return !referer || new URL(referer).origin === expected;
  } catch {
    return false;
  }
}

function checkCsrf(req, session) {
  return trustedPostOrigin(req) && safeTokenEqual(req.body?._csrf, session.csrfToken);
}

function pruneExpiredRecords() {
  const now = Date.now();
  for (const [key, record] of OAUTH_STATES) {
    if (record.expiresAt <= now) OAUTH_STATES.delete(key);
  }
  for (const [key, session] of DASHBOARD_SESSIONS) {
    if (session.expiresAt <= now) DASHBOARD_SESSIONS.delete(key);
  }
  for (const [key, timestamp] of ACTION_TIMESTAMPS) {
    if (now - timestamp > 60 * 60 * 1000) ACTION_TIMESTAMPS.delete(key);
  }
}

async function discordApi(path, accessToken) {
  const response = await fetch('https://discord.com/api/v10' + path, {
    headers: { Authorization: 'Bearer ' + accessToken },
    signal: AbortSignal.timeout(10000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error('Discord request failed.');
  return body;
}

async function revokeDiscordToken(accessToken, clientId, clientSecret) {
  if (!accessToken) return;
  try {
    await fetch('https://discord.com/api/v10/oauth2/token/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        token: accessToken,
        token_type_hint: 'access_token',
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    logger.info('Dashboard OAuth token cleanup was unavailable', { error: error.message });
  }
}

async function authorizeGuildRequest(client, req) {
  const session = getSession(req);
  if (!session) return { error: 'login' };
  const guildId = String(req.params.guildId || '');
  if (!/^\d{17,20}$/.test(guildId)) return { error: 'forbidden' };
  const selected = session.guilds.find(guild => guild.id === guildId);
  if (!selected) return { error: 'forbidden' };
  if (!client.isReady()) return { error: 'unavailable' };

  const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return { error: 'forbidden' };
  const member = await guild.members.fetch({ user: session.user.id, force: true }).catch(() => null);
  const allowed = Boolean(member && (
    guild.ownerId === session.user.id ||
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild)
  ));
  if (!allowed) return { error: 'forbidden' };
  return { session, guild };
}

function sendAccessError(res, error) {
  if (error === 'login') return res.redirect('/dashboard');
  const status = error === 'unavailable' ? 503 : 403;
  const message = error === 'unavailable'
    ? 'The dashboard is temporarily unavailable. Please try again.'
    : 'You do not have access to this server dashboard.';
  return res.status(status).type('html').send(pageShell(
    '<h1>' + (status === 503 ? 'Temporarily unavailable' : 'Access denied') + '</h1>' +
    '<p class="muted">' + message + '</p><a class="btn" href="/dashboard">Back to dashboard</a>'
  ));
}

function redirectToGuild(res, guildId, notice) {
  return res.redirect(303, '/dashboard/server/' + encodeURIComponent(guildId) + (notice ? '?notice=' + encodeURIComponent(notice) : ''));
}

function parseInteger(body, name, min, max) {
  const raw = String(body?.[name] ?? '');
  if (!/^\d{1,4}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function isWebVerificationConfigured(config) {
  return Boolean(config?.verification?.enabled && config.verification.mode === 'web' && config.verification.web);
}

export function createDashboardRouter(client) {
  const router = express.Router();
  router.use(express.urlencoded({ extended: false, limit: '8kb' }));

  router.get('/dashboard', (req, res) => {
    setPageHeaders(res);
    const session = getSession(req);
    return res.status(200).type('html').send(session ? renderGuildList(session) : renderLoginPage());
  });

  router.get('/dashboard/login', (req, res) => {
    setPageHeaders(res);
    try {
      pruneExpiredRecords();
      if (OAUTH_STATES.size >= MAX_OAUTH_STATES) {
        return res.status(503).type('html').send(pageShell('<h1>Sign-in temporarily unavailable</h1><p class="muted">Please try again in a moment.</p>'));
      }
      const { clientId, redirectUri } = getOAuthConfig();
      const state = randomBytes(32).toString('hex');
      OAUTH_STATES.set(state, { expiresAt: Date.now() + STATE_TTL_MS });
      setOAuthStateCookie(res, state);

      const authorize = new URL('https://discord.com/oauth2/authorize');
      authorize.searchParams.set('response_type', 'code');
      authorize.searchParams.set('client_id', clientId);
      authorize.searchParams.set('scope', 'identify guilds');
      authorize.searchParams.set('redirect_uri', redirectUri);
      authorize.searchParams.set('state', state);
      return res.redirect(authorize.toString());
    } catch (error) {
      logger.error('Could not start dashboard OAuth flow', { error: error.message });
      return res.status(503).type('html').send(pageShell('<h1>Sign-in is unavailable</h1><p class="muted">Please try again later.</p>'));
    }
  });

  router.get('/dashboard/callback', async (req, res) => {
    setPageHeaders(res);
    const { code, state, iss, error } = req.query || {};
    const stateRecord = typeof state === 'string' ? OAUTH_STATES.get(state) : null;
    const browserState = readCookie(req, OAUTH_STATE_COOKIE);
    if (typeof state === 'string') OAUTH_STATES.delete(state);
    clearOAuthStateCookie(res);

    if (error || !code || typeof code !== 'string' || code.length > 2048 ||
      !stateRecord || stateRecord.expiresAt <= Date.now() || browserState !== state ||
      iss !== 'https://discord.com') {
      return res.status(400).type('html').send(pageShell(
        '<h1>Sign-in was not completed</h1><p class="muted">The request expired or was cancelled. Return to the dashboard and try again.</p>' +
        '<a class="btn" href="/dashboard">Back to dashboard</a>'
      ));
    }

    let accessToken = null;
    let oauthConfig = null;
    try {
      oauthConfig = getOAuthConfig();
      const tokenResponse = await fetch('https://discord.com/api/v10/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: oauthConfig.clientId,
          client_secret: oauthConfig.clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: oauthConfig.redirectUri,
        }),
        signal: AbortSignal.timeout(10000),
      });
      const tokenData = await tokenResponse.json().catch(() => ({}));
      accessToken = typeof tokenData.access_token === 'string' ? tokenData.access_token : null;
      if (!tokenResponse.ok || !accessToken) throw new Error('Token exchange failed.');

      const grantedScopes = String(tokenData.scope || '').split(/\s+/);
      if (!grantedScopes.includes('identify') || !grantedScopes.includes('guilds')) {
        throw new Error('Required OAuth permissions were not granted.');
      }

      const [user, guilds] = await Promise.all([
        discordApi('/users/@me', accessToken),
        discordApi('/users/@me/guilds', accessToken),
      ]);
      if (!Array.isArray(guilds) || !/^\d{17,20}$/.test(String(user?.id || ''))) {
        throw new Error('Discord returned an invalid account response.');
      }

      const eligibleGuilds = guilds
        .filter(hasGuildAdminPermission)
        .filter(guild => /^\d{17,20}$/.test(String(guild.id || '')))
        .filter(guild => typeof guild.name === 'string' && client.guilds.cache.has(guild.id))
        .map(guild => ({ id: guild.id, name: guild.name.slice(0, 100), owner: Boolean(guild.owner) }));

      pruneExpiredRecords();
      if (DASHBOARD_SESSIONS.size >= MAX_DASHBOARD_SESSIONS) {
        return res.status(503).type('html').send(pageShell('<h1>Dashboard is busy</h1><p class="muted">Please try again later.</p>'));
      }

      const sessionId = randomBytes(32).toString('hex');
      const now = Date.now();
      DASHBOARD_SESSIONS.set(sessionId, {
        user: {
          id: user.id,
          username: String(user.username || 'Discord user').slice(0, 64),
          global_name: typeof user.global_name === 'string' ? user.global_name.slice(0, 64) : null,
        },
        guilds: eligibleGuilds,
        csrfToken: randomBytes(32).toString('hex'),
        createdAt: now,
        expiresAt: now + SESSION_TTL_MS,
      });
      setSessionCookie(res, sessionId);
      return res.redirect(303, '/dashboard');
    } catch (caught) {
      logger.warn('Dashboard OAuth callback failed', { error: caught.message });
      return res.status(502).type('html').send(pageShell(
        '<h1>Discord sign-in failed</h1><p class="muted">BoberBot could not complete sign-in. Please try again later.</p>' +
        '<a class="btn" href="/dashboard">Back to dashboard</a>'
      ));
    } finally {
      if (accessToken && oauthConfig) {
        await revokeDiscordToken(accessToken, oauthConfig.clientId, oauthConfig.clientSecret);
      }
    }
  });

  router.get('/dashboard/server/:guildId', async (req, res) => {
    setPageHeaders(res);
    try {
      const access = await authorizeGuildRequest(client, req);
      if (access.error) return sendAccessError(res, access.error);
      const config = await getGuildConfig(client, access.guild.id);
      const scan = await getVerificationScanState(client, access.guild.id);
      return res.status(200).type('html').send(renderServerDashboard(
        access.session, access.guild, config, scan, req.query.notice
      ));
    } catch (error) {
      logger.warn('Could not render dashboard server page', { error: error.message });
      return res.status(503).type('html').send(pageShell('<h1>Dashboard unavailable</h1><p class="muted">Please try again later.</p>'));
    }
  });

  async function handleProtectedPost(req, res, actionName, operation) {
    setPageHeaders(res);
    try {
      const access = await authorizeGuildRequest(client, req);
      if (access.error) return sendAccessError(res, access.error);
      if (!checkCsrf(req, access.session)) return redirectToGuild(res, access.guild.id, 'csrf');

      const throttleKey = access.session.id + ':' + access.guild.id;
      const previous = ACTION_TIMESTAMPS.get(throttleKey) || 0;
      if (Date.now() - previous < ACTION_COOLDOWN_MS) {
        return redirectToGuild(res, access.guild.id, 'running');
      }
      ACTION_TIMESTAMPS.set(throttleKey, Date.now());
      while (ACTION_TIMESTAMPS.size > 5000) {
        const oldestKey = ACTION_TIMESTAMPS.keys().next().value;
        if (!oldestKey) break;
        ACTION_TIMESTAMPS.delete(oldestKey);
      }

      const result = await operation(access.guild);
      return redirectToGuild(res, access.guild.id, result || 'failed');
    } catch (error) {
      logger.warn('Dashboard action failed', {
        action: actionName,
        guildId: req.params.guildId,
        error: error.message,
      });
      return redirectToGuild(res, req.params.guildId, 'failed');
    }
  }

  router.post('/dashboard/server/:guildId/toggle', (req, res) =>
    handleProtectedPost(req, res, 'toggle', async guild => {
      const current = await getGuildConfig(client, guild.id);
      if (!isWebVerificationConfigured(current)) return 'unavailable';
      const settings = getVerificationWebSettings(current);
      const nextEnabled = !settings.enabled;
      current.verification = {
        ...current.verification,
        enabled: true,
        mode: 'web',
        web: { ...settings, enabled: nextEnabled },
      };
      await setGuildConfig(client, guild.id, current);
      if (!nextEnabled) return 'paused';
      const scan = await startVerificationMemberScan(client, guild, { resendOnly: true });
      return scan.started ? 'resumed' : 'running';
    })
  );

  router.post('/dashboard/server/:guildId/settings', (req, res) =>
    handleProtectedPost(req, res, 'settings', async guild => {
      const current = await getGuildConfig(client, guild.id);
      if (!isWebVerificationConfigured(current)) return 'unavailable';
      const values = {
        linkTtlMinutes: parseInteger(req.body, 'linkTtlMinutes', 10, 1440),
        codeTtlMinutes: parseInteger(req.body, 'codeTtlMinutes', 1, 15),
        maxCodeAttempts: parseInteger(req.body, 'maxCodeAttempts', 3, 10),
        lockoutMinutes: parseInteger(req.body, 'lockoutMinutes', 1, 1440),
      };
      if (Object.values(values).some(value => value === null) || !['yes', 'no'].includes(String(req.body?.dmEnabled || ''))) {
        return 'invalid';
      }
      const settings = getVerificationWebSettings(current);
      current.verification = {
        ...current.verification,
        web: {
          ...settings,
          ...values,
          dmEnabled: req.body.dmEnabled === 'yes',
        },
      };
      await setGuildConfig(client, guild.id, current);
      return 'saved';
    })
  );

  router.post('/dashboard/server/:guildId/rescan', (req, res) =>
    handleProtectedPost(req, res, 'rescan', async guild => {
      const current = await getGuildConfig(client, guild.id);
      if (!isWebVerificationConfigured(current)) return 'unavailable';
      const result = await startVerificationMemberScan(client, guild);
      return result.started ? 'scan' : 'running';
    })
  );

  router.post('/dashboard/server/:guildId/resend', (req, res) =>
    handleProtectedPost(req, res, 'resend', async guild => {
      const current = await getGuildConfig(client, guild.id);
      if (!isWebVerificationConfigured(current)) return 'unavailable';
      const result = await startVerificationMemberScan(client, guild, { resendOnly: true });
      return result.started ? 'resend' : 'running';
    })
  );

  router.post('/dashboard/server/:guildId/reset-dms', (req, res) =>
    handleProtectedPost(req, res, 'reset-dms', async guild => {
      const current = await getGuildConfig(client, guild.id);
      if (!isWebVerificationConfigured(current) || !getVerificationWebSettings(current).enabled) return 'unavailable';
      if (req.body?.confirm !== 'yes') return 'invalid';
      const result = await startVerificationMemberScan(client, guild, { resetVerificationDms: true });
      return result.started ? 'reset' : 'running';
    })
  );

  router.post('/dashboard/logout', (req, res) => {
    setPageHeaders(res);
    const session = getSession(req);
    if (session && !checkCsrf(req, session)) {
      return res.status(403).type('html').send(pageShell('<h1>Session expired</h1><p class="muted">Return to the dashboard and try again.</p>'));
    }
    if (session) DASHBOARD_SESSIONS.delete(session.id);
    clearSessionCookie(res);
    return res.redirect(303, '/dashboard');
  });

  return router;
}

export default createDashboardRouter;
