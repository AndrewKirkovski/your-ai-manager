import test from 'node:test';
import assert from 'node:assert/strict';
import type TelegramBot from 'node-telegram-bot-api';
import express from 'express';
import {serve, jsonPost, cookieFrom} from './web-fixture.ts';
import {fakeBot} from './ai-fixture.ts';
import {callback} from './index-fixture.ts';

process.env.DB_PATH = ':memory:';
const {createApp} = await import('../webServer.ts');
const {createDashboardLoginCode, handleDashCommand} = await import('../webAuth.ts');
const {getBotState} = await import('../userStore.ts');
const token = 'fixture-web-token';
const now = Date.parse('2026-03-29T10:00:00Z');
const app = (clock = () => now) => createApp({now: clock, sidecarHealth: async () => true});
const codePost = (code: string): RequestInit => ({method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({code}).toString()});

test('unset or empty auth fails closed for all API routes, and webhook keeps its own gate', async () => {
    for (const value of [undefined, '', '   ']) {
        if (value === undefined) delete process.env.WEB_AUTH_TOKEN;
        else process.env.WEB_AUTH_TOKEN = value;
        process.env.LUXMED_WEBHOOK_SECRET = 'fixture-webhook-secret';
        const client = await serve(app());
        try {
            for (const path of ['/api', '/api/users', '/api/login', '/api/logout', '/api/dash/health', '/api/stickers/fixture/image']) {
                assert.equal((await client.request(path, path.endsWith('login') || path.endsWith('logout') ? jsonPost({token}) : {})).status, 503);
            }
            assert.equal((await client.request('/api/users/1/tasks/a', {method: 'PATCH'})).status, 503);
            assert.equal((await client.request('/api/login', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{'})).status, 503);
            assert.equal((await client.request('/api/luxmed/monitoring-callback', jsonPost({}))).status, 401);
            const page = await client.request('/');
            assert.equal(page.status, 200);
            assert.match(await page.text(), /loginPanel/);
            assert.doesNotMatch(page.headers.get('content-security-policy')!, /unsafe-|https:/);
        } finally { await client.close(); }
    }
    delete process.env.LUXMED_WEBHOOK_SECRET;
    const client = await serve(app());
    try { assert.equal((await client.request('/api/luxmed/monitoring-callback', jsonPost({}))).status, 503); }
    finally { await client.close(); }
});

test('login permits five failures per IP per minute, with no forwarded-header bypass', async () => {
    process.env.WEB_AUTH_TOKEN = token;
    let time = now;
    const client = await serve(app(() => time));
    try {
        for (let i = 0; i < 5; i++) assert.equal((await client.request('/api/login', jsonPost({token: 'wrong'}))).status, 401);
        assert.equal((await client.request('/api/login', {...jsonPost({token}), headers: {'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.3'}})).status, 429);
        time += 60001;
        assert.equal((await client.request('/api/login', jsonPost({token}))).status, 200);
    } finally { await client.close(); }
});

test('session cookie protects health, writes and sticker images, and rejects alteration, expiry, query tokens and Bearer', async () => {
    process.env.WEB_AUTH_TOKEN = token;
    let time = now;
    const client = await serve(app(() => time));
    try {
        const login = await client.request('/api/login', jsonPost({token}));
        assert.equal(login.status, 200);
        const header = login.headers.get('set-cookie')!;
        assert.match(header, /wolf_session=v1\.\d{13}\.[a-f0-9]{64}/);
        for (const flag of [/HttpOnly/, /SameSite=Strict/, /Path=\//, /Max-Age=2592000/]) assert.match(header, flag);
        assert.doesNotMatch(header, /Secure/);
        const cookie = cookieFrom(login);
        assert.equal((await client.request('/api/dash/health', {headers: {cookie}})).status, 200);
        assert.equal((await client.request('/api/dash/health?token='+token, {headers: {Authorization: 'Bearer '+token}})).status, 401);
        assert.equal((await client.request('/api/stickers/fixture/image')).status, 401);
        assert.equal((await client.request('/api/users/1/memory/a', {method: 'PATCH'})).status, 401);
        assert.equal((await client.request('/api/stickers/a/condense', jsonPost({}))).status, 401);
        const altered = cookie.slice(0, -1) + (cookie.endsWith('a') ? 'b' : 'a');
        assert.equal((await client.request('/api/dash/health', {headers: {cookie: altered}})).status, 401);
        const logout = await client.request('/api/logout', {method: 'POST', headers: {cookie}});
        assert.equal(logout.status, 200);
        assert.match(logout.headers.get('set-cookie')!, /wolf_session=;/);
        time += 30 * 86400000;
        assert.equal((await client.request('/api/dash/health', {headers: {cookie}})).status, 401);
    } finally { await client.close(); }
});

test('one-time links survive GET previews, log in once by POST, and expire at five minutes', async () => {
    process.env.WEB_AUTH_TOKEN = token;
    let time = now;
    const client = await serve(app(() => time));
    try {
        const code = createDashboardLoginCode(time);
        assert.ok(!getBotState('dashboard_login_code')!.includes(code));
        assert.equal((await client.request('/login?code=wrong')).status, 401);
        const stored = getBotState('dashboard_login_code');
        for (const method of ['HEAD', 'GET', 'GET']) {
            const preview = await client.request('/login?code='+code, {method});
            assert.equal(preview.status, 200);
            assert.equal(preview.headers.get('set-cookie'), null);
            assert.equal(preview.headers.get('cache-control'), 'no-store');
            assert.doesNotMatch(preview.headers.get('content-security-policy')!, /unsafe-/);
            if (method === 'GET') {
                const html = await preview.text();
                assert.match(html, /<form method="post" action="\/login">/);
                assert.ok(html.includes(`name="code" value="${code}"`));
                assert.match(html, /<button type="submit">Войти<\/button>/);
                assert.doesNotMatch(html, /<script|\bon\w+=/);
            }
            assert.equal(getBotState('dashboard_login_code'), stored);
        }
        const invalid = await client.request('/login', codePost('wrong'));
        assert.equal(invalid.status, 401);
        assert.equal(invalid.headers.get('set-cookie'), null);
        assert.equal(getBotState('dashboard_login_code'), stored);
        const login = await client.request('/login', codePost(code));
        assert.equal(login.status, 302);
        assert.equal(login.headers.get('location'), '/');
        assert.equal((await client.request('/api/dash/health', {headers: {cookie: cookieFrom(login)}})).status, 200);
        assert.equal(getBotState('dashboard_login_code'), null);
        const reused = await client.request('/login', codePost(code));
        assert.equal(reused.status, 401);
        assert.equal(reused.headers.get('set-cookie'), null);
        assert.equal((await client.request('/login?code='+code)).status, 401);
        const expired = createDashboardLoginCode(time);
        time += 5 * 60000;
        assert.equal((await client.request('/login?code='+expired)).status, 401);
        assert.equal((await client.request('/login', codePost(expired))).status, 401);
    } finally { await client.close(); }
});

test('HTTPS sets Secure and token rotation invalidates old sessions', async () => {
    process.env.WEB_AUTH_TOKEN = token;
    const secureApp = express();
    secureApp.use((req, _res, next) => {
        Object.defineProperty(req.socket, 'encrypted', {value: true, configurable: true});
        next();
    });
    secureApp.use(app());
    const secureClient = await serve(secureApp);
    let cookie: string;
    try {
        const login = await secureClient.request('/api/login', jsonPost({token}));
        assert.match(login.headers.get('set-cookie')!, /; Secure/);
        cookie = cookieFrom(login);
    } finally { await secureClient.close(); }
    process.env.WEB_AUTH_TOKEN = 'rotated-fixture-token';
    const rotated = await serve(app());
    try { assert.equal((await rotated.request('/api/dash/health', {headers: {cookie}})).status, 401); }
    finally { await rotated.close(); }
});

test('/dash sends nothing for a non-owner and gives the owner a private one-time link', async () => {
    process.env.OWNER_USER_ID = '123';
    process.env.WEB_AUTH_TOKEN = token;
    process.env.WEB_PUBLIC_URL = 'https://wolf.example';
    const fixture = fakeBot();
    let options: TelegramBot.SendMessageOptions | undefined;
    const bot = {sendMessage: async (...args: Parameters<TelegramBot['sendMessage']>) => {
        options = args[2];
        return fixture.bot.sendMessage(...args);
    }} as TelegramBot;
    const message = (id: number, type = 'private') => ({from: {id}, chat: {id, type}} as TelegramBot.Message);
    await handleDashCommand(bot, message(999));
    await handleDashCommand(bot, message(123, 'group'));
    assert.equal(fixture.sent.length, 0);
    await handleDashCommand(bot, message(123));
    assert.equal(fixture.sent.length, 1);
    assert.match(fixture.sent[0], /^https:\/\/wolf\.example\/login\?code=[a-f0-9]{64}$/);
    assert.deepEqual(options, {link_preview_options: {is_disabled: true}, disable_web_page_preview: true});
});

test('/dash failure logging omits the Telegram request and response objects', async () => {
    for (const error of [Object.assign(new Error('send failed'), {request: {path: '/botfixture-secret/sendMessage'}}),
        {response: {request: {path: '/botfixture-secret/sendMessage'}}, toString: () => 'TelegramError: send failed'}]) {
        const logged: unknown[][] = [];
        const handler = callback('bot.onText', String.raw`/^\/dash(?:@\w+)?\s*$/`, {
            Error, bot: {}, handleDashCommand: async () => {throw error;},
            console: {error: (...args: unknown[]) => logged.push(args)},
        });
        handler({});
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(logged.length, 1);
        assert.equal(logged[0][1], error instanceof Error ? error.message : String(error));
        assert.doesNotMatch(JSON.stringify(logged), /fixture-secret|request|response/);
    }
});
