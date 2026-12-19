import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { logger } from '../utils/logger.js';
import { getGuildConfig } from './config/guildConfig.js';

const SESSION_PREFIX = 'webverify:session:';
const ACTIVE_PREFIX = 'webverify:active:';
const SCAN_PREFIX = 'webverify:scan:';
const sessionLocks = new Map();
const activeScans = new Map();

const DEFAULT_SETTINGS = {
  enabled: true,
  linkTtlMinutes: 60,
  codeTtlMinutes: 5,
  maxCodeAttempts: 5,
  lockoutMinutes: 15,
  dmEnabled: true,
};

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function getSettings(guildConfig) {
  return { ...DEFAULT_SETTINGS, ...(guildConfig?.verification?.web || {}) };
}

function getPublicBaseUrl() {
  const raw = process.env.VERIFY_PUBLIC_URL?.trim();
  if (!raw) throw new Error('VERIFY_PUBLIC_URL is not configured.');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !url.hostname) {
    throw new Error('VERIFY_PUBLIC_URL must be an HTTPS URL.');
  }
  return url.origin;
}

function requireSecrets() {
  if (!process.env.TURNSTILE_SITE_KEY?.trim()) {
    throw new Error('TURNSTILE_SITE_KEY is not configured.');
  }
  if (!process.env.TURNSTILE_SECRET_KEY?.trim()) {
    throw new Error('TURNSTILE_SECRET_KEY is not configured.');
  }
  if (!process.env.VERIFY_CODE_SECRET || process.env.VERIFY_CODE_SECRET.length < 32) {
    throw new Error('VERIFY_CODE_SECRET must contain at least 32 characters.');
  }
  getPublicBaseUrl();
}

function tokenHash(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function sessionKey(hash) {
  return SESSION_PREFIX + hash;
}

function activeKey(guildId, userId) {
  return ACTIVE_PREFIX + guildId + ':' + userId;
}

function scanKey(guildId) {
  return SCAN_PREFIX + guildId;
}

function codeHash(session, code) {
  return createHmac('sha256', process.env.VERIFY_CODE_SECRET)
    .update(session.hash + ':' + session.guildId + ':' + session.userId + ':' + code)
    .digest('hex');
}

function safeEqualHex(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) return false;
  try {
    return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
  } catch {
    return false;
  }
}

async function withSessionLock(hash, operation) {
  const previous = sessionLocks.get(hash) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const tail = previous.then(() => current);
  sessionLocks.set(hash, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (sessionLocks.get(hash) === tail) sessionLocks.delete(hash);
  }
}

async function saveSession(client, session) {
  const remainingMs = session.expiresAt - Date.now();
  if (remainingMs <= 0) {
    await client.db.delete(sessionKey(session.hash));
    return false;
  }
  await client.db.set(sessionKey(session.hash), session, Math.max(1, Math.ceil(remainingMs / 1000)));
  return true;
}

async function loadSession(client, token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const hash = tokenHash(token);
  const session = await client.db.get(sessionKey(hash), null);
  if (!session || session.hash !== hash || session.expiresAt <= Date.now()) return null;

  if (session.state !== 'completed') {
    const activeHash = await client.db.get(activeKey(session.guildId, session.userId), null);
    if (activeHash !== hash) return null;
  }
  return session;
}

export async function getPublicVerificationSession(client, token) {
  const session = await loadSession(client, token);
  if (!session) return null;
  return {
    state: session.state,
    captchaVerified: Boolean(session.captchaVerified),
    codeExpiresAt: session.codeExpiresAt || null,
    completed: session.state === 'completed',
  };
}

export async function createWebVerificationSession(client, guildId, userId) {
  requireSecrets();
  const guildConfig = await getGuildConfig(client, guildId);
  const verification = guildConfig?.verification;
  const settings = getSettings(guildConfig);
  if (!verification?.enabled || !settings.enabled || !verification.verifiedRoleId || !verification.unverifiedRoleId) {
    throw new Error('Web verification is not configured for this server.');
  }

  const token = randomBytes(32).toString('base64url');
  const hash = tokenHash(token);
  const now = Date.now();
  const expiresAt = now + settings.linkTtlMinutes * 60 * 1000;
  const session = {
    hash,
    guildId,
    userId,
    state: 'awaiting_captcha',
    captchaVerified: false,
    codeHash: null,
    codeExpiresAt: null,
    attempts: 0,
    lockedUntil: null,
    createdAt: now,
    expiresAt,
    lastCodeSentAt: null,
  };

  const previousHash = await client.db.get(activeKey(guildId, userId), null);
  if (previousHash) await client.db.delete(sessionKey(previousHash));
  await client.db.set(sessionKey(hash), session, Math.ceil((expiresAt - now) / 1000));
  await client.db.set(activeKey(guildId, userId), hash, Math.ceil((expiresAt - now) / 1000));

  return {
    token,
    url: getPublicBaseUrl() + '/verify/' + encodeURIComponent(token),
    expiresAt,
  };
}

