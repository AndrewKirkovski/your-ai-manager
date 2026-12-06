import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import type TelegramBot from 'node-telegram-bot-api';
import type OpenAI from 'openai';
import type Anthropic from '@anthropic-ai/sdk';
import sharp from 'sharp';
import type {ProviderImage, ProviderMessage} from '../aiProvider.ts';
import {blankUser, fakeBot, scriptedProvider, silentTurn, textTurn, toolTurn} from './ai-fixture.ts';

process.env.DB_PATH = ':memory:';
const {AnthropicProvider} = await import('../aiProvider.anthropic.ts');
const {OpenAIProvider} = await import('../aiProvider.openai.ts');
const {AIService} = await import('../aiService.ts');
const {TurnImageStore, turnImages} = await import('../turnImages.ts');
const {initializeMediaParser} = await import('../mediaParser.ts');
const {AnalyzeImage} = await import('../tools.image.ts');
const {tools} = await import('../tools.ts');
const {addMessageToHistory, addImageToCache, getMessageHistoryWithIds, setUser} = await import('../userStore.ts');

const image: ProviderImage = {mediaType: 'image/png', base64: 'bmF0aXZlLXBob3RvLWJ5dGVz'};
const secondImage: ProviderImage = {mediaType: 'image/webp', base64: 'c2Vjb25kLXBob3Rv'};
const replyOptions = {userMessage: '', systemPrompt: 'fixture', model: 'fixture',
    addUserToHistory: false, addAssistantToHistory: true, enableToolCalls: true};
let nextUserId = 5000;
async function newUser() {
    const userId = nextUserId++;
    await setUser(blankUser(userId));
    return userId;
}
async function photoRow(userId: number, photo = image) {
    const rowId = await addMessageToHistory(userId, 'user', 'photo description');
    turnImages.set(userId, rowId, photo);
    return rowId;
}

test('Anthropic puts images before text and merges only tool-result-only messages', () => {
    const provider = new AnthropicProvider('fixture') as unknown as {
        convertMessages(messages: ProviderMessage[]): Anthropic.MessageParam[];
    };
    const converted = provider.convertMessages([
        {role: 'user', content: 'caption', images: [image, secondImage]},
        {role: 'tool_result', toolCallId: 'one', content: 'look', images: [image]},
        {role: 'tool_result', toolCallId: 'two', content: 'next'},
    ]);
    assert.equal(converted.length, 2);
    assert.deepEqual(converted[0].content, [
        {type: 'image', source: {type: 'base64', media_type: image.mediaType, data: image.base64}},
        {type: 'image', source: {type: 'base64', media_type: secondImage.mediaType, data: secondImage.base64}},
        {type: 'text', text: 'caption'},
    ]);
    assert.deepEqual(converted[1].content, [
        {type: 'tool_result', tool_use_id: 'one', content: [
            {type: 'image', source: {type: 'base64', media_type: image.mediaType, data: image.base64}},
            {type: 'text', text: 'look'},
        ]},
        {type: 'tool_result', tool_use_id: 'two', content: 'next'},
    ]);
});

test('OpenAI sends data URLs in user parts and follows text tool results with image parts', () => {
    const provider = new OpenAIProvider('fixture') as unknown as {
        convertMessages(system: string, messages: ProviderMessage[]): OpenAI.ChatCompletionMessageParam[];
    };
    const parts = [{type: 'image_url', image_url: {url: `data:image/png;base64,${image.base64}`}}];
    assert.deepEqual(provider.convertMessages('', [
        {role: 'user', content: 'caption', images: [image]},
        {role: 'tool_result', toolCallId: 'one', content: 'look', images: [image]},
    ]), [
        {role: 'user', content: [...parts, {type: 'text', text: 'caption'}]},
        {role: 'tool', tool_call_id: 'one', content: 'look'},
        {role: 'user', content: parts},
    ]);
});

