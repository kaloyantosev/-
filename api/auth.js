/**
 * Secure Authentication & Session Management Module (with 2FA & Admin Role)
 * IRIS Pay Document Portal
 * 
 * Credentials:
 *   Sales: sales@irisbgsf.com / 1!2@3#4$ (Requires 2FA sent to sales@irisbgsf.com)
 *   Admin: admin / q:?h+@N]52j5oh_
 * 
 * 8-Hour Remember 2FA Policy:
 *   Once 2FA is verified, the client receives an 8-hour cryptographic trust token (iris_2fa_trust).
 *   Subsequent logins within 8 hours (BG, RO, or Admin) will verify credentials and log in directly
 *   WITHOUT requesting a 2FA code via email.
 */

import crypto from 'crypto';
import { getSettings } from './store.js';

// Server secret salt for password hashing & token signing
const SERVER_SALT = process.env.AUTH_SECRET || 'iris_pay_secure_salt_8f4b29a10c7e43d99a2f7';

// Valid credentials
const VALID_SALES_EMAIL = 'sales@irisbgsf.com';
const EXPECTED_SALES_HASH = crypto.createHmac('sha256', SERVER_SALT).update('1!2@3#4$').digest('hex');

const VALID_RO_SALES_EMAIL = 'andrei@irisbgsf.com';
const EXPECTED_RO_SALES_HASH = crypto.createHmac('sha256', SERVER_SALT).update('4!3@2№1$').digest('hex');

const ADMIN_USERNAME = 'admin';
const EXPECTED_ADMIN_HASH = crypto.createHmac('sha256', SERVER_SALT).update('q:?h+@N]52j5oh_').digest('hex');

const SUPERUSER_EMAIL = 'kaloyan@irisbgsf.com';
const EXPECTED_SUPERUSER_HASH = crypto.createHmac('sha256', SERVER_SALT).update('kalo0858').digest('hex');

// In-memory rate-limiting store: ip -> { attempts: count, lockoutUntil: timestamp, firstAttempt: timestamp }
const rateLimitMap = new Map();

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const ATTEMPTS_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours persistent authenticated session
const TRUST_2FA_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours (No 2FA code required for 8 hours once verified)

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const record = rateLimitMap.get(ip);
  if (!record) return { allowed: true };

  if (record.lockoutUntil && now < record.lockoutUntil) {
    const minutesLeft = Math.ceil((record.lockoutUntil - now) / 60000);
    return {
      allowed: false,
      lockout: true,
      minutesLeft,
      message: `Твърде много неуспешни опити. Достъпът е временно блокиран за ${minutesLeft} минути с цел защита.`
    };
  }

  if (now - record.firstAttempt > ATTEMPTS_WINDOW_MS) {
    rateLimitMap.delete(ip);
    return { allowed: true };
  }

  return { allowed: true, attempts: record.attempts };
}

function recordFailedAttempt(ip) {
  const now = Date.now();
  const record = rateLimitMap.get(ip) || { attempts: 0, firstAttempt: now, lockoutUntil: 0 };
  record.attempts += 1;

  if (record.attempts >= MAX_FAILED_ATTEMPTS) {
    record.lockoutUntil = now + LOCKOUT_DURATION_MS;
    console.warn(`[Security Alert] IP ${ip} locked out due to ${record.attempts} failed login attempts.`);
  }

  rateLimitMap.set(ip, record);
}

function resetRateLimit(ip) {
  rateLimitMap.delete(ip);
}

/**
 * Creates a cryptographically signed session token.
 */