export async function startWebVerificationForMember(member, client, options = {}) {
  if (member.user?.bot) return { started: false, reason: 'bot_member' };
  const guildConfig = await getGuildConfig(client, member.guild.id);
  const verification = guildConfig?.verification;
  const settings = getSettings(guildConfig);
  if (!verification?.enabled || !settings.enabled) return { started: false, reason: 'disabled' };

  const verifiedRoleId = verification.verifiedRoleId || verification.roleId;
  const unverifiedRoleId = verification.unverifiedRoleId;
  const verifiedRole = member.guild.roles.cache.get(verifiedRoleId);
  const unverifiedRole = member.guild.roles.cache.get(unverifiedRoleId);
  if (!verifiedRole || !unverifiedRole) throw new Error('Verification roles are missing. Run /verify-auto-setup again.');

  if (member.roles.cache.has(verifiedRole.id)) {
    if (member.roles.cache.has(unverifiedRole.id)) {
      await member.roles.remove(unverifiedRole.id, 'Already has the verified role');
    }
    return { started: false, reason: 'already_verified' };
  }

  if (!member.roles.cache.has(unverifiedRole.id)) {
    await member.roles.add(unverifiedRole.id, 'Awaiting BoberBot web verification');
  }

  const session = await createWebVerificationSession(client, member.guild.id, member.id);
  let dmSent = false;
  if (settings.dmEnabled) {
    try {
      await member.send({
        content: [
          'Welcome to **' + member.guild.name + '**!',
          'Complete BoberBot verification using your personal link:',
          session.url,
          'The link expires in ' + settings.linkTtlMinutes + ' minutes. After the Cloudflare check, a one-time code will be sent in this Discord DM.',
        ].join('\n'),
        allowedMentions: { parse: [] },
      });
      dmSent = true;
    } catch (error) {
      logger.info('Could not send web verification link DM', {
        guildId: member.guild.id,
        userId: member.id,
        reason: error.message,
      });
    }
  }

  return { started: true, dmSent, url: session.url, expiresAt: session.expiresAt };
}

async function issueCode(client, session, rawToken) {
  const guild = await client.guilds.fetch(session.guildId).catch(() => null);
  if (!guild) throw new Error('The Discord server is no longer available.');
  const member = await guild.members.fetch(session.userId).catch(() => null);
  if (!member) throw new Error('You must still be a member of the Discord server.');

  const guildConfig = await getGuildConfig(client, session.guildId);
  const settings = getSettings(guildConfig);
  const code = String(randomInt(100000, 1000000));
  const now = Date.now();

  session.codeHash = codeHash(session, code);
  session.codeExpiresAt = now + settings.codeTtlMinutes * 60 * 1000;
  session.attempts = 0;
  session.lockedUntil = null;
  session.lastCodeSentAt = now;
  session.state = 'awaiting_code';
  await saveSession(client, session);

  try {
    await member.send({
      content: [
        '**BoberBot verification code**',
        'Your one-time code is: **' + code + '**',
        'It expires in ' + settings.codeTtlMinutes + ' minutes.',
        'Do not share this code with anyone. BoberBot staff will never ask you to send it to them.',
      ].join('\n'),
      allowedMentions: { parse: [] },
    });
    return { sent: true, expiresAt: session.codeExpiresAt };
  } catch (error) {
    session.codeHash = null;
    session.codeExpiresAt = null;
    session.deliveryFailed = true;
    await saveSession(client, session);
    logger.info('Could not deliver verification code DM', {
      guildId: session.guildId,
      userId: session.userId,
      reason: error.message,
    });
    return { sent: false, reason: 'dm_failed' };
  }
}

