import express from 'express';
import {
  completeTurnstileStep,
  completeWebVerification,
  getPublicVerificationSession,
  resendVerificationCode,
} from '../services/webVerificationService.js';
import { logger } from '../utils/logger.js';

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function renderVerificationPage(siteKey, token, state) {
  const scriptToken = JSON.stringify(token);
  const initialState = JSON.stringify(state);
  return [
    '<!doctype html>',
    "<html lang='en'><head><meta charset='utf-8'>",
    "<meta name='viewport' content='width=device-width, initial-scale=1'>",
    "<meta name='robots' content='noindex,nofollow'>",
    "<meta name='referrer' content='no-referrer'>",
    '<title>BoberBot Verification</title>',
    "<script src='https://challenges.cloudflare.com/turnstile/v0/api.js' defer></script>",
    '<style>',
    ":root{color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#080d18;color:#edf2ff}",
    "*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at 50% 0%,#172b50 0,#0b1222 45%,#080d18 100%)}",
    ".card{width:min(100%,480px);padding:34px;border:1px solid #293750;border-radius:22px;background:rgba(13,22,39,.94);box-shadow:0 24px 80px #0008}",
    ".brand{display:flex;align-items:center;gap:12px;margin-bottom:28px}.logo{width:42px;height:42px;display:grid;place-items:center;border-radius:13px;background:#233e70;font-size:23px}",
    "h1{font-size:25px;margin:0 0 9px;letter-spacing:-.4px}.muted{color:#a7b5ce;line-height:1.55}.step{margin-top:24px;padding:18px;border:1px solid #293750;border-radius:15px;background:#101b2e}",
    ".step h2{font-size:15px;margin:0 0 12px;color:#e4ecfc}.status{min-height:24px;margin:14px 0 0;color:#a7b5ce;font-size:14px;line-height:1.5}.status.error{color:#ff9292}.status.success{color:#74e0aa}",
    "input{width:100%;margin-top:8px;padding:14px 13px;border:1px solid #425675;border-radius:10px;background:#091322;color:#fff;font-size:20px;letter-spacing:7px;text-align:center;outline:none}input:focus{border-color:#6aa7ff}",
    "button{width:100%;margin-top:12px;padding:13px;border:0;border-radius:10px;background:#3978df;color:white;font-weight:700;font-size:15px;cursor:pointer}button:disabled{opacity:.5;cursor:wait}.secondary{background:#263650}",
    ".hidden{display:none!important}.foot{margin-top:22px;color:#74839e;font-size:12px;text-align:center}.turnstile{min-height:65px;display:flex;justify-content:center;align-items:center}",
    '</style></head><body>',
    "<main class='card'><div class='brand'><div class='logo'>🦫</div><div><strong>BoberBot</strong><div class='muted' style='font-size:12px'>Secure server verification</div></div></div>",
    '<h1>Verify your Discord account</h1>',
    "<p class='muted'>Complete the Cloudflare security check, then enter the one-time code sent to your Discord direct messages.</p>",
    "<section id='captchaStep' class='step'><h2>Step 1 · Security check</h2>" + (state.captchaVerified || state.completed ? "<div id='turnstile' class='turnstile'></div>" : "<div id='turnstile' class='cf-turnstile turnstile' data-sitekey='" + escapeHtml(siteKey) + "' data-theme='dark' data-action='boberbot_verify' data-callback='onBoberTurnstile' data-error-callback='onBoberTurnstileError' data-expired-callback='onBoberTurnstileExpired'></div>") + "<p id='captchaStatus' class='status' role='status' aria-live='polite'></p></section>",
    "<section id='codeStep' class='step hidden'><h2>Step 2 · Discord code</h2><p class='muted'>A six-digit code has been sent to your Discord DMs.</p><form id='codeForm'><label for='code' class='muted'>Verification code</label><input id='code' name='code' inputmode='numeric' autocomplete='one-time-code' maxlength='6' pattern='[0-9]{6}' placeholder='000000' required><button id='verifyButton' type='submit'>Verify account</button></form><button id='resendButton' class='secondary' type='button'>Send a new code</button><p id='codeStatus' class='status' role='status' aria-live='polite'></p></section>",
    "<section id='doneStep' class='step hidden'><h2>Verification complete</h2><p class='status success'>Your account is verified. You can return to Discord now.</p></section>",
    "<p class='foot'>BoberBot never asks for your Discord password or account token.</p></main>",
    '<script>',
    '(function(){',
    'const token=' + scriptToken + ';',
    'const initial=' + initialState + ';',
    "const captchaStep=document.getElementById('captchaStep');",
    "const codeStep=document.getElementById('codeStep');",
    "const doneStep=document.getElementById('doneStep');",
    "const captchaStatus=document.getElementById('captchaStatus');",
    "const codeStatus=document.getElementById('codeStatus');",
    "const verifyButton=document.getElementById('verifyButton');",
    "const resendButton=document.getElementById('resendButton');",
    "function status(node,text,type){node.textContent=text||'';node.className='status'+(type?' '+type:'');}",
    "async function post(path,data){const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data||{})});return await response.json();}",
    "function showCode(){captchaStep.classList.add('hidden');codeStep.classList.remove('hidden');}",
    "function showDone(){captchaStep.classList.add('hidden');codeStep.classList.add('hidden');doneStep.classList.remove('hidden');}",
    "if(initial.completed){showDone();return;}",
    "if(initial.captchaVerified){showCode();status(codeStatus,'Check your Discord direct messages for the code.','success');}",
    "window.onBoberTurnstile=function(challengeToken){status(captchaStatus,'Checking with Cloudflare…');",
    "post('/api/verify/'+encodeURIComponent(token)+'/captcha',{token:challengeToken}).then(function(result){",
    "if(result.success){if(result.completed){showDone();}else{showCode();status(codeStatus,'A one-time code was sent to your Discord DMs.','success');}}",
    "else if(result.reason==='dm_failed'){showCode();status(codeStatus,'Cloudflare passed, but I could not DM you. Enable server DMs, then use Send a new code.','error');}",
    "else{status(captchaStatus,'The security check could not be validated. Please try again.','error');if(window.turnstile)window.turnstile.reset();}",
    "}).catch(function(){status(captchaStatus,'Network error. Please try again.','error');if(window.turnstile)window.turnstile.reset();});};",
    "window.onBoberTurnstileError=function(){status(captchaStatus,'The security check could not be loaded. Please refresh the page and try again.','error');};",
    "window.onBoberTurnstileExpired=function(){status(captchaStatus,'Security check expired. Please complete it again.','error');};",
    "if(!initial.captchaVerified&&!initial.completed){setTimeout(function(){const widget=document.querySelector('#turnstile iframe');if(!widget&&!captchaStatus.textContent){status(captchaStatus,'The security check is taking longer than expected. Refresh the page and try again.','error');}},12000);}",
    "document.getElementById('codeForm').addEventListener('submit',async function(event){event.preventDefault();const code=document.getElementById('code').value.trim();verifyButton.disabled=true;status(codeStatus,'Checking your code…');",
    "try{const result=await post('/api/verify/'+encodeURIComponent(token)+'/complete',{code:code});if(result.success){showDone();}else if(result.reason==='code_invalid'){status(codeStatus,'That code is not correct. Attempts left: '+result.attemptsLeft+'.','error');}else if(result.reason==='code_expired'){status(codeStatus,'Your code expired. Request a new code.','error');}else if(result.reason==='locked'){status(codeStatus,'Too many incorrect attempts. Please wait before trying again.','error');}else{status(codeStatus,'Verification could not be completed. Reload the page or request a new link.','error');}}catch(error){status(codeStatus,'Network error. Please try again.','error');}finally{verifyButton.disabled=false;}});",
    "resendButton.addEventListener('click',async function(){resendButton.disabled=true;status(codeStatus,'Requesting a new code…');try{const result=await post('/api/verify/'+encodeURIComponent(token)+'/resend-code',{});if(result.success){status(codeStatus,'A new code was sent to your Discord DMs.','success');}else if(result.reason==='cooldown'){status(codeStatus,'Please wait 30 seconds before requesting another code.','error');}else if(result.reason==='dm_failed'){status(codeStatus,'I could not DM you. Enable direct messages from server members.','error');}else if(result.reason==='locked'){status(codeStatus,'Too many attempts. Please wait until the lockout expires.','error');}else{status(codeStatus,'A new code could not be sent. Please reload the page.','error');}}catch(error){status(codeStatus,'Network error. Please try again.','error');}finally{resendButton.disabled=false;}});",
    '})();',
    '</script></body></html>',
  ].join('\n');
}

