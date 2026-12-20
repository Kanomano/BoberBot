import express from 'express';
import {
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { PermissionFlagsBits, ChannelType } from 'discord.js';
import { getGuildConfig, setGuildConfig } from '../services/config/guildConfig.js';
import {
  getVerificationScanState,
  getVerificationWebSettings,
  startVerificationMemberScan,
} from '../services/webVerificationService.js';
import { logger } from '../utils/logger.js';
import {
  getWelcomeConfig,
  saveWelcomeConfig,
  getLevelingConfig,
  saveLevelingConfig,
  getApplicationSettings,
  saveApplicationSettings,
  getJoinToCreateConfig,
  saveJoinToCreateConfig,
} from '../utils/database.js';
import {
  COUNTER_TYPE_CONFIG,
  getServerCounters,
  saveServerCounters,
  updateCounter,
} from '../services/serverstatsService.js';
import { getAllReactionRoleMessages } from '../services/reactionRoleService.js';
import { getGuildMusicData } from '../services/music/playerStore.js';
import {
  parseDuration as parseGiveawayDuration,
  validatePrize,
  validateWinnerCount,
  createGiveawayEmbed,
  createGiveawayButtons,
  endGiveaway,
} from '../services/giveawayService.js';
import { getGuildGiveaways, saveGiveaway } from '../utils/giveaways.js';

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

    'saved-general': ['success', 'Moderation settings saved.'],
    'saved-community': ['success', 'Community settings saved.'],
    'saved-logging': ['success', 'Logging and ticket settings saved.'],

    'saved-leveling': ['success', 'Leveling settings saved.'],
    'saved-applications': ['success', 'Application settings saved.'],
    'saved-voice': ['success', 'Join-to-create settings saved.'],
    'saved-counters': ['success', 'Server statistics saved and selected channels refreshed.'],
    'saved-counters-warning': ['info', 'Counter configuration saved, but one or more channels could not be renamed. Check BoberBot permissions.'],
    'giveaway-created': ['success', 'Giveaway created and published to Discord.'],
    'giveaway-ended': ['success', 'Giveaway ended and winners were announced.'],
    'giveaway-invalid': ['error', 'Giveaway settings are invalid or the selected giveaway is no longer active.'],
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

function renderServerDashboard(session, guild, config, scan, noticeKey, client, modules = {}) {
  const verification = config?.verification || {};
  const welcomeConfig = modules.welcome || {};
  const levelingConfig = modules.leveling || {};
  const applicationSettings = modules.applications || {};
  const joinToCreateConfig = modules.joinToCreate || {};
  const serverCounters = Array.isArray(modules.serverCounters) ? modules.serverCounters : [];
  const reactionRoleMessages = Array.isArray(modules.reactionRoles) ? modules.reactionRoles : [];
  const giveaways = Array.isArray(modules.giveaways) ? modules.giveaways : [];
  const musicPlayer = modules.musicPlayer || null;
  const musicSession = modules.musicSession || {};
  const verificationSettings = getVerificationWebSettings(config);
  const verificationConfigured = Boolean(verification.enabled && verification.mode === 'web' && verification.web);
  const verificationEnabled = verificationConfigured && verificationSettings.enabled !== false;
  const notice = getNotice(noticeKey);
  const displayName = session.user.global_name || session.user.username || 'Discord user';
  const verifyChannel = verification.channelId ? guild.channels.cache.get(verification.channelId) : null;
  const verifiedRole = verification.verifiedRoleId || verification.roleId;
  const verifiedRoleObject = verifiedRole ? guild.roles.cache.get(verifiedRole) : null;
  const unverifiedRoleObject = verification.unverifiedRoleId ? guild.roles.cache.get(verification.unverifiedRoleId) : null;

  const mutableChannels = [...guild.channels.cache.values()].filter(channel => !channel?.isThread?.());
  const voiceChannels = [...guild.channels.cache.values()].filter(channel => channel?.type === 2).sort((a, b) => Number(a.position || 0) - Number(b.position || 0));
  const categoryChannels = [...guild.channels.cache.values()].filter(channel => channel?.type === 4).sort((a, b) => Number(a.position || 0) - Number(b.position || 0));
  const textChannels = [...guild.channels.cache.values()]
    .filter(channel => typeof channel?.isTextBased === 'function' && channel.isTextBased() && !(channel.isThread?.()))
    .sort((a, b) => Number(a.position || 0) - Number(b.position || 0));
  const giveawayChannels = textChannels.filter(channel => channel.type === ChannelType.GuildText);
  const assignableRoles = [...guild.roles.cache.values()]
    .filter(role => role.id !== guild.id && !role.managed)
    .sort((a, b) => Number(b.position || 0) - Number(a.position || 0));

  const channelSelect = (name, label, selected) => {
    const options = textChannels.map(channel =>
      '<option value="' + escapeHtml(channel.id) + '"' + (channel.id === selected ? ' selected' : '') + '>#' +
      escapeHtml(channel.name) + '</option>'
    ).join('');
    return '<div class="field"><label for="' + escapeHtml(name) + '">' + escapeHtml(label) + '</label><select id="' +
      escapeHtml(name) + '" name="' + escapeHtml(name) + '"><option value="">Not configured</option>' + options + '</select></div>';
  };
  const voiceChannelSelect = (name, label, selectedValues = []) => {
    const selected = Array.isArray(selectedValues) ? selectedValues : [];
    const options = voiceChannels.map(channel =>
      '<option value="' + escapeHtml(channel.id) + '"' + (selected.includes(channel.id) ? ' selected' : '') + '>' +
      escapeHtml(channel.name) + '</option>'
    ).join('');
    return '<div class="field"><label for="' + escapeHtml(name) + '">' + escapeHtml(label) +
      '</label><select id="' + escapeHtml(name) + '" name="' + escapeHtml(name) +
      '" multiple size="4">' + options + '</select><span class="meta">Use Ctrl or Command to select multiple trigger channels.</span></div>';
  };
  const giveawayChannelSelect = (selected = '') => {
    const options = giveawayChannels.map(channel =>
      '<option value="' + escapeHtml(channel.id) + '"' + (channel.id === selected ? ' selected' : '') + '>#' +
      escapeHtml(channel.name) + '</option>'
    ).join('');
    return '<div class="field"><label for="giveawayChannel">Giveaway channel</label><select id="giveawayChannel" name="channelId" required>' +
      '<option value="">Choose a text channel</option>' + options + '</select></div>';
  };
  const counterChannelSelect = (name, label, selected) => {
    const options = mutableChannels.map(channel =>
      '<option value="' + escapeHtml(channel.id) + '"' + (channel.id === selected ? ' selected' : '') + '>' +
      escapeHtml(channel.name) + ' (' + escapeHtml(channel.type === 2 ? 'Voice' : channel.type === 4 ? 'Category' : 'Text/Other') + ')</option>'
    ).join('');
    return '<div class="field"><label for="' + escapeHtml(name) + '">' + escapeHtml(label) +
      '</label><select id="' + escapeHtml(name) + '" name="' + escapeHtml(name) +
      '"><option value="">Disabled</option>' + options + '</select></div>';
  };
  const categorySelect = (name, label, selected) => {
    const options = categoryChannels.map(channel =>
      '<option value="' + escapeHtml(channel.id) + '"' + (channel.id === selected ? ' selected' : '') + '>' +
      escapeHtml(channel.name) + '</option>'
    ).join('');
    return '<div class="field"><label for="' + escapeHtml(name) + '">' + escapeHtml(label) +
      '</label><select id="' + escapeHtml(name) + '" name="' + escapeHtml(name) +
      '"><option value="">No category</option>' + options + '</select></div>';
  };
  const roleSelect = (name, label, selected) => {
    const options = assignableRoles.map(role =>
      '<option value="' + escapeHtml(role.id) + '"' + (role.id === selected ? ' selected' : '') + '>' +
      escapeHtml(role.name) + '</option>'
    ).join('');
    return '<div class="field"><label for="' + escapeHtml(name) + '">' + escapeHtml(label) + '</label><select id="' +
      escapeHtml(name) + '" name="' + escapeHtml(name) + '"><option value="">Not configured</option>' + options + '</select></div>';
  };
  const textInput = (name, label, value, maxLength, placeholder) =>
    '<div class="field"><label for="' + escapeHtml(name) + '">' + escapeHtml(label) + '</label><input id="' +
    escapeHtml(name) + '" name="' + escapeHtml(name) + '" type="text" maxlength="' + Number(maxLength) +
    '" value="' + escapeHtml(value || '') + '" placeholder="' + escapeHtml(placeholder || '') + '"></div>';
  const choiceSelect = (name, label, enabled) =>
    '<div class="field"><label for="' + escapeHtml(name) + '">' + escapeHtml(label) + '</label><select id="' +
    escapeHtml(name) + '" name="' + escapeHtml(name) + '"><option value="yes"' + (enabled ? ' selected' : '') +
    '>Enabled</option><option value="no"' + (!enabled ? ' selected' : '') + '>Disabled</option></select></div>';
  const formOpen = action =>
    '<form method="post" action="/dashboard/server/' + encodeURIComponent(guild.id) + '/settings/' + action + '">' +
    csrfField(session.csrfToken);
  const formClose = label =>
    '<div class="actions"><button class="btn" type="submit">' + escapeHtml(label) + '</button></div></form>';
  const statCard = (label, value, caption) =>
    '<article class="card metric"><div class="eyebrow">' + escapeHtml(label) + '</div><div class="value">' +
    escapeHtml(value) + '</div><div class="meta">' + escapeHtml(caption || '') + '</div></article>';
  const statePill = (enabled, activeLabel, inactiveLabel) =>
    '<span class="pill status"><span class="dot ' + (enabled ? 'active' : 'paused') + '"></span>' +
    (enabled ? activeLabel : inactiveLabel) + '</span>';
  const moduleCard = (title, description, enabled, activeLabel, inactiveLabel, anchor) =>
    '<a class="module-card" href="#' + escapeHtml(anchor) + '"><div class="module-top"><strong>' +
    escapeHtml(title) + '</strong>' + statePill(enabled, activeLabel, inactiveLabel) + '</div><p>' +
    escapeHtml(description) + '</p><span class="module-link">Open settings →</span></a>';

  const commandCount = Number(client?.commands?.size || 0);
  const roleCount = Number(guild.roles?.cache?.size || 0);
  const channelCount = Number(guild.channels?.cache?.size || 0);
  const memberCount = Number(guild.memberCount || 0);
  const ping = Number.isFinite(Number(client?.ws?.ping)) && Number(client.ws.ping) >= 0
    ? Math.round(Number(client.ws.ping)) + ' ms'
    : 'Unavailable';
  const uptimeSeconds = Math.max(0, Math.floor(process.uptime()));
  const uptime = Math.floor(uptimeSeconds / 86400) + 'd ' +
    Math.floor((uptimeSeconds % 86400) / 3600) + 'h ' +
    Math.floor((uptimeSeconds % 3600) / 60) + 'm';
  const logging = config?.logging || {};
  const loggingChannels = logging.channels || {};
  const ticketLogging = config?.ticketLogging || {};
  const welcomeConfigured = Boolean(welcomeConfig.enabled && welcomeConfig.channelId);
  const levelingConfigured = Boolean(levelingConfig.enabled);
  const joinToCreateConfigured = Boolean(joinToCreateConfig.enabled && Array.isArray(joinToCreateConfig.triggerChannels) && joinToCreateConfig.triggerChannels.length);
  
  const moderationConfigured = Boolean(config?.modRole || config?.adminRole);
  const ticketConfigured = Boolean(ticketLogging.lifecycleChannelId || ticketLogging.transcriptChannelId);
  const applicationsConfigured = Boolean(applicationSettings.enabled && applicationSettings.applicationChannelId);
  const birthdayConfigured = Boolean(config?.birthdayChannelId);
  const verificationStatus = verificationConfigured && verificationEnabled;

  const noticeMarkup = notice
    ? '<div class="notice ' + (notice[0] === 'error' ? 'error' : notice[0] === 'success' ? 'success' : '') +
      '" role="status">' + notice[1] + '</div>'
    : '';

  const scanCard = scan
    ? '<div class="grid">' +
      statCard('Scan status', scanStatus(scan), 'Last update: ' + formatDate(scan.updatedAt)) +
      statCard('Members processed', String(Number(scan.processed || 0)), 'Verified: ' + Number(scan.verified || 0) +
        ' · Unverified: ' + Number(scan.unverified || 0)) +
      statCard('Direct messages sent', String(Number(scan.dmsSent || 0)), 'Delivery failures: ' + Number(scan.dmsFailed || 0)) +
      statCard('Messages cleaned', String(Number(scan.deletedDms || 0)), 'Delete errors: ' + Number(scan.dmDeleteFailed || 0) +
        ' · Other errors: ' + Number(scan.errors || 0)) +
      '</div>'
    : '<div class="empty">No member scan has been recorded yet.</div>';

  const verificationSetup = verificationConfigured
    ? '<div class="grid compact-grid">' +
      statCard('Verification channel', verifyChannel ? '#' + verifyChannel.name : 'Unavailable', 'Configured in Discord') +
      statCard('Verified role', verifiedRoleObject ? verifiedRoleObject.name : 'Unavailable', 'Assigned after successful verification') +
      statCard('Unverified role', unverifiedRoleObject ? unverifiedRoleObject.name : 'Unavailable', 'Applied while verification is pending') +
      '</div>'
    : '<div class="notice">Web verification is not configured. Run <strong>/verify-auto-setup</strong> once in Discord, then manage it here.</div>';

  const verificationControls = verificationConfigured
    ? '<div class="panel-card">' +
      '<div class="panel-card-head"><div><h3>Verification controls</h3><p>Manage the current web-verification flow.</p></div>' +
      statePill(verificationEnabled, 'Enabled', 'Paused') + '</div>' +
      '<div class="actions">' +
      formButton(guild.id, 'toggle', verificationEnabled ? 'Pause verification' : 'Resume verification', session.csrfToken, verificationEnabled ? 'danger' : 'success') +
      formButton(guild.id, 'rescan', 'Rescan members', session.csrfToken, 'secondary') +
      formButton(guild.id, 'resend', 'Resend links', session.csrfToken, 'secondary') +
      '</div></div>' +
      '<div class="panel-card"><div class="panel-card-head"><div><h3>Security settings</h3><p>Limits and delivery settings for verification links and codes.</p></div></div>' +
      '<form method="post" action="/dashboard/server/' + encodeURIComponent(guild.id) + '/settings">' + csrfField(session.csrfToken) +
      '<div class="form-grid">' +
      '<div class="field"><label for="linkTtlMinutes">Link lifetime (10–1440 minutes)</label><input id="linkTtlMinutes" name="linkTtlMinutes" type="number" min="10" max="1440" step="1" required value="' + Number(verificationSettings.linkTtlMinutes) + '"></div>' +
      '<div class="field"><label for="codeTtlMinutes">Code lifetime (1–15 minutes)</label><input id="codeTtlMinutes" name="codeTtlMinutes" type="number" min="1" max="15" step="1" required value="' + Number(verificationSettings.codeTtlMinutes) + '"></div>' +
      '<div class="field"><label for="maxCodeAttempts">Maximum code attempts (3–10)</label><input id="maxCodeAttempts" name="maxCodeAttempts" type="number" min="3" max="10" step="1" required value="' + Number(verificationSettings.maxCodeAttempts) + '"></div>' +
      '<div class="field"><label for="lockoutMinutes">Lockout duration (1–1440 minutes)</label><input id="lockoutMinutes" name="lockoutMinutes" type="number" min="1" max="1440" step="1" required value="' + Number(verificationSettings.lockoutMinutes) + '"></div>' +
      choiceSelect('dmEnabled', 'Send verification DMs', verificationSettings.dmEnabled) +
      '</div><div class="actions"><button class="btn" type="submit">Save verification settings</button></div></form></div>' +
      '<div class="panel-card danger-panel"><h3>Verification-message cleanup</h3><p>Deletes only BoberBot messages containing personal verification links or verification codes, then sends fresh links to members who still need verification. Other direct messages are not deleted.</p>' +
      formButton(guild.id, 'reset-dms', 'Delete old verification messages + send new links', session.csrfToken, 'danger', true) + '</div>'
    : '';

  const styles =
    '<style>' +
    'body{padding:18px}main{width:min(100%,1500px);padding:20px;background:#0b1424;border-color:#263852}.dashboard{display:grid;grid-template-columns:230px minmax(0,1fr);gap:20px;align-items:start}.sidebar{position:sticky;top:16px;padding:17px;border:1px solid #293750;border-radius:17px;background:#0e1a2c}.side-brand{display:flex;align-items:center;gap:10px;padding:3px 4px 18px;border-bottom:1px solid #26364f}.side-logo{width:38px;height:38px;display:grid;place-items:center;border-radius:12px;background:#233e70;font-size:21px}.side-brand strong{display:block}.side-brand span{font-size:11px;color:#8ea2c0}.side-nav{display:grid;gap:5px;margin-top:16px}.side-nav a{display:flex;align-items:center;gap:11px;padding:10px 11px;border-radius:9px;color:#adbed8;text-decoration:none;font-size:13px;font-weight:650}.side-nav a:hover,.side-nav a:focus{background:#1b2c47;color:#fff}.side-nav .nav-icon{width:19px;text-align:center;font-size:15px}.side-footer{margin-top:18px;padding-top:14px;border-top:1px solid #26364f}.content{min-width:0}.content-header{display:flex;align-items:center;justify-content:space-between;gap:15px;flex-wrap:wrap;margin-bottom:20px}.account{display:flex;align-items:center;gap:9px;color:#9eb0ca;font-size:12px}.hero{padding:22px;border:1px solid #2b4263;border-radius:17px;background:radial-gradient(ellipse at 90% 0%,#1d3760 0,#12233b 52%,#101b2c 100%);margin-bottom:17px}.hero-row{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap}.hero h1{margin:5px 0 8px;font-size:clamp(26px,4vw,36px)}.hero p{margin:0;color:#aabbd4}.section-block{scroll-margin-top:16px;margin-top:22px}.section-heading{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin-bottom:12px}.section-heading h2{margin:4px 0 0;font-size:20px}.section-heading p{margin:5px 0 0;color:#92a5c1;font-size:13px}.metric-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:11px}.metric{min-width:0}.metric .value{font-size:24px}.metric .meta{min-height:17px}.compact-grid{grid-template-columns:repeat(auto-fit,minmax(180px,1fr))}.module-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:11px}.module-card{display:block;padding:15px;border:1px solid #293750;border-radius:13px;background:#101b2e;text-decoration:none;color:#edf2ff;transition:background .15s,border-color .15s}.module-card:hover{background:#14243a;border-color:#48658e}.module-top{display:flex;align-items:center;justify-content:space-between;gap:10px}.module-card p{margin:9px 0 12px;color:#9badc8;font-size:12px;line-height:1.55}.module-link{font-size:12px;font-weight:700;color:#9bc0ff}.pill{white-space:nowrap}.panel-card{padding:18px;border:1px solid #293750;border-radius:14px;background:#101b2e;margin-top:12px}.panel-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}.panel-card h3{margin:0 0 5px}.panel-card p{margin:0;color:#9badc8;font-size:12px;line-height:1.6}.form-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.field-wide{grid-column:1/-1}.field select[multiple]{min-height:110px}.panel-card .actions{margin-top:14px}.panel-card form .actions form{margin:0}.danger-panel{border-color:#66404b}.danger-panel form{margin-top:14px}.muted-line{color:#91a2bd;font-size:12px;line-height:1.6}.quick-actions{display:flex;gap:8px;flex-wrap:wrap}.section-anchor{height:1px;scroll-margin-top:15px}.overview-grid{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(260px,.7fr);gap:12px}.info-list{display:grid;gap:10px}.info-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:9px;border-bottom:1px solid #26364f;font-size:13px}.info-row:last-child{padding:0;border:0}.info-row span:first-child{color:#91a2bd}.empty{margin-top:10px}@media(max-width:1000px){.dashboard{grid-template-columns:190px minmax(0,1fr)}.metric-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:720px){body{padding:8px}main{padding:12px}.dashboard{grid-template-columns:1fr}.sidebar{position:static}.side-nav{grid-template-columns:repeat(2,minmax(0,1fr))}.content-header{margin-top:2px}.module-grid,.overview-grid,.form-grid{grid-template-columns:1fr}.hero{padding:17px}.metric-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}' +
    '</style>';

  const sidebar =
    '<aside class="sidebar"><div class="side-brand"><div class="side-logo">🦫</div><div><strong>BoberBot</strong><span>SERVER CONTROL</span></div></div>' +
    '<nav class="side-nav" aria-label="Dashboard navigation">' +
    '<a href="#overview"><span class="nav-icon">⌂</span>Overview</a>' +
    '<a href="#moderation"><span class="nav-icon">◈</span>Moderation</a>' +
    '<a href="#community"><span class="nav-icon">✦</span>Community</a>' +
    '<a href="#leveling"><span class="nav-icon">★</span>Leveling</a>' +
    '<a href="#applications"><span class="nav-icon">▣</span>Applications</a>' +
    '<a href="#voice"><span class="nav-icon">♫</span>Voice rooms</a>' +
    '<a href="#serverstats"><span class="nav-icon">◷</span>Server stats</a>' +
    '<a href="#reactionroles"><span class="nav-icon">◎</span>Reaction Roles</a>' +
    '<a href="#giveaways"><span class="nav-icon">🎁</span>Giveaways</a>' +
    '<a href="#music"><span class="nav-icon">♫</span>Music</a>' +
    '<a href="#logging"><span class="nav-icon">▤</span>Logging & tickets</a>' +
    '<a href="#verification"><span class="nav-icon">✓</span>Verification</a>' +
    '<a href="#modules"><span class="nav-icon">▦</span>Modules</a>' +
    '<a href="#system"><span class="nav-icon">⚙</span>System</a>' +
    '</nav><div class="side-footer"><div class="muted small">Signed in as</div><strong class="small">' +
    escapeHtml(displayName) + '</strong><div class="actions"><a class="btn secondary smallbtn" href="/dashboard">Servers</a></div></div></aside>';

  const overview =
    '<section class="hero" id="overview"><div class="hero-row"><div><div class="eyebrow">Server overview</div><h1>' +
    escapeHtml(guild.name) + '</h1><p>Manage BoberBot features and settings for this Discord server.</p></div>' +
    statePill(Boolean(client?.isReady?.()), 'Bot online', 'Bot offline') + '</div></section>' +
    '<div class="metric-grid">' +
    statCard('Members', memberCount.toLocaleString('en-US'), 'Discord server member count') +
    statCard('Channels', channelCount.toLocaleString('en-US'), 'Cached server channels') +
    statCard('Roles', roleCount.toLocaleString('en-US'), 'Cached server roles') +
    statCard('Loaded commands', commandCount.toLocaleString('en-US'), 'Commands registered by BoberBot') +
    '</div>' +
    '<div class="overview-grid section-block"><div class="panel-card"><div class="section-heading"><div><div class="eyebrow">Configuration</div><h2>Module status</h2><p>Based on saved server settings.</p></div></div>' +
    '<div class="module-grid">' +
    moduleCard('Moderation', 'Server moderation roles and command permissions.', moderationConfigured, 'Configured', 'Needs setup', 'moderation') +
    moduleCard('Welcome & community', 'Welcome channel, join message and automatic role.', welcomeConfigured, 'Configured', 'Needs setup', 'community') +
    moduleCard('Logging', 'Audit and application event destinations.', Boolean(logging.enabled), 'Enabled', 'Disabled', 'logging') +
    moduleCard('Tickets', 'Ticket lifecycle and transcript channels.', ticketConfigured, 'Configured', 'Needs setup', 'logging') +
    moduleCard('Verification', 'Web verification and member onboarding.', verificationStatus, 'Enabled', verificationConfigured ? 'Paused' : 'Not set up', 'verification') +
    moduleCard('Applications', 'Application workflow and review settings.', applicationsConfigured, 'Enabled', 'Disabled', 'applications') +
    moduleCard('Leveling', 'XP and level-up configuration.', levelingConfigured, 'Enabled', 'Disabled', 'leveling') +
    moduleCard('Join to Create', 'Temporary voice rooms.', joinToCreateConfigured, 'Enabled', 'Disabled', 'voice') +
    moduleCard('Server statistics', 'Automatic channel-name counters.', serverCounters.length > 0, serverCounters.length + ' configured', 'Not configured', 'serverstats') +
    moduleCard('Reaction Roles', 'Saved self-service role menus.', reactionRoleMessages.length > 0, reactionRoleMessages.length + ' messages', 'Not configured', 'reactionroles') +
    moduleCard('Giveaways', 'Stored contests and winner actions.', giveaways.length > 0, giveaways.length + ' stored', 'No giveaways', 'giveaways') +
    moduleCard('Music', 'Live player and Lavalink status.', Boolean(musicPlayer?.current), 'Playing', 'Idle', 'music') +
    '</div></div><div class="panel-card"><div class="eyebrow">Live status</div><h2>Bot connection</h2><div class="info-list">' +
    '<div class="info-row"><span>Gateway latency</span><strong>' + escapeHtml(ping) + '</strong></div>' +
    '<div class="info-row"><span>Process uptime</span><strong>' + escapeHtml(uptime) + '</strong></div>' +
    '<div class="info-row"><span>Bot account</span><strong>' + escapeHtml(client?.user?.tag || 'Unavailable') + '</strong></div>' +
    '<div class="info-row"><span>Birthday channel</span><strong>' + (birthdayConfigured ? 'Configured' : 'Not set') + '</strong></div>' +
    '</div><p class="muted-line" style="margin-top:13px">Statistics are read from the active Discord client and server cache.</p></div></div>';

  const moderation =
    '<section class="section-block" id="moderation"><div class="section-heading"><div><div class="eyebrow">Permissions & commands</div><h2>Moderation settings</h2><p>Set the server roles used by BoberBot moderation and command defaults.</p></div>' +
    statePill(moderationConfigured, 'Roles configured', 'Roles not configured') + '</div>' +
    '<div class="panel-card">' + formOpen('general') +
    '<div class="form-grid">' +
    textInput('prefix', 'Command prefix', config?.prefix || '!', 10, '!') +
    roleSelect('modRole', 'Moderator role', config?.modRole || '') +
    roleSelect('adminRole', 'Administrator role', config?.adminRole || '') +
    '</div><p class="muted-line" style="margin-top:12px">Role assignments are validated against roles in this server before saving.</p>' +
    formClose('Save moderation settings') + '</div></section>';

  const community =
    '<section class="section-block" id="community"><div class="section-heading"><div><div class="eyebrow">Member experience</div><h2>Welcome & community</h2><p>Configure welcome messages, goodbye messages and member roles.</p></div>' +
    statePill(welcomeConfigured, 'Welcome enabled', 'Welcome disabled') + '</div>' +
    '<div class="panel-card">' + formOpen('community') +
    '<div class="form-grid">' +
    choiceSelect('welcomeEnabled', 'Welcome messages', Boolean(welcomeConfig.enabled)) +
    channelSelect('welcomeChannel', 'Welcome channel', welcomeConfig.channelId || '') +
    choiceSelect('welcomePing', 'Mention the new member', Boolean(welcomeConfig.welcomePing)) +
    '<div class="field field-wide"><label for="welcomeMessage">Welcome message</label><textarea id="welcomeMessage" name="welcomeMessage" rows="3" maxlength="1000" placeholder="Welcome {user} to {server}!">' +
    escapeHtml(welcomeConfig.welcomeMessage || '') + '</textarea><span class="meta">Supported placeholders depend on the welcome module.</span></div>' +
    choiceSelect('goodbyeEnabled', 'Goodbye messages', Boolean(welcomeConfig.goodbyeEnabled)) +
    channelSelect('goodbyeChannel', 'Goodbye channel', welcomeConfig.goodbyeChannelId || '') +
    choiceSelect('goodbyePing', 'Mention the departing member', Boolean(welcomeConfig.goodbyePing)) +
    '<div class="field field-wide"><label for="leaveMessage">Goodbye message</label><textarea id="leaveMessage" name="leaveMessage" rows="2" maxlength="1000">' +
    escapeHtml(welcomeConfig.leaveMessage || '') + '</textarea></div>' +
    roleSelect('autoRole', 'Automatic member role', config?.autoRole || '') +
    channelSelect('birthdayChannelId', 'Birthday announcement channel', config?.birthdayChannelId || '') +
    '</div>' + formClose('Save community settings') + '</div></section>';

  const levelingSection =
    '<section class="section-block" id="leveling"><div class="section-heading"><div><div class="eyebrow">Engagement</div><h2>Leveling</h2><p>Configure XP earning, cooldowns and level-up announcements.</p></div>' +
    statePill(levelingConfigured, 'Enabled', 'Disabled') + '</div>' +
    '<div class="panel-card">' + formOpen('leveling') +
    '<div class="form-grid">' +
    choiceSelect('levelingEnabled', 'Leveling system', Boolean(levelingConfig.enabled)) +
    '<div class="field"><label for="xpPerMessage">XP per message (1–1000)</label><input id="xpPerMessage" name="xpPerMessage" type="number" min="1" max="1000" required value="' + Number(levelingConfig.xpPerMessage ?? 10) + '"></div>' +
    '<div class="field"><label for="xpPerMinute">XP per minute (0–1000)</label><input id="xpPerMinute" name="xpPerMinute" type="number" min="0" max="1000" required value="' + Number(levelingConfig.xpPerMinute ?? 60) + '"></div>' +
    choiceSelect('cooldownEnabled', 'XP cooldown', levelingConfig.cooldownEnabled !== false) +
    choiceSelect('messageLengthMultiplier', 'Message length multiplier', levelingConfig.messageLengthMultiplier !== false) +
    choiceSelect('levelUpMessages', 'Level-up announcements', levelingConfig.levelUpMessages !== false) +
    channelSelect('levelUpChannel', 'Level-up channel', levelingConfig.levelUpChannel || '') +
    '</div>' + formClose('Save leveling settings') + '</div></section>';

  const applicationsSection =
    '<section class="section-block" id="applications"><div class="section-heading"><div><div class="eyebrow">Member onboarding</div><h2>Applications</h2><p>Configure the application channel, review logs and retention periods.</p></div>' +
    statePill(applicationsConfigured, 'Enabled', 'Disabled') + '</div>' +
    '<div class="panel-card">' + formOpen('applications') +
    '<div class="form-grid">' +
    choiceSelect('applicationsEnabled', 'Applications system', Boolean(applicationSettings.enabled)) +
    channelSelect('applicationChannelId', 'Application channel', applicationSettings.applicationChannelId || '') +
    channelSelect('applicationLogChannelId', 'Application review log channel', applicationSettings.logChannelId || '') +
    '<div class="field"><label for="minAccountAge">Minimum account age (days)</label><input id="minAccountAge" name="minAccountAge" type="number" min="0" max="3650" required value="' + Number(applicationSettings.minAccountAge ?? 0) + '"></div>' +
    '<div class="field"><label for="maxApplications">Maximum applications</label><input id="maxApplications" name="maxApplications" type="number" min="1" max="10" required value="' + Number(applicationSettings.maxApplications ?? 1) + '"></div>' +
    '<div class="field"><label for="applicationCooldown">Cooldown (days)</label><input id="applicationCooldown" name="applicationCooldown" type="number" min="0" max="3650" required value="' + Number(applicationSettings.cooldown ?? 7) + '"></div>' +
    choiceSelect('allowMultipleApplications', 'Allow multiple applications', Boolean(applicationSettings.allowMultipleApplications)) +
    choiceSelect('requireVerification', 'Require verified account', Boolean(applicationSettings.requireVerification)) +
    '<div class="field"><label for="pendingRetentionDays">Pending application retention (days)</label><input id="pendingRetentionDays" name="pendingRetentionDays" type="number" min="1" max="3650" required value="' + Number(applicationSettings.pendingApplicationRetentionDays ?? 30) + '"></div>' +
    '<div class="field"><label for="reviewedRetentionDays">Reviewed application retention (days)</label><input id="reviewedRetentionDays" name="reviewedRetentionDays" type="number" min="1" max="3650" required value="' + Number(applicationSettings.reviewedApplicationRetentionDays ?? 14) + '"></div>' +
    '<div class="field field-wide"><label for="customWelcomeMessage">Application welcome message</label><textarea id="customWelcomeMessage" name="customWelcomeMessage" rows="2" maxlength="1000">' +
    escapeHtml(applicationSettings.customWelcomeMessage || '') + '</textarea></div>' +
    '</div>' + formClose('Save application settings') + '</div></section>';

  const voiceSection =
    '<section class="section-block" id="voice"><div class="section-heading"><div><div class="eyebrow">Voice channels</div><h2>Join to Create</h2><p>Configure temporary voice rooms and their trigger channels.</p></div>' +
    statePill(joinToCreateConfigured, 'Enabled', 'Disabled') + '</div>' +
    '<div class="panel-card">' + formOpen('voice') +
    '<div class="form-grid">' +
    choiceSelect('joinToCreateEnabled', 'Join to Create system', Boolean(joinToCreateConfig.enabled)) +
    voiceChannelSelect('triggerChannels', 'Trigger voice channels', joinToCreateConfig.triggerChannels || []) +
    categorySelect('categoryId', 'Temporary channel category', joinToCreateConfig.categoryId || '') +
    textInput('channelNameTemplate', 'Channel name template', joinToCreateConfig.channelNameTemplate || "{username}'s Room", 100, "{username}'s Room") +
    '<div class="field"><label for="userLimit">Default user limit (0 = unlimited)</label><input id="userLimit" name="userLimit" type="number" min="0" max="99" required value="' + Number(joinToCreateConfig.userLimit ?? 0) + '"></div>' +
    '</div><p class="muted-line" style="margin-top:12px">Only voice channels from this server can be used as triggers, and only category channels can be selected as the destination category.</p>' +
    formClose('Save voice settings') + '</div></section>';

  const giveawayCards = [...giveaways]
    .sort((a, b) => Number(b.createdAt ? new Date(b.createdAt).getTime() : 0) - Number(a.createdAt ? new Date(a.createdAt).getTime() : 0))
    .slice(0, 20)
    .map(giveaway => {
      const ended = giveaway.ended === true || giveaway.isEnded === true;
      const channel = guild.channels.cache.get(String(giveaway.channelId || ''));
      const messageId = String(giveaway.messageId || '');
      const validMessageId = /^\d{17,20}$/.test(messageId);
      const endTime = Number(giveaway.endsAt || giveaway.endTime || 0);
      const status = ended ? 'Ended' : endTime > 0 && endTime <= Date.now() ? 'Awaiting finalization' : 'Active';
      const link = validMessageId && /^\d{17,20}$/.test(String(giveaway.channelId || ''))
        ? '<a href="https://discord.com/channels/' + encodeURIComponent(guild.id) + '/' + encodeURIComponent(giveaway.channelId) + '/' + encodeURIComponent(messageId) + '" target="_blank" rel="noopener noreferrer">Open giveaway ↗</a>'
        : '<span class="muted small">Message link unavailable</span>';
      const endButton = !ended && validMessageId
        ? formButton(guild.id, 'giveaways/' + messageId + '/end', 'End giveaway now', session.csrfToken, 'secondary')
        : '';
      return '<article class="card"><div class="module-top"><strong>' + escapeHtml(giveaway.prize || 'Untitled giveaway') +
        '</strong><span class="pill">' + status + '</span></div><div class="meta">Channel: ' +
        escapeHtml(channel ? '#' + channel.name : 'Unavailable') + ' · Entries: ' + Number(giveaway.participants?.length || 0) +
        ' · Winners: ' + Number(giveaway.winnerCount || 1) + '</div><div class="meta">Ends: ' +
        escapeHtml(formatDate(endTime)) + '</div><div class="actions">' + link + endButton + '</div></article>';
    }).join('');

  const giveawaysSection =
    '<section class="section-block" id="giveaways"><div class="section-heading"><div><div class="eyebrow">Community events</div><h2>Giveaways</h2><p>Create a giveaway and manage active contests.</p></div>' +
    '<span class="pill">' + giveaways.length + ' stored</span></div>' +
    '<div class="panel-card"><div class="panel-card-head"><div><h3>Create giveaway</h3><p>Uses the same giveaway engine and entry buttons as the Discord command.</p></div></div>' +
    '<form method="post" action="/dashboard/server/' + encodeURIComponent(guild.id) + '/giveaways/create">' + csrfField(session.csrfToken) +
    '<div class="form-grid">' +
    '<div class="field"><label for="giveawayPrize">Prize</label><input id="giveawayPrize" name="prize" type="text" maxlength="256" required placeholder="Example: Nitro or game key"></div>' +
    '<div class="field"><label for="giveawayDuration">Duration</label><input id="giveawayDuration" name="duration" type="text" maxlength="8" required placeholder="1h, 30m, 5d"></div>' +
    '<div class="field"><label for="giveawayWinners">Number of winners</label><input id="giveawayWinners" name="winners" type="number" min="1" max="10" value="1" required></div>' +
    giveawayChannelSelect('') +
    '</div><div class="actions"><button class="btn" type="submit">Create giveaway</button></div></form></div>' +
    (giveawayCards ? '<div class="grid section">' + giveawayCards + '</div>' :
      '<div class="empty">No giveaways have been created on this server yet.</div>') +
    '</section>';

  const musicTitle = musicPlayer?.current?.info?.title || 'Nothing is playing';
  const musicAuthor = musicPlayer?.current?.info?.author || '';
  const musicQueueLength = Number(musicPlayer?.queue?.length || 0);
  const musicVolume = Number.isFinite(Number(musicSession.volume)) ? Number(musicSession.volume) : 75;
  const musicLoop = String(musicSession.loop || musicPlayer?.loop || 'none');
  const musicNodes = client?.riffy?.nodeMap ? [...client.riffy.nodeMap.values()] : [];
  const connectedMusicNodes = musicNodes.filter(node => node?.connected).length;
  const musicSection =
    '<section class="section-block" id="music"><div class="section-heading"><div><div class="eyebrow">Audio player</div><h2>Music</h2><p>Live player and Lavalink status for this Discord server.</p></div>' +
    statePill(Boolean(musicPlayer?.current), musicPlayer?.paused ? 'Paused' : 'Playing', 'Idle') + '</div>' +
    '<div class="panel-card"><div class="module-top"><div><h3>' + escapeHtml(musicTitle) + '</h3><p>' + escapeHtml(musicAuthor) + '</p></div>' +
    '<span class="pill">' + (musicPlayer ? 'Player connected' : 'No active player') + '</span></div>' +
    '<div class="metric-grid section">' +
    statCard('Queue', String(musicQueueLength), 'Tracks waiting') +
    statCard('Volume', musicVolume + '%', 'Current server music session') +
    statCard('Loop', musicLoop, 'Current loop mode') +
    statCard('Lavalink nodes', connectedMusicNodes + ' / ' + musicNodes.length, 'Connected nodes') +
    '</div><p class="muted-line" style="margin-top:12px">Playback commands remain available in Discord. Lavalink node credentials are managed in hosting configuration and are never displayed here.</p></div></section>';

  const reactionRoleCards = reactionRoleMessages.map(record => {
    const channel = guild.channels.cache.get(String(record.channelId || ''));
    const roleEntries = record.roles && typeof record.roles === 'object' ? Object.entries(record.roles) : [];
    const rolePills = roleEntries.map(([emoji, roleId]) => {
      const role = guild.roles.cache.get(String(roleId));
      return '<span class="pill">' + escapeHtml(emoji) + ' → ' + escapeHtml(role?.name || 'Role unavailable') + '</span>';
    }).join(' ');
    const validLink = /^\d{17,20}$/.test(String(record.channelId || '')) && /^\d{17,20}$/.test(String(record.messageId || ''));
    const messageLink = validLink
      ? '<a href="https://discord.com/channels/' + encodeURIComponent(guild.id) + '/' + encodeURIComponent(record.channelId) + '/' + encodeURIComponent(record.messageId) + '" target="_blank" rel="noopener noreferrer">Open message ↗</a>'
      : '<span class="muted small">Message link unavailable</span>';
    return '<article class="card"><div class="module-top"><strong>' + escapeHtml(channel ? '#' + channel.name : 'Channel unavailable') +
      '</strong><span class="pill">' + roleEntries.length + ' role mappings</span></div><div class="actions">' +
      (rolePills || '<span class="muted small">No role mappings found</span>') +
      '</div><div class="meta">Message ID: ' + escapeHtml(record.messageId || 'Unknown') + '</div><div class="meta">' + messageLink + '</div></article>';
  }).join('');

  const reactionRolesSection =
    '<section class="section-block" id="reactionroles"><div class="section-heading"><div><div class="eyebrow">Self-service roles</div><h2>Reaction Roles</h2><p>Existing role menus saved by the bot for this server.</p></div>' +
    '<span class="pill">' + reactionRoleMessages.length + ' messages</span></div>' +
    (reactionRoleCards ? '<div class="grid">' + reactionRoleCards + '</div>' :
      '<div class="empty">No Reaction Roles messages are currently stored for this server. Create them with the existing Discord command.</div>') +
    '<div class="muted-line" style="margin-top:10px">This page is currently a read-only overview. Role mappings continue to be managed through the existing Discord interactions, which keep their role-safety checks.</div></section>';

  const serverStatsSection =
    '<section class="section-block" id="serverstats"><div class="section-heading"><div><div class="eyebrow">Automatic channel names</div><h2>Server statistics</h2><p>Choose channels that BoberBot updates with live member and bot counts.</p></div>' +
    statePill(serverCounters.some(counter => counter.enabled !== false), 'Counters configured', 'No counters configured') + '</div>' +
    '<div class="panel-card">' + formOpen('serverstats') +
    '<div class="form-grid">' +
    counterChannelSelect('counter_members', 'Total members + bots', serverCounters.find(counter => counter.type === 'members')?.channelId || '') +
    counterChannelSelect('counter_members_only', 'Human members', serverCounters.find(counter => counter.type === 'members_only')?.channelId || '') +
    counterChannelSelect('counter_bots', 'Bots only', serverCounters.find(counter => counter.type === 'bots')?.channelId || '') +
    '</div><p class="muted-line" style="margin-top:12px">BoberBot renames the selected Discord channels using its existing counter format. Clearing a selection removes that counter from the scheduled updates; it does not delete the channel.</p>' +
    formClose('Save server statistics') + '</div></section>';

  const loggingSection =
    '<section class="section-block" id="logging"><div class="section-heading"><div><div class="eyebrow">Audit trail & support</div><h2>Logging and tickets</h2><p>Choose channels used by existing logging and ticket services.</p></div>' +
    statePill(Boolean(logging.enabled), 'Logging enabled', 'Logging disabled') + '</div>' +
    '<div class="panel-card">' + formOpen('logging') +
    '<div class="form-grid">' +
    choiceSelect('loggingEnabled', 'Event logging', Boolean(logging.enabled)) +
    channelSelect('auditChannel', 'Audit log channel', loggingChannels.audit || '') +
    channelSelect('applicationsChannel', 'Applications log channel', loggingChannels.applications || '') +
    channelSelect('reportsChannel', 'Reports channel', loggingChannels.reports || '') +
    channelSelect('ticketLifecycleChannel', 'Ticket lifecycle channel', ticketLogging.lifecycleChannelId || '') +
    channelSelect('ticketTranscriptChannel', 'Ticket transcript channel', ticketLogging.transcriptChannelId || '') +
    '</div><p class="muted-line" style="margin-top:12px">Only the existing log and ticket channel settings are changed. Event filters and ignored users/channels are preserved.</p>' +
    formClose('Save logging and ticket settings') + '</div></section>';

  const verificationSection =
    '<section class="section-block" id="verification"><div class="section-heading"><div><div class="eyebrow">Account protection</div><h2>Web verification</h2><p>Existing verification controls, scan status and security limits.</p></div>' +
    statePill(verificationEnabled, 'Enabled', verificationConfigured ? 'Paused' : 'Not configured') + '</div>' +
    verificationSetup + verificationControls +
    '<div class="panel-card"><div class="eyebrow">Member scan</div><h3 style="margin-top:7px">Verification activity</h3>' + scanCard + '</div></section>';

  const modulesSection =
    '<section class="section-block" id="modules"><div class="section-heading"><div><div class="eyebrow">Bot features</div><h2>Installed modules</h2><p>Feature availability comes from the running bot and saved configuration.</p></div></div>' +
    '<div class="module-grid">' +
    moduleCard('Welcome & goodbye', 'Welcome channel and message settings.', welcomeConfigured, 'Configured', 'Needs setup', 'community') +
    moduleCard('Birthday announcements', 'Birthday announcement channel.', birthdayConfigured, 'Configured', 'Needs setup', 'community') +
    moduleCard('Applications', 'Application logging destination.', applicationsConfigured, 'Configured', 'Needs setup', 'logging') +
    moduleCard('Ticket transcripts', 'Transcript and ticket lifecycle destinations.', ticketConfigured, 'Configured', 'Needs setup', 'logging') +
    moduleCard('Web verification', 'Web-based member verification.', verificationConfigured, 'Configured', 'Not set up', 'verification') +
    moduleCard('Discord commands', 'Commands currently loaded by the bot.', commandCount > 0, commandCount + ' loaded', 'No commands loaded', 'system') +
    moduleCard('Leveling', 'XP, cooldown and level-up settings.', levelingConfigured, 'Enabled', 'Disabled', 'leveling') +
    moduleCard('Applications', 'Application workflow and retention settings.', applicationsConfigured, 'Enabled', 'Disabled', 'applications') +
    moduleCard('Join to Create', 'Temporary voice room settings.', joinToCreateConfigured, 'Enabled', 'Disabled', 'voice') +
    moduleCard('Server statistics', 'Automatic channel-name counters.', serverCounters.length > 0, serverCounters.length + ' configured', 'Not configured', 'serverstats') +
    moduleCard('Reaction Roles', 'Saved self-service role menus.', reactionRoleMessages.length > 0, reactionRoleMessages.length + ' messages', 'Not configured', 'reactionroles') +
    moduleCard('Giveaways', 'Stored giveaways and winner tools.', giveaways.length > 0, giveaways.length + ' stored', 'No giveaways', 'giveaways') +
    moduleCard('Music', 'Player state and Lavalink nodes.', Boolean(musicPlayer?.current), 'Playing', 'Idle', 'music') +
    '</div><div class="notice" style="margin-top:13px">Modules without an existing server-settings API are not given fake switches here. Their command functionality remains available in Discord; this panel exposes the settings that the current backend can safely save.</div></section>';

  const system =
    '<section class="section-block" id="system"><div class="section-heading"><div><div class="eyebrow">Runtime</div><h2>System information</h2><p>Live information from this bot process.</p></div></div>' +
    '<div class="panel-card"><div class="info-list">' +
    '<div class="info-row"><span>Discord bot</span><strong>' + escapeHtml(client?.user?.tag || 'Unavailable') + '</strong></div>' +
    '<div class="info-row"><span>Bot user ID</span><strong>' + escapeHtml(client?.user?.id || 'Unavailable') + '</strong></div>' +
    '<div class="info-row"><span>Gateway connection</span><strong>' + (client?.isReady?.() ? 'Connected' : 'Disconnected') + '</strong></div>' +
    '<div class="info-row"><span>Gateway latency</span><strong>' + escapeHtml(ping) + '</strong></div>' +
    '<div class="info-row"><span>Process uptime</span><strong>' + escapeHtml(uptime) + '</strong></div>' +
    '<div class="info-row"><span>Loaded commands</span><strong>' + commandCount + '</strong></div>' +
    '</div></div></section>';

  return pageShell(
    styles +
    '<div class="dashboard">' + sidebar +
    '<div class="content"><div class="content-header"><div><div class="eyebrow">BoberBot control panel</div><div class="muted small">Server administration</div></div>' +
    '<div class="account"><span>Signed in as ' + escapeHtml(displayName) + '</span>' + logoutForm(session.csrfToken) + '</div></div>' +
    noticeMarkup + overview + moderation + community + levelingSection + applicationsSection + voiceSection + serverStatsSection + reactionRolesSection + giveawaysSection + musicSection + loggingSection + verificationSection + modulesSection + system +
    '</div></div>',
    guild.name + ' · BoberBot Dashboard'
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
    const allowedOrigins = new Set([getBaseUrl().origin]);
    const hostHeaders = [
      req.get('x-forwarded-host'),
      req.get('host'),
    ];

    for (const rawHeader of hostHeaders) {
      if (typeof rawHeader !== 'string' || !rawHeader.trim()) continue;
      const host = rawHeader.split(',')[0].trim();
      try {
        const candidate = new URL('https://' + host);
        if (candidate.username || candidate.password || candidate.pathname !== '/' ||
            candidate.search || candidate.hash) {
          continue;
        }
        allowedOrigins.add(candidate.origin);
      } catch {
        // Ignore malformed proxy host headers; the configured public URL remains authoritative.
      }
    }

    const rawOrigin = req.get('origin');
    const origin = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';

    // Browsers may send the literal Origin value "null" for opaque origins.
    // Treat that value like an unavailable Origin header, not as a trusted
    // origin. The request must still pass the per-session CSRF token check.
    if (origin && origin.toLowerCase() !== 'null') {
      const parsedOrigin = new URL(origin);
      return parsedOrigin.protocol === 'https:' && allowedOrigins.has(parsedOrigin.origin);
    }

    const referer = req.get('referer');
    if (referer) {
      const parsedReferer = new URL(referer);
      return parsedReferer.protocol === 'https:' && allowedOrigins.has(parsedReferer.origin);
    }

    // If Origin is absent/opaque and Referer is absent, rely on the
    // cryptographically random, session-bound CSRF token checked below.
    return true;
  } catch {
    return false;
  }
}

function checkCsrf(req, session) {
  const originValid = trustedPostOrigin(req);
  const tokenPresent = typeof req.body?._csrf === 'string';
  const tokenValid = safeTokenEqual(req.body?._csrf, session.csrfToken);

  if (!originValid || !tokenValid) {
    // The console logger prints only the message field, not Winston metadata.
    // Keep safe diagnostics in the message so hosting logs show the actual cause.
    const diagnostic = {
      guildId: req.params.guildId || null,
      method: req.method,
      path: req.path,
      origin: req.get('origin') || null,
      referer: req.get('referer') || null,
      requestHost: req.get('host') || null,
      forwardedHost: req.get('x-forwarded-host') || null,
      contentType: req.get('content-type') || null,
      originValid,
      tokenPresent,
      tokenLength: typeof req.body?._csrf === 'string' ? req.body._csrf.length : 0,
      sessionTokenPresent: typeof session?.csrfToken === 'string',
      bodyKeys: Object.keys(req.body || {}),
      tokenValid,
    };
    logger.warn('Dashboard CSRF validation rejected a form submission | ' + JSON.stringify(diagnostic));
  }

  return originValid && tokenValid;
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
      const [config, scan, welcome, leveling, applications, joinToCreate, serverCounters, reactionRoles, giveaways] = await Promise.all([
        getGuildConfig(client, access.guild.id),
        getVerificationScanState(client, access.guild.id),
        getWelcomeConfig(client, access.guild.id),
        getLevelingConfig(client, access.guild.id),
        getApplicationSettings(client, access.guild.id),
        getJoinToCreateConfig(client, access.guild.id),
        getServerCounters(client, access.guild.id),
        getAllReactionRoleMessages(client, access.guild.id).catch(error => {
          logger.warn('Could not load Reaction Roles for dashboard', { guildId: access.guild.id, error: error.message });
          return [];
        }),
        getGuildGiveaways(client, access.guild.id),
      ]);
      return res.status(200).type('html').send(renderServerDashboard(
        access.session, access.guild, config, scan, req.query.notice, client,
        { welcome, leveling, applications, joinToCreate, serverCounters, reactionRoles, giveaways, musicPlayer: client.riffy?.players?.get(access.guild.id) || null, musicSession: getGuildMusicData(access.guild.id) }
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


  router.post('/dashboard/server/:guildId/settings/general', (req, res) =>
    handleProtectedPost(req, res, 'general-settings', async guild => {
      const current = await getGuildConfig(client, guild.id);
      const prefix = String(req.body?.prefix ?? '').trim();
      const modRoleId = String(req.body?.modRole || '').trim();
      const adminRoleId = String(req.body?.adminRole || '').trim();

      const validRole = id => !id || (
        /^\d{17,20}$/.test(id) &&
        guild.roles.cache.has(id) &&
        id !== guild.id &&
        !guild.roles.cache.get(id)?.managed
      );

      if (!prefix || prefix.length > 10 || /[\u0000-\u001f]/.test(prefix) ||
          !validRole(modRoleId) || !validRole(adminRoleId)) {
        return 'invalid';
      }

      current.prefix = prefix;
      current.modRole = modRoleId || null;
      current.adminRole = adminRoleId || null;
      await setGuildConfig(client, guild.id, current);
      return 'saved-general';
    })
  );


  router.post('/dashboard/server/:guildId/settings/community', (req, res) =>
    handleProtectedPost(req, res, 'community-settings', async guild => {
      const current = await getGuildConfig(client, guild.id);
      const welcomeChannelId = String(req.body?.welcomeChannel || '').trim();
      const goodbyeChannelId = String(req.body?.goodbyeChannel || '').trim();
      const birthdayChannelId = String(req.body?.birthdayChannelId || '').trim();
      const autoRoleId = String(req.body?.autoRole || '').trim();
      const welcomeMessage = String(req.body?.welcomeMessage ?? '');
      const leaveMessage = String(req.body?.leaveMessage ?? '');
      const welcomeEnabled = String(req.body?.welcomeEnabled || '');
      const goodbyeEnabled = String(req.body?.goodbyeEnabled || '');
      const welcomePing = String(req.body?.welcomePing || '');
      const goodbyePing = String(req.body?.goodbyePing || '');

      const validTextChannel = id => {
        if (!id) return true;
        if (!/^\d{17,20}$/.test(id)) return false;
        const channel = guild.channels.cache.get(id);
        return Boolean(channel && typeof channel.isTextBased === 'function' && channel.isTextBased() && !channel.isThread?.());
      };
      const validRole = id => !id || (
        /^\d{17,20}$/.test(id) &&
        guild.roles.cache.has(id) &&
        id !== guild.id &&
        !guild.roles.cache.get(id)?.managed
      );

      if (!['yes', 'no'].includes(welcomeEnabled) || !['yes', 'no'].includes(goodbyeEnabled) ||
          !['yes', 'no'].includes(welcomePing) || !['yes', 'no'].includes(goodbyePing) ||
          welcomeMessage.length > 1000 || leaveMessage.length > 1000 ||
          (welcomeEnabled === 'yes' && !welcomeChannelId) ||
          (goodbyeEnabled === 'yes' && !goodbyeChannelId) ||
          !validTextChannel(welcomeChannelId) || !validTextChannel(goodbyeChannelId) ||
          !validTextChannel(birthdayChannelId) || !validRole(autoRoleId)) {
        return 'invalid';
      }

      const welcomeSaved = await saveWelcomeConfig(client, guild.id, {
        enabled: welcomeEnabled === 'yes',
        channelId: welcomeChannelId || null,
        welcomeMessage,
        welcomePing: welcomePing === 'yes',
        goodbyeEnabled: goodbyeEnabled === 'yes',
        goodbyeChannelId: goodbyeChannelId || null,
        leaveMessage,
        goodbyePing: goodbyePing === 'yes',
      });
      if (!welcomeSaved) return 'failed';

      current.birthdayChannelId = birthdayChannelId || null;
      current.autoRole = autoRoleId || null;
      await setGuildConfig(client, guild.id, current);
      return 'saved-community';
    })
  );

  router.post('/dashboard/server/:guildId/settings/logging', (req, res) =>
    handleProtectedPost(req, res, 'logging-settings', async guild => {
      const current = await getGuildConfig(client, guild.id);
      const ids = [
        String(req.body?.auditChannel || '').trim(),
        String(req.body?.applicationsChannel || '').trim(),
        String(req.body?.reportsChannel || '').trim(),
        String(req.body?.ticketLifecycleChannel || '').trim(),
        String(req.body?.ticketTranscriptChannel || '').trim(),
      ];
      const loggingEnabled = String(req.body?.loggingEnabled || '');
      const validTextChannel = id => {
        if (!id) return true;
        if (!/^\d{17,20}$/.test(id)) return false;
        const channel = guild.channels.cache.get(id);
        return Boolean(channel && typeof channel.isTextBased === 'function' && channel.isTextBased() && !channel.isThread?.());
      };

      if (!['yes', 'no'].includes(loggingEnabled) || ids.some(id => !validTextChannel(id))) {
        return 'invalid';
      }

      const [audit, applications, reports, ticketLifecycle, ticketTranscript] = ids;
      current.logging = {
        ...(current.logging || {}),
        enabled: loggingEnabled === 'yes',
        channels: {
          ...(current.logging?.channels || {}),
          audit: audit || null,
          applications: applications || null,
          reports: reports || null,
        },
      };
      current.ticketLogging = {
        ...(current.ticketLogging || {}),
        lifecycleChannelId: ticketLifecycle || null,
        transcriptChannelId: ticketTranscript || null,
      };
      await setGuildConfig(client, guild.id, current);
      return 'saved-logging';
    })
  );


  router.post('/dashboard/server/:guildId/settings/leveling', (req, res) =>
    handleProtectedPost(req, res, 'leveling-settings', async guild => {
      const current = await getLevelingConfig(client, guild.id);
      const enabled = String(req.body?.levelingEnabled || '');
      const cooldownEnabled = String(req.body?.cooldownEnabled || '');
      const messageLengthMultiplier = String(req.body?.messageLengthMultiplier || '');
      const levelUpMessages = String(req.body?.levelUpMessages || '');
      const xpPerMessage = parseInteger(req.body, 'xpPerMessage', 1, 1000);
      const xpPerMinute = parseInteger(req.body, 'xpPerMinute', 0, 1000);
      const levelUpChannel = String(req.body?.levelUpChannel || '').trim();
      const validChannel = !levelUpChannel || (
        /^\d{17,20}$/.test(levelUpChannel) &&
        Boolean(guild.channels.cache.get(levelUpChannel)?.isTextBased?.()) &&
        !guild.channels.cache.get(levelUpChannel)?.isThread?.()
      );

      if (!['yes', 'no'].includes(enabled) ||
          !['yes', 'no'].includes(cooldownEnabled) ||
          !['yes', 'no'].includes(messageLengthMultiplier) ||
          !['yes', 'no'].includes(levelUpMessages) ||
          xpPerMessage === null || xpPerMinute === null || !validChannel) {
        return 'invalid';
      }

      const saved = await saveLevelingConfig(client, guild.id, {
        ...current,
        enabled: enabled === 'yes',
        xpPerMessage,
        xpPerMinute,
        cooldownEnabled: cooldownEnabled === 'yes',
        messageLengthMultiplier: messageLengthMultiplier === 'yes',
        levelUpMessages: levelUpMessages === 'yes',
        levelUpChannel: levelUpChannel || null,
      });
      return saved ? 'saved-leveling' : 'failed';
    })
  );


  router.post('/dashboard/server/:guildId/settings/applications', (req, res) =>
    handleProtectedPost(req, res, 'application-settings', async guild => {
      const current = await getApplicationSettings(client, guild.id);
      const enabled = String(req.body?.applicationsEnabled || '');
      const allowMultipleApplications = String(req.body?.allowMultipleApplications || '');
      const requireVerification = String(req.body?.requireVerification || '');
      const applicationChannelId = String(req.body?.applicationChannelId || '').trim();
      const logChannelId = String(req.body?.applicationLogChannelId || '').trim();
      const minAccountAge = parseInteger(req.body, 'minAccountAge', 0, 3650);
      const maxApplications = parseInteger(req.body, 'maxApplications', 1, 10);
      const cooldown = parseInteger(req.body, 'applicationCooldown', 0, 3650);
      const pendingRetention = parseInteger(req.body, 'pendingRetentionDays', 1, 3650);
      const reviewedRetention = parseInteger(req.body, 'reviewedRetentionDays', 1, 3650);
      const customWelcomeMessage = String(req.body?.customWelcomeMessage ?? '');
      const validChannel = id => !id || (
        /^\d{17,20}$/.test(id) &&
        Boolean(guild.channels.cache.get(id)?.isTextBased?.()) &&
        !guild.channels.cache.get(id)?.isThread?.()
      );

      if (!['yes', 'no'].includes(enabled) ||
          !['yes', 'no'].includes(allowMultipleApplications) ||
          !['yes', 'no'].includes(requireVerification) ||
          !validChannel(applicationChannelId) || !validChannel(logChannelId) ||
          minAccountAge === null || maxApplications === null || cooldown === null ||
          pendingRetention === null || reviewedRetention === null ||
          customWelcomeMessage.length > 1000 ||
          (enabled === 'yes' && !applicationChannelId)) {
        return 'invalid';
      }

      const saved = await saveApplicationSettings(client, guild.id, {
        ...current,
        enabled: enabled === 'yes',
        applicationChannelId: applicationChannelId || null,
        logChannelId: logChannelId || null,
        minAccountAge,
        maxApplications,
        cooldown,
        allowMultipleApplications: allowMultipleApplications === 'yes',
        requireVerification: requireVerification === 'yes',
        customWelcomeMessage,
        pendingApplicationRetentionDays: pendingRetention,
        reviewedApplicationRetentionDays: reviewedRetention,
      });
      return saved ? 'saved-applications' : 'failed';
    })
  );


  router.post('/dashboard/server/:guildId/settings/voice', (req, res) =>
    handleProtectedPost(req, res, 'join-to-create-settings', async guild => {
      const current = await getJoinToCreateConfig(client, guild.id);
      const enabled = String(req.body?.joinToCreateEnabled || '');
      const rawTriggers = req.body?.triggerChannels;
      const triggerChannels = Array.isArray(rawTriggers)
        ? rawTriggers.map(value => String(value).trim()).filter(Boolean)
        : rawTriggers ? [String(rawTriggers).trim()] : [];
      const categoryId = String(req.body?.categoryId || '').trim();
      const channelNameTemplate = String(req.body?.channelNameTemplate || '').trim();
      const userLimit = parseInteger(req.body, 'userLimit', 0, 99);
      const uniqueTriggers = [...new Set(triggerChannels)];
      const validTriggers = uniqueTriggers.every(id =>
        /^\d{17,20}$/.test(id) && guild.channels.cache.get(id)?.type === 2
      );
      const validCategory = !categoryId || (
        /^\d{17,20}$/.test(categoryId) &&
        guild.channels.cache.get(categoryId)?.type === 4
      );

      if (!['yes', 'no'].includes(enabled) ||
          !validTriggers || !validCategory ||
          (enabled === 'yes' && uniqueTriggers.length === 0) ||
          !channelNameTemplate || channelNameTemplate.length > 100 ||
          /[\u0000-\u001f]/.test(channelNameTemplate) ||
          userLimit === null) {
        return 'invalid';
      }

      const saved = await saveJoinToCreateConfig(client, guild.id, {
        ...current,
        enabled: enabled === 'yes',
        triggerChannels: uniqueTriggers,
        categoryId: categoryId || null,
        channelNameTemplate,
        userLimit,
      });
      return saved ? 'saved-voice' : 'failed';
    })
  );



  router.post('/dashboard/server/:guildId/giveaways/create', (req, res) =>
    handleProtectedPost(req, res, 'giveaway-create', async guild => {
      const durationText = String(req.body?.duration || '').trim();
      const prizeText = String(req.body?.prize || '').trim();
      const winners = parseInteger(req.body, 'winners', 1, 10);
      const channelId = String(req.body?.channelId || '').trim();
      if (!durationText || durationText.length > 8 || winners === null || !/^\d{17,20}$/.test(channelId)) {
        return 'giveaway-invalid';
      }

      let durationMs;
      let prize;
      try {
        durationMs = parseGiveawayDuration(durationText);
        prize = validatePrize(prizeText);
        validateWinnerCount(winners);
      } catch {
        return 'giveaway-invalid';
      }

      const channel = guild.channels.cache.get(channelId);
      if (!channel || channel.type !== ChannelType.GuildText) return 'giveaway-invalid';
      const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
      const channelPermissions = botMember ? channel.permissionsFor(botMember) : null;
      if (!channelPermissions?.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
        return 'unavailable';
      }

      const endTime = Date.now() + durationMs;
      const giveawayData = {
        messageId: 'placeholder',
        channelId,
        guildId: guild.id,
        prize,
        hostId: getSession(req)?.user?.id || 'dashboard',
        endTime,
        endsAt: endTime,
        winnerCount: winners,
        participants: [],
        isEnded: false,
        ended: false,
        createdAt: new Date().toISOString(),
      };

      const message = await channel.send({
        content: '🎉 **NEW GIVEAWAY** 🎉',
        embeds: [createGiveawayEmbed(giveawayData, 'active')],
        components: [createGiveawayButtons(false)],
      });
      giveawayData.messageId = message.id;

      const saved = await saveGiveaway(client, guild.id, giveawayData);
      if (!saved) {
        await message.delete().catch(() => null);
        return 'failed';
      }

      return 'giveaway-created';
    })
  );

  router.post('/dashboard/server/:guildId/giveaways/:messageId/end', (req, res) =>
    handleProtectedPost(req, res, 'giveaway-end', async guild => {
      const messageId = String(req.params.messageId || '');
      if (!/^\d{17,20}$/.test(messageId)) return 'giveaway-invalid';

      const stored = await getGuildGiveaways(client, guild.id);
      const giveaway = stored.find(item => String(item.messageId) === messageId);
      if (!giveaway || giveaway.ended === true || giveaway.isEnded === true) return 'giveaway-invalid';

      const channel = guild.channels.cache.get(String(giveaway.channelId || '')) ||
        await guild.channels.fetch(String(giveaway.channelId || '')).catch(() => null);
      if (!channel || !channel.isTextBased?.() || !channel.messages?.fetch) return 'unavailable';

      const message = await channel.messages.fetch(messageId).catch(() => null);
      if (!message) return 'unavailable';

      const result = await endGiveaway(client, giveaway, guild.id, getSession(req)?.user?.id || 'dashboard');
      const updatedGiveaway = result.giveaway;
      await message.edit({
        content: '🎉 **GIVEAWAY ENDED** 🎉',
        embeds: [createGiveawayEmbed(updatedGiveaway, 'ended', result.winners)],
        components: [createGiveawayButtons(true)],
      });
      if (!(await saveGiveaway(client, guild.id, updatedGiveaway))) return 'failed';

      const winnerMentions = result.winners.map(id => '<@' + id + '>').join(', ');
      const announcement = result.winners.length
        ? '🎉 CONGRATULATIONS ' + winnerMentions + '! You won the **' + updatedGiveaway.prize + '** giveaway! Please contact the host <@' + updatedGiveaway.hostId + '> to claim your prize.'
        : 'The giveaway for **' + updatedGiveaway.prize + '** has ended with no valid entries.';
      const winnerMessage = await channel.send({
        content: announcement,
        allowedMentions: { users: result.winners },
      });
      if (result.winners.length) {
        updatedGiveaway.winnerPingMessageId = winnerMessage.id;
        await saveGiveaway(client, guild.id, updatedGiveaway);
      }

      return 'giveaway-ended';
    })
  );

  router.post('/dashboard/server/:guildId/settings/serverstats', (req, res) =>
    handleProtectedPost(req, res, 'server-statistics-settings', async guild => {
      const currentCounters = await getServerCounters(client, guild.id);
      const types = Object.keys(COUNTER_TYPE_CONFIG);
      const selected = types.map(type => ({
        type,
        channelId: String(req.body?.['counter_' + type] || '').trim(),
      }));
      const channelIds = selected.map(counter => counter.channelId).filter(Boolean);
      if (new Set(channelIds).size !== channelIds.length) return 'invalid';

      for (const counter of selected) {
        if (!counter.channelId) continue;
        if (!/^\d{17,20}$/.test(counter.channelId)) return 'invalid';
        const channel = guild.channels.cache.get(counter.channelId);
        if (!channel || channel.isThread?.()) return 'invalid';
        if (channel.manageable === false) return 'invalid';
      }

      const nextCounters = selected.filter(counter => counter.channelId).map(counter => {
        const previous = currentCounters.find(item => item.type === counter.type);
        return {
          id: previous?.id || randomBytes(8).toString('hex'),
          type: counter.type,
          channelId: counter.channelId,
          guildId: guild.id,
          createdAt: previous?.createdAt || new Date().toISOString(),
          enabled: true,
        };
      });

      const saved = await saveServerCounters(client, guild.id, nextCounters);
      if (!saved) return 'failed';

      const results = await Promise.all(nextCounters.map(counter => updateCounter(client, guild, counter)));
      return results.every(Boolean) ? 'saved-counters' : 'saved-counters-warning';
    })
  );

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