async function validateTurnstile(responseToken, remoteIp) {
  requireSecrets();
  if (typeof responseToken !== 'string' || responseToken.length < 1 || responseToken.length > 2048) {
    return { success: false, reason: 'invalid_token' };
  }

  const form = new URLSearchParams({
    secret: process.env.TURNSTILE_SECRET_KEY.trim(),
    response: responseToken,
    idempotency_key: randomUUID(),
  });
  if (typeof remoteIp === 'string' && remoteIp.length <= 64) form.set('remoteip', remoteIp);

  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.success) return { success: false, reason: 'challenge_failed' };

  const expectedHostname = (process.env.VERIFY_HOSTNAME?.trim() || new URL(getPublicBaseUrl()).hostname).toLowerCase();
  if (String(result.hostname || '').toLowerCase() !== expectedHostname) {
    logger.warn('Turnstile hostname mismatch', {
      actual: result.hostname || null,
      expected: expectedHostname,
    });
    return { success: false, reason: 'hostname_mismatch' };
  }
  if (String(result.action || '') !== 'boberbot_verify') {
    return { success: false, reason: 'action_mismatch' };
  }
  return { success: true };
}

export async function completeTurnstileStep(client, token, responseToken, remoteIp) {
  const initial = await loadSession(client, token);
  if (!initial) return { success: false, reason: 'link_invalid' };

  return withSessionLock(initial.hash, async () => {
    const session = await loadSession(client, token);
    if (!session) return { success: false, reason: 'link_invalid' };
    if (session.state === 'completed') return { success: true, completed: true };
    if (session.captchaVerified && session.codeHash) {
      return { success: true, codeSent: true, codeExpiresAt: session.codeExpiresAt };
    }

    const result = await validateTurnstile(responseToken, remoteIp);
    if (!result.success) return { success: false, reason: 'captcha_failed' };

    session.captchaVerified = true;
    session.state = 'awaiting_code';
    const delivery = await issueCode(client, session, token);
    if (!delivery.sent) {
      return { success: false, reason: 'dm_failed' };
    }
    return { success: true, codeSent: true, codeExpiresAt: delivery.expiresAt };
  });
}

export async function resendVerificationCode(client, token) {
  const initial = await loadSession(client, token);
  if (!initial) return { success: false, reason: 'link_invalid' };

  return withSessionLock(initial.hash, async () => {
    const session = await loadSession(client, token);
    if (!session) return { success: false, reason: 'link_invalid' };
    if (session.state === 'completed') return { success: false, reason: 'already_verified' };
    if (!session.captchaVerified) return { success: false, reason: 'captcha_required' };
    if (session.lockedUntil && Date.now() < session.lockedUntil) {
      return { success: false, reason: 'locked', retryAt: session.lockedUntil };
    }
    if (session.lastCodeSentAt && Date.now() - session.lastCodeSentAt < 30000) {
      return { success: false, reason: 'cooldown' };
    }
    const delivery = await issueCode(client, session, token);
    return delivery.sent
      ? { success: true, codeSent: true, codeExpiresAt: delivery.expiresAt }
      : { success: false, reason: 'dm_failed' };
  });
}

export async function completeWebVerification(client, token, rawCode) {
  const initial = await loadSession(client, token);
  if (!initial) return { success: false, reason: 'link_invalid' };

  return withSessionLock(initial.hash, async () => {
    const session = await loadSession(client, token);
    if (!session) return { success: false, reason: 'link_invalid' };
    if (session.state === 'completed') return { success: true, alreadyVerified: true };
    if (!session.captchaVerified || !session.codeHash) return { success: false, reason: 'captcha_required' };

    const guildConfig = await getGuildConfig(client, session.guildId);
    const settings = getSettings(guildConfig);
    if (session.lockedUntil && Date.now() < session.lockedUntil) {
      return { success: false, reason: 'locked', retryAt: session.lockedUntil };
    }
    if (session.codeExpiresAt <= Date.now()) {
      return { success: false, reason: 'code_expired' };
    }

    const code = String(rawCode || '').trim();
    if (!/^\d{6}$/.test(code) || !safeEqualHex(session.codeHash, codeHash(session, code))) {
      session.attempts = (session.attempts || 0) + 1;
      const remaining = Math.max(0, settings.maxCodeAttempts - session.attempts);
      if (remaining <= 0) {
        session.lockedUntil = Date.now() + settings.lockoutMinutes * 60 * 1000;
        session.codeHash = null;
        session.codeExpiresAt = null;
      }
      await saveSession(client, session);
      return { success: false, reason: remaining <= 0 ? 'locked' : 'code_invalid', attemptsLeft: remaining };
    }

    const guild = await client.guilds.fetch(session.guildId).catch(() => null);
    if (!guild) return { success: false, reason: 'server_unavailable' };
    const member = await guild.members.fetch(session.userId).catch(() => null);
    if (!member) return { success: false, reason: 'not_member' };

    const verifiedRoleId = guildConfig.verification?.verifiedRoleId || guildConfig.verification?.roleId;
    const unverifiedRoleId = guildConfig.verification?.unverifiedRoleId;
    const verifiedRole = guild.roles.cache.get(verifiedRoleId);
    const unverifiedRole = guild.roles.cache.get(unverifiedRoleId);
    if (!verifiedRole || !unverifiedRole) return { success: false, reason: 'roles_missing' };

    if (!member.roles.cache.has(verifiedRole.id)) {
      await member.roles.add(verifiedRole.id, 'Completed BoberBot web verification');
    }
    if (member.roles.cache.has(unverifiedRole.id)) {
      await member.roles.remove(unverifiedRole.id, 'Completed BoberBot web verification');
    }

    session.state = 'completed';
    session.codeHash = null;
    session.codeExpiresAt = null;
    session.completedAt = Date.now();
    await saveSession(client, session);
    await client.db.delete(activeKey(session.guildId, session.userId));

    logger.info('User completed BoberBot web verification', {
      guildId: session.guildId,
      userId: session.userId,
    });
    return { success: true };
  });
}