export function createVerificationRouter(client) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (!req.path.startsWith('/api/verify/')) return next();
    return express.json({ limit: '8kb', strict: true })(req, res, next);
  });

  const requestWindows = new Map();
  router.use((req, res, next) => {
    const isVerificationRoute = req.path.startsWith('/verify/') || req.path.startsWith('/api/verify/');
    if (!isVerificationRoute) return next();
    const tokenInPath = req.path.match(/\/(?:api\/)?verify\/([^/]+)/)?.[1];
    const key = tokenInPath ? 'token:' + tokenInPath : String(req.ip || 'unknown');
    const now = Date.now();
    const window = (requestWindows.get(key) || []).filter(timestamp => timestamp > now - 60000);
    if (window.length >= 30) return res.status(429).json({ success: false, reason: 'rate_limited' });
    window.push(now);
    requestWindows.set(key, window);
    if (requestWindows.size > 5000) {
      for (const [key, timestamps] of requestWindows) {
        if (!timestamps.some(timestamp => timestamp > now - 60000)) requestWindows.delete(key);
      }
      while (requestWindows.size > 5000) {
        const oldestKey = requestWindows.keys().next().value;
        if (!oldestKey) break;
        requestWindows.delete(oldestKey);
      }
    }
    next();
  });

  router.get('/verify/:token', async (req, res) => {
    try {
      const session = await getPublicVerificationSession(client, req.params.token);
      if (!session) return res.status(404).send('This verification link is invalid or has expired.');
      const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
      if (!siteKey) return res.status(503).send('Verification is temporarily unavailable.');
      res.set({
        'Cache-Control': 'no-store, private',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'X-Permitted-Cross-Domain-Policies': 'none',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Strict-Transport-Security': 'max-age=31536000',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; connect-src 'self' https://challenges.cloudflare.com; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      });
      return res.status(200).type('html').send(renderVerificationPage(escapeHtml(siteKey), req.params.token, session));
    } catch (error) {
      logger.error('Could not render BoberBot verification page', { error: error.message });
      return res.status(500).send('Verification could not be loaded. Please try again later.');
    }
  });

  router.post('/api/verify/:token/captcha', async (req, res) => {
    try {
      const result = await completeTurnstileStep(client, req.params.token, req.body?.token, req.ip);
      if (!result.success) {
        return res.status(400).json({
          success: false,
          reason: result.reason === 'dm_failed' ? 'dm_failed' : 'captcha_failed',
        });
      }
      return res.json({ success: true, completed: Boolean(result.completed) });
    } catch (error) {
      logger.error('Turnstile verification endpoint failed', { error: error.message });
      return res.status(503).json({ success: false, reason: 'verification_unavailable' });
    }
  });

  router.post('/api/verify/:token/resend-code', async (req, res) => {
    try {
      const result = await resendVerificationCode(client, req.params.token);
      if (result.success) return res.status(200).json({ success: true });
      const reason = ['cooldown', 'dm_failed', 'locked'].includes(result.reason) ? result.reason : 'resend_failed';
      return res.status(400).json({ success: false, reason });
    } catch (error) {
      logger.error('Verification code resend endpoint failed', { error: error.message });
      return res.status(503).json({ success: false, reason: 'verification_unavailable' });
    }
  });

  router.post('/api/verify/:token/complete', async (req, res) => {
    try {
      const result = await completeWebVerification(client, req.params.token, req.body?.code);
      if (result.success) return res.status(200).json({ success: true });
      if (result.reason === 'code_invalid') {
        return res.status(400).json({
          success: false,
          reason: 'code_invalid',
          attemptsLeft: Math.max(0, Math.min(10, Number(result.attemptsLeft) || 0)),
        });
      }
      const reason = ['code_expired', 'locked'].includes(result.reason) ? result.reason : 'verification_failed';
      return res.status(400).json({ success: false, reason });
    } catch (error) {
      logger.error('Web verification completion endpoint failed', { error: error.message });
      return res.status(503).json({ success: false, reason: 'verification_unavailable' });
    }
  });

  return router;
}

export default createVerificationRouter;