export function createSessionToken(username, role = 'sales') {
  const payload = {
    user: username,
    role,
    exp: Date.now() + SESSION_TTL_MS,
    nonce: crypto.randomBytes(16).toString('hex')
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', SERVER_SALT).update(payloadB64).digest('base64url');
  return `${payloadB64}.${signature}`;
}

/**
 * Creates a cryptographically signed 8-hour 2FA trust token.
 */
export function create2FaTrustToken(username, role = 'sales') {
  const payload = {
    user: username,
    role,
    type: '2fa_trusted',
    trustedUntil: Date.now() + TRUST_2FA_TTL_MS,
    nonce: crypto.randomBytes(16).toString('hex')
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', SERVER_SALT).update(payloadB64).digest('base64url');
  return `${payloadB64}.${signature}`;
}

/**
 * Extracts 2FA trust token from header, body, cookie, or query param.
 */
export function extractTrustToken(req) {
  // 1. Header
  const headerToken = req.headers['x-2fa-trust'];
  if (headerToken && typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }

  // 2. Body
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  if (body?.trustToken && typeof body.trustToken === 'string' && body.trustToken.trim()) {
    return body.trustToken.trim();
  }

  // 3. Cookie
  const cookieHeader = req.headers['cookie'] || '';
  const match = cookieHeader.match(/iris_2fa_trust=([^;]+)/);
  if (match) {
    return match[1].trim();
  }

  // 4. Query
  if (req.query?.trustToken) {
    return String(req.query.trustToken).trim();
  }

  return null;
}

/**
 * Verifies if a 2FA trust token is valid and not expired (within 8 hours).
 */
export function verify2FaTrustToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadB64, signature] = parts;
  if (!payloadB64 || !signature) return null;

  const expectedSig = crypto.createHmac('sha256', SERVER_SALT).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(signature, 'utf-8');
  const expBuf = Buffer.from(expectedSig, 'utf-8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (!payload || payload.type !== '2fa_trusted') return null;
    if (Date.now() > payload.trustedUntil) {
      return null; // Expired (older than 8 hours)
    }
    return payload;
  } catch (e) {
    return null;
  }
}

/**
 * Creates a signed 2FA Challenge Ticket.
 */