async function saveScanState(client, state) {
  await client.db.set(scanKey(state.guildId), state);
}

async function deleteVerificationDms(member, botUserId) {
  let deleted = 0;
  let failed = 0;
  let scanned = 0;

  try {
    const dmChannel = await member.user.createDM();
    let before;

    while (true) {
      const options = { limit: 100 };
      if (before) options.before = before;
      const page = await dmChannel.messages.fetch(options);
      if (!page.size) break;

      const messages = [...page.values()];
      scanned += messages.length;

      for (const message of messages) {
        if (message.author?.id !== botUserId) continue;

        const body = String(message.content || '');
        const isVerificationLink = /\\/verify\\/[A-Za-z0-9_-]{20,}/.test(body);
        const isVerificationCode = /BoberBot verification code/i.test(body);
        if (!isVerificationLink && !isVerificationCode) continue;

        try {
          await message.delete();
          deleted += 1;
        } catch (error) {
          failed += 1;
          logger.debug('Could not delete an old BoberBot verification DM', {
            userId: member.id,
            messageId: message.id,
            error: error.message,
          });
        }
      }

      if (page.size < 100) break;
      const oldest = messages.reduce((current, message) =>
        BigInt(message.id) < BigInt(current.id) ? message : current
      , messages[0]);
      before = oldest.id;
    }
  } catch (error) {
    failed += 1;
    logger.info('Could not scan BoberBot verification DMs for cleanup', {
      userId: member.id,
      reason: error.message,
    });
  }

  return { deleted, failed, scanned };
}

