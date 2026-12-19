import express from 'express';
import { randomBytes } from 'node:crypto';
import { PermissionFlagsBits } from 'discord.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import {
  getVerificationScanState,
  getVerificationWebSettings,
} from '../services/webVerificationService.js';
import { logger } from '../utils/logger.js';

const OAUTH_STATES = new Map();
const DASHBOARD_SESSIONS = new Map();
const STATE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const SESSION_COOKIE = 'boberbot_dashboard_session';
const OAUTH_STATE_COOKIE = 'boberbot_dashboard_oauth_state';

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
  if (!raw) throw new Error('VERIFY_PUBLIC_URL is not configured.');
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw new Error('The dashboard requires an HTTPS public URL.');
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
    throw new Error('DASHBOARD_REDIRECT_URI must be the same HTTPS host and exactly /dashboard/callback.');
  }
  return redirect.toString();
}

function getOAuthConfig() {
  const clientId = process.env.CLIENT_ID?.trim();
  const clientSecret = process.env.DISCORD_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error('Set CLIENT_ID and DISCORD_CLIENT_SECRET in the hosting environment.');
  }
  return { clientId, clientSecret, redirectUri: getRedirectUri() };
}

function setPageHeaders(res) {
  res.set({
    'Cache-Control': 'no-store, private',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  });
}

