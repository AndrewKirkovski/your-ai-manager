import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import type {Request, Response, Express} from 'express';
import {json, urlencoded} from 'express';
import type TelegramBot from 'node-telegram-bot-api';
import {getBotState, setBotState, consumeBotState} from './userStore';

const SESSION_MS = 30 * 86400000;
const CODE_KEY = 'dashboard_login_code';
const digest = (value: string) => createHash('sha256').update(value).digest();
const same = (left: string, right: string) => timingSafeEqual(digest(left), digest(right));
const sessionKey = (token: string) => createHash('sha256').update('wolf_session\0').update(token).digest();
const signature = (token: string, payload: string) => createHmac('sha256', sessionKey(token)).update(payload).digest('hex');

function setSession(req: Request, res: Response, token: string, now: number): void {
    const payload = `v1.${now + SESSION_MS}`;
    res.cookie('wolf_session', `${payload}.${signature(token, payload)}`, {
        httpOnly: true, sameSite: 'strict', path: '/', maxAge: SESSION_MS, secure: req.secure,
    });
}

function validSession(cookie: string | undefined, token: string, now: number): boolean {
    const value = cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('wolf_session='))?.slice(13);
    const match = /^v1\.(\d{13})\.([a-f0-9]{64})$/.exec(value ?? '');
    if (!match || Number(match[1]) <= now || Number(match[1]) > now + SESSION_MS) return false;
    return same(match[2], signature(token, `v1.${match[1]}`));
}

export function createDashboardLoginCode(now = Date.now()): string {
    const code = randomBytes(32).toString('hex');
    setBotState(CODE_KEY, JSON.stringify({hash: digest(code).toString('hex'), expiresAt: now + 5 * 60000}));
    return code;
}

export async function handleDashCommand(bot: TelegramBot, msg: TelegramBot.Message): Promise<void> {
    const owner = Number(process.env.OWNER_USER_ID);
    if (!Number.isSafeInteger(owner) || owner <= 0 || msg.from?.id !== owner || msg.chat.type !== 'private') return;
    if (!process.env.WEB_AUTH_TOKEN?.trim()) {
        await bot.sendMessage(msg.chat.id, 'Dashboard login is not configured. Set WEB_AUTH_TOKEN.');
        return;
    }
    const base = (process.env.WEB_PUBLIC_URL || 'http://murzik.local:3000').replace(/\/+$/, '');
    const options: TelegramBot.SendMessageOptions & {link_preview_options: {is_disabled: boolean}} = {
        link_preview_options: {is_disabled: true}, disable_web_page_preview: true,
    };
    await bot.sendMessage(msg.chat.id, `${base}/login?code=${createDashboardLoginCode()}`, options);
}

export function installWebAuth(app: Express, now: () => number = Date.now): void {
    const token = process.env.WEB_AUTH_TOKEN || '';
    const configured = token.trim().length > 0;
    const failures = new Map<string, {count: number; until: number}>();
    app.use('/api', (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        if (req.path === '/luxmed/monitoring-callback') return next();
        if (!configured) return res.status(503).json({error: 'Dashboard login is not configured'});
        if (req.path === '/login' && req.method === 'POST') return next();
        if (!validSession(req.headers.cookie, token, now())) return res.status(401).json({error: 'Unauthorized'});
        next();
    });
    app.post('/api/login', json({limit: '8kb'}), (req, res) => {
        const time = now();
        for (const [ip, entry] of failures) if (entry.until <= time) failures.delete(ip);
        const ip = req.ip || req.socket.remoteAddress || 'unknown';
        const entry = failures.get(ip);
        if (entry && entry.count >= 5) {
            res.setHeader('Retry-After', String(Math.ceil((entry.until - time) / 1000)));
            return res.status(429).json({error: 'Too many login attempts'});
        }
        if (typeof req.body?.token !== 'string' || !same(req.body.token, token)) {
            failures.set(ip, {count: (entry?.count ?? 0) + 1, until: entry?.until ?? time + 60000});
            return res.status(401).json({error: 'Invalid token'});
        }
        failures.delete(ip);
        setSession(req, res, token, time);
        res.json({ok: true});
    });
    app.post('/api/logout', (req, res) => {
        res.clearCookie('wolf_session', {httpOnly: true, sameSite: 'strict', path: '/', secure: req.secure});
        res.json({ok: true});
    });
    const login = (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (!configured) return res.status(503).type('text').send('Dashboard login is not configured.');
        const code = req.method === 'POST' ? req.body?.code : req.query.code;
        const stored = getBotState(CODE_KEY);
        const state = stored ? JSON.parse(stored) as {hash: string; expiresAt: number} : null;
        if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code) || !state || state.expiresAt <= now()
            || !same(digest(code).toString('hex'), state.hash)) {
            return res.status(401).type('text').send('Login link is invalid or expired. Use /dash for a new link.');
        }
        if (req.method !== 'POST') {
            return res.type('html').send(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Войти</title></head><body><form method="post" action="/login"><input type="hidden" name="code" value="${code}"><button type="submit">Войти</button></form></body></html>`);
        }
        if (!consumeBotState(CODE_KEY, stored!)) {
            return res.status(401).type('text').send('Login link is invalid or expired. Use /dash for a new link.');
        }
        setSession(req, res, token, now());
        res.redirect('/');
    };
    app.get('/login', login);
    app.post('/login', urlencoded({extended: false, limit: '8kb'}), login);
}