test('OpenAI puts all tool results before the images from their consecutive run', () => {
    const provider = new OpenAIProvider('fixture') as unknown as {
        convertMessages(system: string, messages: ProviderMessage[]): OpenAI.ChatCompletionMessageParam[];
    };
    const assistant: ProviderMessage = {role: 'assistant', content: '', toolCalls: [
        {id: 'photo', name: 'AnalyzeImage', arguments: '{}'},
        {id: 'clock', name: 'get_current_time', arguments: '{}'},
    ]};
    const converted = provider.convertMessages('', [
        assistant,
        {role: 'tool_result', toolCallId: 'photo', content: 'look', images: [image]},
        {role: 'tool_result', toolCallId: 'clock', content: 'time'},
    ]);
    assert.deepEqual(converted.map(m => m.role), ['assistant', 'tool', 'tool', 'user']);
    assert.deepEqual(converted.slice(1), [
        {role: 'tool', tool_call_id: 'photo', content: 'look'},
        {role: 'tool', tool_call_id: 'clock', content: 'time'},
        {role: 'user', content: [{type: 'image_url', image_url: {url: `data:image/png;base64,${image.base64}`}}]},
    ]);

    const multiple = provider.convertMessages('', [
        assistant,
        {role: 'tool_result', toolCallId: 'photo', content: 'look', images: [image]},
        {role: 'tool_result', toolCallId: 'clock', content: 'time', images: [secondImage]},
        {role: 'assistant', content: 'answer'},
    ]);
    assert.deepEqual(multiple.map(m => m.role), ['assistant', 'tool', 'tool', 'user', 'assistant']);
    assert.deepEqual(multiple[3].content, [
        {type: 'image_url', image_url: {url: `data:image/png;base64,${image.base64}`}},
        {type: 'image_url', image_url: {url: `data:image/webp;base64,${secondImage.base64}`}},
    ]);
});

test('turn images expire at 15 minutes without reads extending their lifetime', () => {
    let now = 0;
    const store = new TurnImageStore(() => now);
    store.set(1, 10, image);
    now = 15 * 60 * 1000 - 1;
    assert.deepEqual(store.get(1, 10), [image]);
    now++;
    assert.equal(store.get(1, 10), undefined);
});

test('turn images keep four per user and drop the oldest, with users and rows isolated', () => {
    const store = new TurnImageStore();
    for (let row = 1; row <= 5; row++) store.set(1, row, image);
    store.set(2, 1, secondImage);
    assert.equal(store.get(1, 1), undefined);
    for (let row = 2; row <= 5; row++) assert.deepEqual(store.get(1, row), [image]);
    assert.deepEqual(store.get(2, 1), [secondImage]);
    assert.equal(store.get(2, 2), undefined);
});