export function create2FaTicket(email, code, role = 'sales') {
  const codeHash = crypto.createHmac('sha256', SERVER_SALT).update(String(code).trim()).digest('hex');
  const payload = {
    email,
    role,
    codeHash,
    exp: Date.now() + 10 * 60 * 1000, // 10 minutes
    nonce: crypto.randomBytes(12).toString('hex')
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', SERVER_SALT).update(payloadB64).digest('base64url');
  return `${payloadB64}.${signature}`;
}

/**
 * Verifies a 2FA Challenge Ticket and code.
 */
export function verify2FaTicket(ticket, code) {
  if (!ticket || !code) return { valid: false, error: 'Липсва код или сесия за 2FA верификация.' };
  const parts = String(ticket).split('.');
  if (parts.length !== 2) return { valid: false, error: 'Невалиден 2FA билет.' };

  const [payloadB64, signature] = parts;
  const expectedSig = crypto.createHmac('sha256', SERVER_SALT).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(signature, 'utf-8');
  const expBuf = Buffer.from(expectedSig, 'utf-8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, error: 'Невалиден подпис на 2FA заявката.' };
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (!payload || Date.now() > payload.exp) {
      return { valid: false, error: 'Кодът за сигурност е изтекъл. Моля, поискайте нов код.' };
    }

    const testHash = crypto.createHmac('sha256', SERVER_SALT).update(String(code).trim()).digest('hex');
    const hashBuf = Buffer.from(testHash, 'utf-8');
    const expectedHashBuf = Buffer.from(payload.codeHash, 'utf-8');

    if (hashBuf.length !== expectedHashBuf.length || !crypto.timingSafeEqual(hashBuf, expectedHashBuf)) {
      return { valid: false, error: 'Грешен код за сигурност. Моля, проверете отново.' };
    }

    return { valid: true, email: payload.email, role: payload.role || (payload.email === 'admin' ? 'admin' : 'sales') };
  } catch (err) {
    return { valid: false, error: 'Грешка при проверка на кода.' };
  }
}

/**
 * Resolves destination email for 2FA verification codes.
 * Ensures 2FA emails are strictly routed to sales@irisbgsf.com and NEVER to kaloyan.tosev.
 */
function getResolved2FaEmail(settings) {
  const envEmail = (process.env.AUTH_2FA_EMAIL || '').trim();
  const settingsEmail = (settings?.twoFaEmail || '').trim();

  if (settingsEmail && !settingsEmail.toLowerCase().includes('kaloyan.tosev')) {
    return settingsEmail;
  }
  if (envEmail && !envEmail.toLowerCase().includes('kaloyan.tosev')) {
    return envEmail;
  }
  return 'sales@irisbgsf.com';
}

/**
 * Send 2FA email notification via Resend API
 */
async function send2FaEmail({ to, code, role = 'sales' }) {
  const apiKey = process.env.RESEND_API_KEY;
  const isAdmin = role === 'admin';
  const roleSuffix = isAdmin ? ' (Достъп до Админ панел)' : '';
  const emailSubject = `Код за сигурност: ${code} - IRIS Pay Сайт за Договори${roleSuffix}`;
  const descText = isAdmin 
    ? 'Вашият еднократен 6-цифрен код за администраторски достъп до контролния панел (Admin) е:'
    : 'Вашият еднократен 6-цифрен код за двуфакторна автентикация (2FA) при вход е:';

  // Strict safety guard: 2FA codes MUST NEVER go to kaloyan.tosev
  let finalTo = (to || '').trim();
  if (!finalTo || finalTo.toLowerCase().includes('kaloyan.tosev')) {
    finalTo = 'sales@irisbgsf.com';
  }

  if (!apiKey) {
    console.warn(`[2FA Security Code Dev Fallback] -> To: ${finalTo} | Role: ${role} | Code: ${code} | Subject: ${emailSubject}`);
    return true;
  }

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background: #f8fafc; color: #1e293b; padding: 24px; margin: 0; }
    .card { max-width: 460px; margin: 0 auto; background: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
    .header { background: #1F3864; color: #ffffff; padding: 24px; text-align: center; }
    .header h1 { margin: 0; font-size: 20px; font-weight: 700; color: #ffffff; }
    .content { padding: 32px 24px; text-align: center; }
    .p-desc { font-size: 14px; color: #64748b; margin-bottom: 24px; line-height: 1.5; }
    .code-box { display: inline-block; background: #F1F5F9; border: 2px dashed #2E75B6; border-radius: 8px; padding: 14px 28px; font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #1F3864; font-family: monospace; margin-bottom: 24px; }
    .notice { font-size: 12px; color: #94a3b8; line-height: 1.4; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <h1>IRIS Pay Сайт за Договори</h1>
      ${isAdmin ? '<div style="font-size: 13px; color: #BFDBFE; margin-top: 6px; font-weight: 600;">Администраторски достъп</div>' : ''}
    </div>
    <div class="content">
      <p class="p-desc">${descText}</p>
      <div class="code-box">${code}</div>
      <p class="notice">Кодът е валиден 10 минути. Ако не сте заявили вход в системата, моля игнорирайте това съобщение.</p>
    </div>
  </div>
</body>
</html>
  `.trim();

  const defaultFrom = (finalTo && String(finalTo).includes('@irisbgsf.com'))
    ? 'IRIS Pay Security <sales@irisbgsf.com>'
    : 'IRIS Pay Security <onboarding@resend.dev>';
  const fromAddress = process.env.EMAIL_FROM || defaultFrom;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) {
      await new Promise(r => setTimeout(r, 500));
    }
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [finalTo],
          subject: emailSubject,
          text: `Вашият код за сигурност в IRIS Pay Сайт за Договори е: ${code} (валиден 10 минути).`,
          html
        })
      });
      const resText = await res.text();
      console.log(`[2FA Email Resend status attempt ${attempt}]:`, res.status, resText);
      if (res.ok) return true;
      if (res.status !== 429 && res.status < 500) return false;
    } catch (err) {
      console.error(`[2FA Email Error attempt ${attempt}]:`, err);
    }
  }
  return false;
}

export function extractToken(req) {
  const authHeader = req.headers['authorization'] || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }

  const cookieHeader = req.headers['cookie'] || '';
  const match = cookieHeader.match(/iris_auth_token=([^;]+)/);
  if (match) {
    return match[1].trim();
  }

  if (req.query?.token) {
    return String(req.query.token).trim();
  }

  return null;
}

export function verifySession(req) {
  const token = extractToken(req);
  if (!token || typeof token !== 'string') return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadB64, signature] = parts;
  if (!payloadB64 || !signature) return null;

  const expectedSignature = crypto.createHmac('sha256', SERVER_SALT).update(payloadB64).digest('base64url');

  const sigBuf = Buffer.from(signature, 'utf-8');
  const expBuf = Buffer.from(expectedSignature, 'utf-8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (!payload || !payload.exp || Date.now() > payload.exp) {
      return null;
    }
    return {
      user: payload.user,
      role: payload.role || (payload.user === 'admin' ? 'admin' : 'sales'),
      expiresAt: payload.exp
    };
  } catch (err) {
    return null;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-2FA-Trust');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const ip = getClientIp(req);
  const action = req.query?.action || req.body?.action || 'login';

  // 1. Session check endpoint
  if (req.method === 'GET' || action === 'check') {
    const session = verifySession(req);
    const trustToken = extractTrustToken(req);
    const trust = verify2FaTrustToken(trustToken);
    if (session) {
      return res.status(200).json({
        authenticated: true,
        user: session.user,
        role: session.role,
        expiresAt: session.expiresAt,
        twoFaTrusted: Boolean(trust)
      });
    }
    return res.status(200).json({ authenticated: false, twoFaTrusted: Boolean(trust) });
  }

  // 2. Logout endpoint
  if (action === 'logout') {
    // Clear session token cookie; keep 8-hour 2FA trust cookie so re-login within 8h only asks for password
    res.setHeader('Set-Cookie', 'iris_auth_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return res.status(200).json({ success: true, message: 'Успешен изход.' });
  }

  // 3. Verify 2FA Code (Step 2 of login)
  if (action === 'verify-2fa') {
    const rateCheck = checkRateLimit(ip);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: rateCheck.message });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { ticket, code } = body || {};

    const verification = verify2FaTicket(ticket, code);
    if (!verification.valid) {
      recordFailedAttempt(ip);
      return res.status(401).json({ error: verification.error });
    }

    // Success! Reset rate limit and issue full session token AND 8-hour trust token
    resetRateLimit(ip);
    const role = verification.role || (verification.email === 'admin' ? 'admin' : 'sales');
    const user = verification.email || (role === 'admin' ? 'admin' : VALID_SALES_EMAIL);
    const token = createSessionToken(user, role);
    const trustToken = create2FaTrustToken(user, role);
    const expiresAt = Date.now() + SESSION_TTL_MS;

    res.setHeader('Set-Cookie', [
      `iris_auth_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
      `iris_2fa_trust=${trustToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TRUST_2FA_TTL_MS / 1000}`
    ]);

    const isRoRedirect = Boolean(
      user === VALID_RO_SALES_EMAIL ||
      body?.lang === 'ro' ||
      req.query?.lang === 'ro' ||
      req.headers?.referer?.includes('/ro')
    );

    return res.status(200).json({
      success: true,
      token,
      trustToken,
      user,
      role,
      expiresAt,
      redirect: role === 'admin' ? '/admin' : (isRoRedirect ? '/ro/dashboard' : '/dashboard'),
      message: role === 'admin' ? 'Успешен администраторски вход.' : 'Успешен вход в системата.'
    });
  }

  // 4. Resend 2FA Code
  if (action === 'resend-2fa') {
    const rateCheck = checkRateLimit(ip);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: rateCheck.message });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { ticket } = body || {};

    // Validate current ticket first
    if (!ticket) return res.status(400).json({ error: 'Липсва 2FA сесия.' });
    const parts = String(ticket).split('.');
    if (parts.length !== 2) return res.status(400).json({ error: 'Невалидна 2FA сесия.' });

    let email = VALID_SALES_EMAIL;
    let role = 'sales';
    try {
      const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf-8'));
      if (payload && payload.email) email = payload.email;
      if (payload && payload.role) role = payload.role;
    } catch (e) {}

    const newCode = String(Math.floor(100000 + Math.random() * 900000));
    let targetEmail = 'sales@irisbgsf.com';
    if (email === VALID_RO_SALES_EMAIL) {
      targetEmail = VALID_RO_SALES_EMAIL;
    } else {
      try {
        const settings = await getSettings();
        targetEmail = getResolved2FaEmail(settings);
      } catch (e) {
        targetEmail = getResolved2FaEmail(null);
      }
    }
    const sent = await send2FaEmail({ to: targetEmail, code: newCode, role });
    if (!sent) {
      return res.status(502).json({ error: 'Грешка при изпращане на кода за сигурност по имейл. Опитайте отново след момент.' });
    }

    const newTicket = create2FaTicket(email, newCode, role);
    return res.status(200).json({
      success: true,
      ticket: newTicket,
      message: 'Нов код за сигурност беше изпратен на вашия имейл.'
    });
  }

  // 5. Initial Login endpoint (Step 1)
  if (req.method === 'POST') {
    const rateCheck = checkRateLimit(ip);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: rateCheck.message });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { username, password, email } = body || {};
    const inputUser = String(username || email || '').trim().toLowerCase();
    const inputPass = String(password || '');

    if (!inputUser || !inputPass) {
      return res.status(400).json({ error: 'Моля, въведете имейл / потребител и парола.' });
    }

    // Check if client presents a valid 8-hour 2FA trust token or an existing valid session
    const rawTrust = extractTrustToken(req);
    const validTrust = verify2FaTrustToken(rawTrust);
    const activeSession = verifySession(req);
    // Trusted if 2FA was verified on this device within the last 8 hours
    const is2FaTrusted = Boolean(validTrust || activeSession);

    // 0. Check SUPERUSER credentials (kaloyan@irisbgsf.com / kalo0858) - Direct Admin Login WITHOUT 2FA
    const isSuperuser = (inputUser === SUPERUSER_EMAIL);
    const givenSuperHash = crypto.createHmac('sha256', SERVER_SALT).update(inputPass).digest('hex');
    const isSuperPassValid = crypto.timingSafeEqual(
      Buffer.from(givenSuperHash, 'utf-8'),
      Buffer.from(EXPECTED_SUPERUSER_HASH, 'utf-8')
    );

    if (isSuperuser && isSuperPassValid) {
      resetRateLimit(ip);
      console.log(`[Security] Direct login for superuser ${inputUser} (NO 2FA required). Full admin permissions.`);

      const token = createSessionToken(SUPERUSER_EMAIL, 'admin');
      const refreshedTrust = create2FaTrustToken(SUPERUSER_EMAIL, 'admin');
      res.setHeader('Set-Cookie', [
        `iris_auth_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
        `iris_2fa_trust=${refreshedTrust}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TRUST_2FA_TTL_MS / 1000}`
      ]);

      const isRo = Boolean(
        body?.lang === 'ro' || 
        req.query?.lang === 'ro' || 
        req.headers?.referer?.includes('/ro')
      );
      const redirectPath = isRo ? '/ro/dashboard' : '/dashboard';

      return res.status(200).json({
        success: true,
        require2fa: false,
        authenticated: true,
        role: 'admin',
        user: SUPERUSER_EMAIL,
        token,
        trustToken: refreshedTrust,
        redirect: redirectPath,
        message: 'Успешен директен вход с пълни администраторски права (без 2FA).'
      });
    }

    // A. Check ADMIN credentials (admin / q:?h+@N]52j5oh_)
    const isAdminUser = inputUser === ADMIN_USERNAME;
    const givenAdminHash = crypto.createHmac('sha256', SERVER_SALT).update(inputPass).digest('hex');
    const isAdminPassValid = crypto.timingSafeEqual(
      Buffer.from(givenAdminHash, 'utf-8'),
      Buffer.from(EXPECTED_ADMIN_HASH, 'utf-8')
    );

    if (isAdminUser && isAdminPassValid) {
      resetRateLimit(ip);

      // If 2FA trust is active (within 8 hours): BYPASS 2FA AUTH CODE!
      if (is2FaTrusted) {
        console.log(`[Security] Admin 2FA bypassed for ${inputUser} (8-hour trusted device active).`);
        const token = createSessionToken('admin', 'admin');
        const refreshedTrust = create2FaTrustToken('admin', 'admin');
        res.setHeader('Set-Cookie', [
          `iris_auth_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
          `iris_2fa_trust=${refreshedTrust}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TRUST_2FA_TTL_MS / 1000}`
        ]);
        return res.status(200).json({
          success: true,
          require2fa: false,
          authenticated: true,
          role: 'admin',
          user: 'admin',
          token,
          trustToken: refreshedTrust,
          redirect: '/admin',
          message: 'Успешен администраторски вход (активна 8-часова доверена сесия).'
        });
      }

      // First time or trust expired: Generate and send 6-digit 2FA code
      const code = String(Math.floor(100000 + Math.random() * 900000));
      let target2FaEmail = 'sales@irisbgsf.com';
      try {
        const settings = await getSettings();
        target2FaEmail = getResolved2FaEmail(settings);
      } catch (e) {
        target2FaEmail = getResolved2FaEmail(null);
      }

      console.log(`[Security] Admin login step 1 passed for ${inputUser}. Sending 2FA code to ${target2FaEmail}`);
      const sentAdmin = await send2FaEmail({ to: target2FaEmail, code, role: 'admin' });
      if (!sentAdmin) {
        return res.status(502).json({ error: 'Грешка при изпращане на кода за сигурност по имейл. Опитайте отново.' });
      }

      const ticket = create2FaTicket('admin', code, 'admin');

      return res.status(200).json({
        success: true,
        require2fa: true,
        role: 'admin',
        ticket,
        targetEmail: target2FaEmail,
        message: 'Паролата е потвърдена. Изпратен е 6-цифрен код за сигурност за администраторски достъп.'
      });
    }

    // B. Check SALES credentials (Strictly requires sales@irisbgsf.com / 1!2@3#4$)
    const isSalesUser = (inputUser === VALID_SALES_EMAIL);
    const givenSalesHash = crypto.createHmac('sha256', SERVER_SALT).update(inputPass).digest('hex');
    const isSalesPassValid = crypto.timingSafeEqual(
      Buffer.from(givenSalesHash, 'utf-8'),
      Buffer.from(EXPECTED_SALES_HASH, 'utf-8')
    );

    if (isSalesUser && isSalesPassValid) {
      resetRateLimit(ip);

      // Determine redirect path (BG dashboard vs RO dashboard)
      const isRo = Boolean(
        body?.lang === 'ro' || 
        req.query?.lang === 'ro' || 
        req.headers?.referer?.includes('/ro')
      );
      const redirectPath = isRo ? '/ro/dashboard' : '/dashboard';

      // If 2FA trust is active (within 8 hours): BYPASS 2FA AUTH CODE!
      if (is2FaTrusted) {
        console.log(`[Security] Sales 2FA bypassed for ${inputUser} (8-hour trusted device active).`);
        const token = createSessionToken(VALID_SALES_EMAIL, 'sales');
        const refreshedTrust = create2FaTrustToken(VALID_SALES_EMAIL, 'sales');
        res.setHeader('Set-Cookie', [
          `iris_auth_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
          `iris_2fa_trust=${refreshedTrust}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TRUST_2FA_TTL_MS / 1000}`
        ]);
        return res.status(200).json({
          success: true,
          require2fa: false,
          authenticated: true,
          role: 'sales',
          user: VALID_SALES_EMAIL,
          token,
          trustToken: refreshedTrust,
          redirect: redirectPath,
          message: 'Успешен вход в системата (активна 8-часова доверена сесия).'
        });
      }

      // First time or trust expired: Generate and send 6-digit 2FA code
      const code = String(Math.floor(100000 + Math.random() * 900000));
      let target2FaEmail = 'sales@irisbgsf.com';
      try {
        const settings = await getSettings();
        target2FaEmail = getResolved2FaEmail(settings);
      } catch (e) {
        target2FaEmail = getResolved2FaEmail(null);
      }

      console.log(`[Security] Sales login step 1 passed for ${inputUser}. Sending 2FA code to ${target2FaEmail}`);
      const sentSales = await send2FaEmail({ to: target2FaEmail, code });
      if (!sentSales) {
        return res.status(502).json({ error: 'Грешка при изпращане на кода за сигурност по имейл. Опитайте отново.' });
      }

      const ticket = create2FaTicket(VALID_SALES_EMAIL, code);

      return res.status(200).json({
        success: true,
        require2fa: true,
        ticket,
        targetEmail: VALID_SALES_EMAIL,
        message: 'Паролата е потвърдена. Изпратен е 6-цифрен код за сигурност.'
      });
    }

    // B2. Check ROMANIAN-ONLY SALES credentials (andrei@irisbgsf.com / 4!3@2№1$)
    const isRoContext = Boolean(
      body?.lang === 'ro' ||
      req.query?.lang === 'ro' ||
      req.headers?.referer?.includes('/ro')
    );
    const isRoSalesUser = (inputUser === VALID_RO_SALES_EMAIL) && isRoContext;
    const givenRoHash = crypto.createHmac('sha256', SERVER_SALT).update(inputPass).digest('hex');
    const isRoPassValid = crypto.timingSafeEqual(
      Buffer.from(givenRoHash, 'utf-8'),
      Buffer.from(EXPECTED_RO_SALES_HASH, 'utf-8')
    );

    if (isRoSalesUser && isRoPassValid) {
      resetRateLimit(ip);

      const isRo2FaTrusted = Boolean(
        (validTrust && validTrust.user === VALID_RO_SALES_EMAIL) ||
        (activeSession && activeSession.user === VALID_RO_SALES_EMAIL)
      );

      if (isRo2FaTrusted) {
        console.log(`[Security] RO Sales 2FA bypassed for ${inputUser} (8-hour trusted device active).`);
        const token = createSessionToken(VALID_RO_SALES_EMAIL, 'sales');
        const refreshedTrust = create2FaTrustToken(VALID_RO_SALES_EMAIL, 'sales');
        res.setHeader('Set-Cookie', [
          `iris_auth_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
          `iris_2fa_trust=${refreshedTrust}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TRUST_2FA_TTL_MS / 1000}`
        ]);
        return res.status(200).json({
          success: true,
          require2fa: false,
          authenticated: true,
          role: 'sales',
          user: VALID_RO_SALES_EMAIL,
          token,
          trustToken: refreshedTrust,
          redirect: '/ro/dashboard',
          message: 'Autentificare reușită (sesiune activă 8 ore).'
        });
      }

      const code = String(Math.floor(100000 + Math.random() * 900000));
      console.log(`[Security] RO Sales login step 1 passed for ${inputUser}. Sending 2FA code to ${VALID_RO_SALES_EMAIL}`);
      const sentRo = await send2FaEmail({ to: VALID_RO_SALES_EMAIL, code });
      if (!sentRo) {
        return res.status(502).json({ error: 'Eroare la trimiterea codului de securitate pe e-mail. Încercați din nou.' });
      }

      const ticket = create2FaTicket(VALID_RO_SALES_EMAIL, code);

      return res.status(200).json({
        success: true,
        require2fa: true,
        ticket,
        targetEmail: VALID_RO_SALES_EMAIL,
        message: 'Parola a fost confirmată. Un cod de securitate din 6 cifre a fost trimis pe e-mail.'
      });
    }

    // Invalid credentials
    recordFailedAttempt(ip);
    return res.status(401).json({
      error: 'Грешен имейл или парола.'
    });
  }

  return res.status(405).json({ error: 'Method Not Allowed' });
}