async function runMemberScan(client, guild, state) {
  try {
    const guildConfig = await getGuildConfig(client, guild.id);
    const verification = guildConfig?.verification;
    const verifiedRoleId = verification?.verifiedRoleId || verification?.roleId;
    const unverifiedRoleId = verification?.unverifiedRoleId;
    if (!verifiedRoleId || !unverifiedRoleId) throw new Error('Verification roles are missing.');

    const members = await guild.members.fetch();
    const sorted = [...members.values()].sort((a, b) => {
      const left = BigInt(a.id);
      const right = BigInt(b.id);
      return left < right ? -1 : left > right ? 1 : 0;
    });

    for (const member of sorted) {
      if (state.lastProcessedUserId && BigInt(member.id) <= BigInt(state.lastProcessedUserId)) continue;

      try {
        if (!member.user.bot) {
          if (state.resetVerificationDms) {
            const cleanup = await deleteVerificationDms(member, client.user.id);
            state.deletedDms += cleanup.deleted;
            state.dmDeleteFailed += cleanup.failed;
            state.dmMessagesScanned += cleanup.scanned;
          }

          if (member.roles.cache.has(verifiedRoleId)) {
            if (member.roles.cache.has(unverifiedRoleId)) {
              await member.roles.remove(unverifiedRoleId, 'BoberBot scan: member already has Verified role');
            }
            state.verified += 1;
          } else {
            if (!state.resendOnly && !member.roles.cache.has(unverifiedRoleId)) {
              await member.roles.add(unverifiedRoleId, 'BoberBot web verification rollout');
            }

            if (member.roles.cache.has(unverifiedRoleId) || !state.resendOnly) {
              const session = await createWebVerificationSession(client, guild.id, member.id);
              state.unverified += 1;
              if (state.resendOnly) state.resent += 1;

              const settings = getSettings(guildConfig);
              if (settings.dmEnabled || state.resetVerificationDms) {
                try {
                  await member.send({
                    content: [
                      'Your **' + guild.name + '** server verification is required.',
                      'Open your personal verification link:',
                      session.url,
                      'The link expires in ' + settings.linkTtlMinutes + ' minutes. Complete the Cloudflare check and then enter the code sent to you in Discord.',
                    ].join('\n'),
                    allowedMentions: { parse: [] },
                  });
                  state.dmsSent += 1;
                } catch (error) {
                  state.dmsFailed += 1;
                  logger.info('Could not send member-scan verification DM', {
                    guildId: guild.id,
                    userId: member.id,
                    reason: error.message,
                  });
                }
              }
            }
          }
        }
      } catch (error) {
        state.errors += 1;
        logger.warn('Verification member scan skipped a member after an error', {
          guildId: guild.id,
          userId: member.id,
          error: error.message,
        });
      }

      state.processed += 1;
      state.lastProcessedUserId = member.id;
      state.updatedAt = Date.now();
      await saveScanState(client, state);
      await sleep(350);
    }

    state.status = 'completed';
    state.completedAt = Date.now();
    state.updatedAt = Date.now();
    await saveScanState(client, state);
    logger.info('BoberBot verification member scan completed', {
      guildId: guild.id,
      processed: state.processed,
      verified: state.verified,
      unverified: state.unverified,
      dmsSent: state.dmsSent,
      dmsFailed: state.dmsFailed,
      deletedDms: state.deletedDms || 0,
      dmDeleteFailed: state.dmDeleteFailed || 0,
      dmMessagesScanned: state.dmMessagesScanned || 0,
      errors: state.errors,
    });
  } catch (error) {
    state.status = 'failed';
    state.error = String(error.message || error).slice(0, 300);
    state.updatedAt = Date.now();
    await saveScanState(client, state).catch(() => {});
    logger.error('BoberBot verification member scan failed', {
      guildId: guild.id,
      error: error.message,
    });
  } finally {
    activeScans.delete(guild.id);
  }
}

function launchScan(client, guild, state) {
  if (activeScans.has(guild.id)) return false;
  const task = runMemberScan(client, guild, state).finally(() => activeScans.delete(guild.id));
  activeScans.set(guild.id, task);
  return true;
}

export async function startVerificationMemberScan(client, guild, options = {}) {
  const existing = await client.db.get(scanKey(guild.id), null);
  if (activeScans.has(guild.id)) return { started: false, reason: 'already_running' };

  const state = options.resume && existing?.status === 'running'
    ? existing
    : {
      guildId: guild.id,
      status: 'running',
      mode: options.resetVerificationDms ? 'reset_dms' : (options.resendOnly ? 'resend' : 'full'),
      resendOnly: Boolean(options.resendOnly),
      resetVerificationDms: Boolean(options.resetVerificationDms),
      processed: 0,
      verified: 0,
      unverified: 0,
      dmsSent: 0,
      dmsFailed: 0,
      deletedDms: 0,
      dmDeleteFailed: 0,
      dmMessagesScanned: 0,
      resent: 0,
      errors: 0,
      lastProcessedUserId: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };

  await saveScanState(client, state);
  const started = launchScan(client, guild, state);
  return { started, state };
}

export async function getVerificationScanState(client, guildId) {
  return client.db.get(scanKey(guildId), null);
}

export async function resumePendingVerificationScans(client) {
  for (const guild of client.guilds.cache.values()) {
    try {
      const config = await getGuildConfig(client, guild.id);
      if (!config?.verification?.web?.enabled) continue;
      const state = await client.db.get(scanKey(guild.id), null);
      if (state?.status === 'running' && !activeScans.has(guild.id)) {
        launchScan(client, guild, state);
      }
    } catch (error) {
      logger.warn('Could not resume verification member scan', {
        guildId: guild.id,
        error: error.message,
      });
    }
  }
}

export function getVerificationWebSettings(guildConfig) {
  return getSettings(guildConfig);
}