test('only unanswered user rows carry images, and the tool loop reuses its base messages', async () => {
    const userId = await newUser();
    const answeredRow = await photoRow(userId);
    await AIService.streamAIResponse({...replyOptions, userId,
        provider: scriptedProvider([textTurn('previous answer')]).provider, bot: fakeBot().bot});
    assert.equal(turnImages.get(userId, answeredRow), undefined);
    await photoRow(userId);
    await photoRow(userId, secondImage);
    const {provider, requests} = scriptedProvider([toolTurn('get_current_time'), textTurn('answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider, bot: fakeBot().bot});
    const first = requests[0].messages;
    assert.equal(first[0].role, 'user');
    assert.equal('images' in first[0] ? first[0].images : undefined, undefined);
    assert.deepEqual(first.slice(2).map(m => m.role === 'user' ? m.images : undefined), [[image], [secondImage]]);
    assert.deepEqual(requests[1].messages.slice(0, first.length), first);

    const next = scriptedProvider([textTurn('later')]);
    await AIService.streamAIResponse({...replyOptions, userId, userMessage: 'later', provider: next.provider, bot: fakeBot().bot});
    assert.ok(next.requests[0].messages.every(m => !('images' in m) || !m.images));
});

test('a photo survives an abort after a tool writes partial assistant history, then clears after its reply', async t => {
    const userId = await newUser();
    const rowId = await photoRow(userId);
    const controller = new AbortController();
    t.mock.method(tools.get_current_time, 'execute', async () => {
        controller.abort();
        return {time: 'fixture'};
    });
    const cancelled = scriptedProvider([toolTurn('get_current_time')]);
    const result = await AIService.streamAIResponse({...replyOptions, userId, provider: cancelled.provider,
        bot: fakeBot().bot, signal: controller.signal});
    assert.equal(result.emptyReason, 'aborted');
    const rows = await getMessageHistoryWithIds(userId);
    assert.equal(rows.at(-1)?.role, 'assistant');
    assert.match(rows.at(-1)!.content, /\[Tool: get_current_time\]/);
    assert.deepEqual(turnImages.get(userId, rowId), [image]);

    await addMessageToHistory(userId, 'user', 'and this caption');
    const retry = scriptedProvider([textTurn('photo answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider: retry.provider, bot: fakeBot().bot});
    assert.deepEqual(retry.requests[0].messages.filter(m => m.role === 'user' && m.images).map(m => m.images), [[image]]);
    assert.equal(turnImages.get(userId, rowId), undefined);

    const later = scriptedProvider([textTurn('later answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, userMessage: 'later', provider: later.provider, bot: fakeBot().bot});
    assert.ok(later.requests[0].messages.every(m => !('images' in m) || !m.images));
});

test('a thinking-only end_turn keeps the photo for the next request', async () => {
    const userId = await newUser();
    const rowId = await photoRow(userId);
    const thinking = scriptedProvider([[
        {type: 'thinking', content: 'Inspecting the photo'},
        ...silentTurn(),
    ]]);
    const {bot, sent} = fakeBot();
    const result = await AIService.streamAIResponse({...replyOptions, userId, provider: thinking.provider, bot});
    assert.equal(sent.length, 1);
    assert.equal(result.message, sent[0]);
    assert.deepEqual((await getMessageHistoryWithIds(userId)).map(row => row.role), ['user']);
    assert.deepEqual(turnImages.get(userId, rowId), [image]);

    const retry = scriptedProvider([textTurn('photo answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider: retry.provider, bot: fakeBot().bot});
    assert.deepEqual(retry.requests[0].messages.filter(m => m.role === 'user' && m.images).map(m => m.images), [[image]]);
    assert.equal(turnImages.get(userId, rowId), undefined);
});

test('tool records and hidden text do not answer a photo without visible model text', async () => {
    const userId = await newUser();
    const rowId = await photoRow(userId);
    const reply = scriptedProvider([
        toolTurn('get_current_time'), toolTurn('get_current_time'),
        textTurn('<thinking>Inspecting the photo</thinking>'),
    ]);
    const {bot, sent} = fakeBot();
    await AIService.streamAIResponse({...replyOptions, userId, provider: reply.provider, bot});
    assert.equal(reply.requests.length, 3);
    assert.deepEqual(sent, ['ок 🐺']);
    assert.deepEqual(turnImages.get(userId, rowId), [image]);

    const retry = scriptedProvider([toolTurn('get_current_time'), toolTurn('get_current_time'), textTurn('photo answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider: retry.provider, bot: fakeBot().bot});
    assert.deepEqual(retry.requests[0].messages.filter(m => m.role === 'user' && m.images).map(m => m.images), [[image]]);
    assert.equal(turnImages.get(userId, rowId), undefined);
});

test('a tool turn followed by a recursive 401 sends one error and keeps the photo', async () => {
    const userId = await newUser();
    const rowId = await photoRow(userId);
    const reply = scriptedProvider([
        toolTurn('get_current_time'),
        () => { throw Object.assign(new Error('fixture authentication failure'), {status: 401}); },
    ]);
    const {bot, sent} = fakeBot();
    let deliveries = 0;
    const result = await AIService.streamAIResponse({...replyOptions, userId, provider: reply.provider, bot,
        onTextDelivered: () => { deliveries++; }});
    const {PROVIDER_DOWN_REPLY} = await import('../providerHealth.ts');
    assert.equal(reply.requests.length, 2);
    assert.deepEqual(sent, [PROVIDER_DOWN_REPLY]);
    assert.equal(deliveries, 1);
    assert.equal(result.message, '');
    assert.ok(result.rawResponse.endsWith(PROVIDER_DOWN_REPLY));
    assert.equal(result.providerError, 'auth');
    assert.deepEqual(turnImages.get(userId, rowId), [image]);

    const retry = scriptedProvider([textTurn('photo answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider: retry.provider, bot: fakeBot().bot});
    assert.deepEqual(retry.requests[0].messages.filter(m => m.role === 'user' && m.images).map(m => m.images), [[image]]);
    assert.equal(turnImages.get(userId, rowId), undefined);
});

test('a proactive message does not answer a pending photo', async () => {
    const userId = await newUser();
    const rowId = await photoRow(userId);
    const ping = scriptedProvider([textTurn('scheduled ping')]);
    await AIService.streamAIResponse({...replyOptions, userId, proactive: true,
        userMessage: '<system>Scheduled ping</system>', provider: ping.provider, bot: fakeBot().bot});
    assert.deepEqual(turnImages.get(userId, rowId), [image]);
    const reply = scriptedProvider([textTurn('photo answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider: reply.provider, bot: fakeBot().bot});
    assert.deepEqual(reply.requests[0].messages.filter(m => m.role === 'user' && m.images).map(m => m.images), [[image]]);
    assert.equal(turnImages.get(userId, rowId), undefined);
});

test('completing a reply keeps a newer photo that arrived during the reply', async () => {
    const userId = await newUser();
    const rowId = await photoRow(userId);
    let newerRowId = 0;
    const reply = scriptedProvider([textTurn('first photo answer')]);
    const bot = new Proxy(fakeBot().bot, {
        get: (target, method) => method === 'sendMessage'
            ? async (...args: Parameters<TelegramBot['sendMessage']>) => {
                newerRowId = await photoRow(userId, secondImage);
                return target.sendMessage(...args);
            }
            : Reflect.get(target, method),
    });
    await AIService.streamAIResponse({...replyOptions, userId, provider: reply.provider, bot});
    assert.equal(turnImages.get(userId, rowId), undefined);
    assert.deepEqual(turnImages.get(userId, newerRowId), [secondImage]);
    const next = scriptedProvider([textTurn('second photo answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider: next.provider, bot: fakeBot().bot});
    assert.deepEqual(next.requests[0].messages.filter(m => m.role === 'user' && m.images).map(m => m.images), [[secondImage]]);
});

test('a cancelled photo turn keeps its image for the next burst attempt', async () => {
    const userId = await newUser();
    await photoRow(userId);
    const controller = new AbortController();
    const cancelled = scriptedProvider([() => { controller.abort(); return textTurn('discarded'); }]);
    const result = await AIService.streamAIResponse({...replyOptions, userId, provider: cancelled.provider,
        bot: fakeBot().bot, signal: controller.signal});
    assert.equal(result.emptyReason, 'aborted');
    await addMessageToHistory(userId, 'user', 'and this caption');
    const retry = scriptedProvider([textTurn('answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider: retry.provider, bot: fakeBot().bot});
    assert.deepEqual(retry.requests[0].messages[0], cancelled.requests[0].messages[0]);
    assert.deepEqual((retry.requests[0].messages[0] as Extract<ProviderMessage, {role: 'user'}>).images, [image]);
});

async function photoFixture(failVision = false) {
    const source = await sharp({create: {width: 2000, height: 1000, channels: 3, background: 'red'}}).png().toBuffer();
    const downloaded: string[] = [];
    let visionCalls = 0;
    const parser = initializeMediaParser({
        bot: {getFileStream: (fileId: string) => {
            downloaded.push(fileId);
            if (fileId === 'expired') return Readable.from((async function* () { throw new Error('old file id'); })());
            return Readable.from([source]);
        }} as unknown as TelegramBot,
        openaiWhisper: null,
        anthropic: {chat: {completions: {create: async () => {
            visionCalls++;
            if (failVision) throw new Error('fixture vision unavailable');
            return {choices: [{message: {content: 'A red photo'}}]};
        }}}} as unknown as OpenAI,
        visionModel: 'fixture',
    });
    return {parser, downloaded, visionCalls: () => visionCalls};
}

test('a parsed photo reaches the chat provider, stays in history as text, and fits image limits', async () => {
    const userId = await newUser();
    const {parser, visionCalls} = await photoFixture();
    const parsed = await parser.parsePhoto([{file_id: 'photo', file_unique_id: 'unique', width: 2000, height: 1000}], 'caption', userId);
    assert.ok(parsed.image);
    const bytes = Buffer.from(parsed.image.base64, 'base64');
    const metadata = await sharp(bytes).metadata();
    assert.equal(metadata.format, 'jpeg');
    assert.equal(metadata.width, 1568);
    assert.equal(metadata.height, 784);
    assert.ok(bytes.length <= 5 * 1024 * 1024);
    assert.equal(visionCalls(), 1);
    const content = parser.formatForAI(parsed);
    assert.match(content, /authority.*description may be wrong/);
    assert.match(content, /Memory/);
    const rowId = await addMessageToHistory(userId, 'user', content);
    turnImages.set(userId, rowId, parsed.image);
    const {provider, requests} = scriptedProvider([textTurn('answer')]);
    await AIService.streamAIResponse({...replyOptions, userId, provider, bot: fakeBot().bot});
    assert.deepEqual((requests[0].messages[0] as Extract<ProviderMessage, {role: 'user'}>).images, [parsed.image]);
    const rows = await getMessageHistoryWithIds(userId);
    assert.ok(rows.some(row => row.content.includes('A red photo')));
    assert.ok(rows.every(row => !row.content.includes(parsed.image!.base64) && !row.content.includes('data:image/')));
});

test('a failed vision description still returns the downloaded photo', async () => {
    const {parser} = await photoFixture(true);
    const parsed = await parser.parsePhoto([{file_id: 'photo', file_unique_id: 'unique', width: 2000, height: 1000}], undefined, await newUser());
    assert.ok(parsed.error);
    assert.ok(parsed.image);
    assert.equal(parsed.metadata?.fileId, 'photo');
});

test('AnalyzeImage downloads the stored file ID and returns native tool images without another vision call', async () => {
    const userId = await newUser();
    const fixture = await photoFixture();
    await addImageToCache(userId, 'stored-photo', 'caption', 'description');
    const direct = await AnalyzeImage.execute({userId, prompt: 'Read text'});
    assert.equal(direct.success, true);
    assert.equal(direct.images[0].mediaType, 'image/jpeg');
    const {provider, requests} = scriptedProvider([toolTurn('AnalyzeImage', {prompt: 'Read text'}), textTurn('answer')]);
    await addMessageToHistory(userId, 'user', 'look again');
    await AIService.streamAIResponse({...replyOptions, userId, provider, bot: fakeBot().bot});
    const result = requests[1].messages.find(m => m.role === 'tool_result');
    assert.ok(result?.role === 'tool_result');
    assert.deepEqual(result.images, direct.images);
    assert.ok(!result.content.includes(direct.images[0].base64));
    assert.ok((await getMessageHistoryWithIds(userId)).every(row => !row.content.includes(direct.images[0].base64)));
    assert.deepEqual(fixture.downloaded, ['stored-photo', 'stored-photo']);
    assert.equal(fixture.visionCalls(), 0);
});

test('AnalyzeImage returns a short error when the stored file can no longer be downloaded', async () => {
    const userId = await newUser();
    await photoFixture();
    await addImageToCache(userId, 'expired');
    const result = await AnalyzeImage.execute({userId, prompt: 'Look'});
    assert.equal(result.success, false);
    assert.equal(result.images, undefined);
    assert.equal(result.message, 'Could not download this photo. Ask the user to send it again.');
});