function pageShell(content, title = 'BoberBot Web Dashboard') {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <meta name="referrer" content="no-referrer">
  <meta name="theme-color" content="#080d18">
  <title>${escapeHtml(title)}</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;padding:28px;display:grid;place-items:center;background:radial-gradient(ellipse at 50% 0%,#172b50 0,#0b1222 48%,#080d18 100%);color:#edf2ff;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    main{width:min(100%,760px);padding:clamp(24px,5vw,42px);border:1px solid #293750;border-radius:22px;background:rgba(13,22,39,.96);box-shadow:0 24px 80px #0008}
    .brand{display:flex;align-items:center;gap:13px;margin-bottom:32px}.logo{width:48px;height:48px;display:grid;place-items:center;border-radius:15px;background:#233e70;font-size:26px}
    .muted{color:#a7b5ce;line-height:1.55}.small{font-size:13px}.eyebrow{color:#89a9df;font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase}
    h1{font-size:clamp(28px,5vw,42px);letter-spacing:-1px;margin:0 0 12px}h2{font-size:20px;margin:0 0 8px}p{line-height:1.6}
    .card{padding:20px;margin-top:18px;border:1px solid #293750;border-radius:15px;background:#101b2e}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;margin-top:20px}
    .guild{display:flex;flex-direction:column;justify-content:space-between;gap:18px;min-height:130px;padding:18px;border:1px solid #344763;border-radius:14px;background:#101b2e}
    .btn{display:inline-flex;align-items:center;justify-content:center;gap:9px;padding:12px 17px;border:0;border-radius:10px;background:#3978df;color:white;text-decoration:none;font-weight:700;cursor:pointer}
    .btn.secondary{background:#263650}.btn:hover{filter:brightness(1.1)}
    .row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
    .pill{display:inline-block;padding:6px 10px;border:1px solid #344763;border-radius:999px;color:#b8c8e3;font-size:12px}
    a{color:#9bc0ff}.footer{margin-top:24px;color:#74839e;font-size:12px;text-align:center}
    .error{border-color:#7c3d4a;color:#ffb1b8}.success{color:#74e0aa}
  </style>
</head>
<body><main>${content}<div class="footer">BoberBot · BoberBuilders</div></main></body>
</html>`;
}

function renderLoginPage() {
  return pageShell(`
    <div class="brand"><div class="logo">🦫</div><div><strong>BoberBot</strong><div class="muted small">BoberBuilders Discord</div></div></div>
    <div class="eyebrow">Admin control panel</div>
    <h1>Web Dashboard</h1>
    <p class="muted">Sign in with Discord to choose a server where you have Manage Server or Administrator permissions and BoberBot is installed.</p>
    <div class="card">
      <h2>Secure Discord login</h2>
      <p class="muted">You will sign in on Discord's official website. BoberBot does not ask for or receive your Discord password.</p>
      <a class="btn" href="/dashboard/login">Continue with Discord</a>
    </div>
    <p class="footer">Only your Discord profile and server list are requested. No email access is needed.</p>
  `);
}

function renderGuildList(session) {
  const displayName = session.user.global_name || session.user.username || 'Discord user';
  const guildCards = session.guilds.map(guild => `
    <article class="guild">
      <div><h2>${escapeHtml(guild.name)}</h2><span class="pill">${guild.owner ? 'Owner' : 'Manage Server'}</span></div>
      <a class="btn" href="/dashboard/server/${encodeURIComponent(guild.id)}">Open dashboard</a>
    </article>
  `).join('');

  return pageShell(`
    <div class="row">
      <div class="brand" style="margin-bottom:20px"><div class="logo">🦫</div><div><strong>BoberBot</strong><div class="muted small">Signed in as ${escapeHtml(displayName)}</div></div></div>
      <a class="btn secondary" href="/dashboard/logout">Log out</a>
    </div>
    <div class="eyebrow">Choose a server</div>
    <h1>Your Discord servers</h1>
    <p class="muted">Only servers where you have server-management permissions and BoberBot is installed are listed.</p>
    ${guildCards ? '<div class="grid">' + guildCards + '</div>' : '<div class="card"><h2>No eligible servers found</h2><p class="muted">Make sure you have Manage Server or Administrator permission and that BoberBot is already in the server.</p></div>'}
  `);
}

function renderServerDashboard(session, guild, verification, settings, scan) {
  const displayName = session.user.global_name || session.user.username || 'Discord user';
  const configured = Boolean(verification?.enabled && verification?.mode === 'web');
  const status = !configured ? 'Not configured' : settings.enabled ? 'Enabled' : 'Paused';
  const scanStatus = scan?.status || 'No scan yet';
  const fields = configured ? `
    <div class="grid">
      <div class="card"><div class="eyebrow">Verification</div><h2>${escapeHtml(status)}</h2><p class="muted small">Web verification mode</p></div>
      <div class="card"><div class="eyebrow">Link lifetime</div><h2>${Number(settings.linkTtlMinutes)} minutes</h2></div>
      <div class="card"><div class="eyebrow">Code lifetime</div><h2>${Number(settings.codeTtlMinutes)} minutes</h2></div>
      <div class="card"><div class="eyebrow">Member scan</div><h2>${escapeHtml(scanStatus)}</h2><p class="muted small">Processed: ${Number(scan?.processed || 0)} · Verified: ${Number(scan?.verified || 0)} · Unverified: ${Number(scan?.unverified || 0)}</p></div>
    </div>
  ` : `
    <div class="card"><h2>Web verification is not configured</h2><p class="muted">Run <strong>/verify-auto-setup</strong> in this Discord server first. Then return here and refresh the page.</p></div>
  `;

  return pageShell(`
    <div class="row">
      <div class="brand" style="margin-bottom:20px"><div class="logo">🦫</div><div><strong>BoberBot</strong><div class="muted small">Signed in as ${escapeHtml(displayName)}</div></div></div>
      <a class="btn secondary" href="/dashboard/logout">Log out</a>
    </div>
    <a href="/dashboard">← Your servers</a>
    <div class="eyebrow" style="margin-top:22px">Server dashboard</div>
    <h1>${escapeHtml(guild.name)}</h1>
    <p class="muted">You are signed in with Discord and your current server permissions have been checked.</p>
    ${fields}
    <div class="card"><h2>Manage verification</h2><p class="muted">For setup and actions such as changing verification settings, rescanning members, or sending new links, use <strong>/webverify-dashboard</strong> in Discord.</p></div>
  `, guild.name + ' · BoberBot Dashboard');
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
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; HttpOnly; Secure; SameSite=Lax; Path=/dashboard; Max-Age=0');
}

function setOAuthStateCookie(res, state) {
  res.setHeader('Set-Cookie', OAUTH_STATE_COOKIE + '=' + encodeURIComponent(state) + '; HttpOnly; Secure; SameSite=Lax; Path=/dashboard; Max-Age=600');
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

async function discordApi(path, accessToken) {
  const response = await fetch('https://discord.com/api/v10' + path, {
    headers: { Authorization: 'Bearer ' + accessToken },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error('Discord API request failed with status ' + response.status);
  return body;
}

export function createDashboardRouter(client) {
  const router = express.Router();

  router.get('/dashboard', async (req, res) => {
    setPageHeaders(res);
    const session = getSession(req);
    return res.status(200).type('html').send(session ? renderGuildList(session) : renderLoginPage());
  });

  router.get('/dashboard/login', (req, res) => {
    setPageHeaders(res);
    try {
      const { clientId, redirectUri } = getOAuthConfig();
      const state = randomBytes(32).toString('hex');
      const now = Date.now();

      for (const [key, record] of OAUTH_STATES) {
        if (record.expiresAt <= now) OAUTH_STATES.delete(key);
      }
      if (OAUTH_STATES.size > 2000) OAUTH_STATES.clear();
      OAUTH_STATES.set(state, { expiresAt: now + STATE_TTL_MS });
      setOAuthStateCookie(res, state);

      const authorize = new URL('https://discord.com/oauth2/authorize');
      authorize.searchParams.set('response_type', 'code');
      authorize.searchParams.set('client_id', clientId);
      authorize.searchParams.set('scope', 'identify guilds');
      authorize.searchParams.set('redirect_uri', redirectUri);
      authorize.searchParams.set('state', state);
      return res.redirect(authorize.toString());
    } catch (error) {
      logger.error('Could not start BoberBot dashboard OAuth flow', { error: error.message });
      return res.status(503).type('html').send(pageShell('<h1>Dashboard login is not configured</h1><p class="muted">An administrator needs to add the Discord OAuth2 settings in the hosting panel.</p>'));
    }
  });

  router.get('/dashboard/callback', async (req, res) => {
    setPageHeaders(res);
    const { code, state, iss, error } = req.query || {};
    const stateRecord = typeof state === 'string' ? OAUTH_STATES.get(state) : null;
    const browserState = readCookie(req, OAUTH_STATE_COOKIE);
    if (typeof state === 'string') OAUTH_STATES.delete(state);
    clearOAuthStateCookie(res);

    if (error || !code || typeof code !== 'string' || !stateRecord || stateRecord.expiresAt <= Date.now() || browserState !== state || iss !== 'https://discord.com') {
      return res.status(400).type('html').send(pageShell('<h1>Discord login could not be completed</h1><p class="muted">The login was cancelled or expired. Go back and try again.</p><a class="btn" href="/dashboard">Back to dashboard</a>'));
    }

    try {
      const { clientId, clientSecret, redirectUri } = getOAuthConfig();
      const tokenResponse = await fetch('https://discord.com/api/v10/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }),
      });
      const tokenData = await tokenResponse.json().catch(() => ({}));
      if (!tokenResponse.ok || !tokenData.access_token) {
        throw new Error('Discord did not issue an access token.');
      }

      const [user, guilds] = await Promise.all([
        discordApi('/users/@me', tokenData.access_token),
        discordApi('/users/@me/guilds', tokenData.access_token),
      ]);

      if (!Array.isArray(guilds)) throw new Error('Discord returned an invalid guild list.');

      if (!client.isReady()) throw new Error('BoberBot is not connected to Discord yet.');
      const eligibleGuilds = guilds
        .filter(hasGuildAdminPermission)
        .filter(guild => client.guilds.cache.has(guild.id))
        .map(guild => ({
          id: guild.id,
          name: guild.name,
          owner: Boolean(guild.owner),
        }));

      const sessionId = randomBytes(32).toString('hex');
      const now = Date.now();
      for (const [key, session] of DASHBOARD_SESSIONS) {
        if (session.expiresAt <= now) DASHBOARD_SESSIONS.delete(key);
      }
      DASHBOARD_SESSIONS.set(sessionId, {
        user: {
          id: user.id,
          username: user.username,
          global_name: user.global_name || null,
        },
        guilds: eligibleGuilds,
        createdAt: now,
        expiresAt: now + SESSION_TTL_MS,
      });

      setSessionCookie(res, sessionId);
      return res.redirect('/dashboard');
    } catch (caught) {
      logger.warn('BoberBot dashboard OAuth callback failed', { error: caught.message });
      return res.status(502).type('html').send(pageShell('<h1>Discord sign-in failed</h1><p class="muted">BoberBot could not complete Discord login. Please try again later.</p><a class="btn" href="/dashboard">Back to dashboard</a>'));
    }
  });

  router.get('/dashboard/server/:guildId', async (req, res) => {
    setPageHeaders(res);
    const session = getSession(req);
    if (!session) return res.redirect('/dashboard');

    const selected = session.guilds.find(guild => guild.id === req.params.guildId);
    if (!selected) {
      return res.status(403).type('html').send(pageShell('<h1>Access denied</h1><p class="muted">This server is not available for your Discord account.</p><a class="btn" href="/dashboard">Back to servers</a>'));
    }

    try {
      const guild = client.guilds.cache.get(selected.id) || await client.guilds.fetch(selected.id);
      const member = await guild.members.fetch({ user: session.user.id, force: true }).catch(() => null);
      const isServerOwner = guild.ownerId === session.user.id;
      const isServerAdmin = Boolean(member && (
        member.permissions.has(PermissionFlagsBits.Administrator) ||
        member.permissions.has(PermissionFlagsBits.ManageGuild)
      ));

      if (!member || (!isServerOwner && !isServerAdmin)) {
        return res.status(403).type('html').send(pageShell('<h1>Access denied</h1><p class="muted">Your current Discord server permissions do not allow access to this dashboard.</p><a class="btn" href="/dashboard">Back to servers</a>'));
      }

      const config = await getGuildConfig(client, guild.id);
      const verification = config?.verification || {};
      const settings = getVerificationWebSettings(config);
      const scan = await getVerificationScanState(client, guild.id);
      return res.status(200).type('html').send(renderServerDashboard(session, guild, verification, settings, scan));
    } catch (error) {
      logger.warn('Could not open BoberBot web dashboard server', { guildId: selected.id, error: error.message });
      return res.status(503).type('html').send(pageShell('<h1>Server dashboard unavailable</h1><p class="muted">BoberBot could not load this server. Please try again in a moment.</p><a class="btn" href="/dashboard">Back to servers</a>'));
    }
  });

  router.get('/dashboard/logout', (req, res) => {
    setPageHeaders(res);
    const session = getSession(req);
    if (session) DASHBOARD_SESSIONS.delete(session.id);
    clearSessionCookie(res);
    return res.redirect('/dashboard');
  });

  return router;
}

export default createDashboardRouter;
