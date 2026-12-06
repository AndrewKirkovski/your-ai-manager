import test from 'node:test';
import assert from 'node:assert/strict';
import type {TokenUsage} from '../aiProvider.ts';
import {blankUser, fakeBot, scriptedProvider, textTurn} from './ai-fixture.ts';

process.env.DB_PATH = ':memory:';
const {AnthropicProvider} = await import('../aiProvider.anthropic.ts');
const {OpenAIProvider} = await import('../aiProvider.openai.ts');
const {runHistoryCompaction} = await import('../historyCompaction.ts');
const {runStyleScan} = await import('../styleScan.ts');
const {AIService} = await import('../aiService.ts');
const {withProviderHealth} = await import('../providerHealth.ts');
const {setUser, addMessageToHistory, getMessageHistoryWithIds, getTokenUsageStats} = await import('../userStore.ts');
const db = (await import('../database.ts')).default;

const request = {model: 'fixture', maxTokens: 32, messages: []};
const usage = {input_tokens: 100, output_tokens: 30, cache_read_tokens: 8, cache_creation_tokens: 4};

for (const kind of ['anthropic', 'openai'] as const) {
    for (const failure of ['empty', 'max_tokens', 'refusal', 'success'] as const) {
        test(`${kind} reports billed completion usage before ${failure === 'success' ? 'returning' : `throwing on ${failure}`}`, async () => {
            const text = failure === 'empty' ? '' : 'A summary';
            const provider = kind === 'anthropic' ? new AnthropicProvider('fixture-key') : new OpenAIProvider('fixture-key');
            const order: string[] = [];
            let captured: TokenUsage | undefined;
            const response = kind === 'anthropic' ? {
                content: [{type: 'text', text}],
                stop_reason: failure === 'max_tokens' || failure === 'refusal' ? failure : 'end_turn',
                usage: {input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 8, cache_creation_input_tokens: 4},
            } : {
                choices: [{message: {content: text, refusal: failure === 'refusal' ? 'declined' : null},
                    finish_reason: failure === 'max_tokens' ? 'length' : 'stop'}],
                usage: {prompt_tokens: 100, completion_tokens: 30},
            };
            const create = async () => response;
            (provider as unknown as {client: unknown}).client = kind === 'anthropic'
                ? {messages: {create}}
                : {chat: {completions: {create}}};
            const completion = provider.completeChat({...request, onUsage: value => { captured = value; order.push('usage'); }});
            if (failure === 'success') {
                assert.equal(await completion, text);
                order.push('returned');
                assert.deepEqual(order, ['usage', 'returned']);
            } else {
                await assert.rejects(completion, /Completion unusable/);
                order.push('thrown');
                assert.deepEqual(order, ['usage', 'thrown']);
            }
            assert.equal(captured?.input_tokens, 100);
            assert.equal(captured?.output_tokens, 30);
            if (kind === 'anthropic') {
                assert.equal(captured?.cache_read_tokens, 8);
                assert.equal(captured?.cache_creation_tokens, 4);
            }
        });
    }
}

const report = (userId?: number) => getTokenUsageStats({
    scope: userId ? 'me' : 'global', userId,
    from: new Date(Date.now() - 60000), to: new Date(Date.now() + 60000),
});

test('compaction records user and global tokens even when the completion is unusable', async () => {
    const userId = 10001;
    await setUser(blankUser(userId));
    for (let i = 0; i < 6; i++) await addMessageToHistory(userId, 'assistant', `reminder ${i}`);
    const before = await getMessageHistoryWithIds(userId);
    const globalBefore = report();
    const fixture = scriptedProvider([], req => {
        if (req.userId !== userId) throw new Error('unexpected user');
        req.onUsage?.(usage);
        throw new Error('Completion unusable: stop_reason=max_tokens');
    });
    assert.equal(await runHistoryCompaction(fixture.provider, 'fixture'), 0);
    assert.deepEqual(await getMessageHistoryWithIds(userId), before);
    const mine = report(userId);
    const globalAfter = report();
    assert.equal(mine.input_tokens, 100);
    assert.equal(mine.output_tokens, 30);
    assert.equal(mine.by_purpose.compaction.input, 100);
    assert.equal(mine.by_purpose.compaction.output, 30);
    assert.equal(globalAfter.input_tokens - globalBefore.input_tokens, 100);
    assert.equal(globalAfter.output_tokens - globalBefore.output_tokens, 30);
});

test('style scan accounts for tokens before rejecting unusable output', async () => {
    const userId = 10002;
    await setUser(blankUser(userId));
    for (let i = 0; i < 20; i++) await addMessageToHistory(userId, 'user', 'Длинное сообщение про рабочие планы и встречи, с подробностями и мнением о событиях этой недели.');
    const fixture = scriptedProvider([], req => {
        req.onUsage?.(usage);
        throw new Error('Completion unusable: stop_reason=refusal');
    });
    await runStyleScan(fixture.provider, 'fixture');
    const mine = report(userId);
    assert.equal(mine.input_tokens, 100);
    assert.equal(mine.output_tokens, 30);
    assert.equal(mine.by_purpose['style-scan'].input, 100);
});

test('AI calls record one event per stream attempt with route, model, duration and stop reason', async () => {
    const userId = 10003;
    await setUser(blankUser(userId));
    const fixture = scriptedProvider([
        () => { throw Object.assign(new Error('rate limit'), {status: 429}); },
        textTurn('ответ'),
    ]);
    await AIService.streamAIResponse({userId, userMessage: 'привет', systemPrompt: '', bot: fakeBot().bot,
        provider: fixture.provider, model: 'fixture', purpose: 'reply'});
    const events = db.prepare("SELECT type,data FROM bot_events WHERE user_id=? AND type LIKE 'ai_%' ORDER BY id").all(userId) as {type: string; data: string}[];
    assert.equal(events.filter(e => e.type === 'ai_error').length, 1);
    assert.equal(events.filter(e => e.type === 'ai_retry').length, 1);
    const calls = events.filter(e => e.type === 'ai_call').map(e => JSON.parse(e.data));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(c => c.stopReason), ['error', 'end_turn']);
    assert.ok(calls.every(c => c.purpose === 'reply' && c.model === 'fixture' && c.durationMs >= 0));
});

test('background completions preserve their stop reason in the AI call event', async () => {
    const fixture = scriptedProvider([], req => { req.onUsage?.({...usage, stop_reason: 'max_tokens'}); throw new Error('Completion unusable'); });
    await assert.rejects(withProviderHealth(fixture.provider).completeChat({...request, purpose: 'compaction', userId: 10004}));
    const row = db.prepare("SELECT data FROM bot_events WHERE type='ai_call' AND user_id=10004").get() as {data: string};
    assert.equal(JSON.parse(row.data).stopReason, 'max_tokens');
});
