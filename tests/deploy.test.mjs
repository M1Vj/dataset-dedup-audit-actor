import assert from 'node:assert/strict';
import test from 'node:test';
import { deploy } from '../scripts/deploy.mjs';

const env = {
    APIFY_TOKEN: 'mock', APIFY_ACTOR_SLUG: 'm1vj~dataset-dedup-audit',
    APIFY_ACTOR_VERSION: '1.0', GITHUB_SHA: 'a'.repeat(40),
};
const good = { status: 'SUCCEEDED', id: 'build1', gitCommitId: env.GITHUB_SHA, imageDigest: 'digest' };
const tagged = { taggedBuilds: { latest: { buildId: good.id } } };
const instant = async () => {};

function mockApi(...responses) {
    const calls = [];
    const request = async (url, options) => {
        calls.push({ url, method: options.method, body: options.body });
        const data = responses.shift();
        return { ok: Boolean(data), status: data ? 200 : 503, json: async () => ({ data }) };
    };
    return { calls, request };
}

test('missing deployment secret skips without a request', async () => {
    const api = mockApi();
    assert.equal(await deploy({}, api.request, instant), 'skipped');
    assert.deepEqual(api.calls, []);
});

test('only a successful staging build of the requested commit is promoted', async () => {
    const api = mockApi({ id: good.id, status: 'RUNNING' }, good, tagged);
    assert.equal(await deploy(env, api.request, instant), 'promoted build1 at ' + env.GITHUB_SHA);
    assert.deepEqual(api.calls.map(call => call.method), ['POST', 'GET', 'PUT']);
    assert.match(api.calls[0].url, /m1vj~dataset-dedup-audit\/builds\?version=1\.0&tag=staging&/);
    assert.match(api.calls[1].url, /actor-builds\/build1$/);
    assert.deepEqual(JSON.parse(api.calls[2].body), tagged);
});

for (const [name, result] of [
    ['wrong commit', { ...good, gitCommitId: 'b'.repeat(40) }],
    ['empty digest', { ...good, imageDigest: '' }],
    ['changed build ID', { ...good, id: 'build2' }],
    ['failed staging', { ...good, status: 'FAILED' }],
    ['missing build', null],
]) {
    test(name + ' prevents promotion', async () => {
        const api = mockApi({ id: good.id, status: 'READY' }, result);
        await assert.rejects(deploy(env, api.request, instant));
        assert.deepEqual(api.calls.map(call => call.method), ['POST', 'GET']);
    });
}

test('staging poll has a finite deadline and no automatic promotion retry', async () => {
    const busy = { id: good.id, status: 'RUNNING' };
    const api = mockApi(...Array(37).fill(busy));
    await assert.rejects(deploy(env, api.request, instant), /verification failed/);
    assert.equal(api.calls.length, 37);
    assert.ok(!api.calls.some(call => call.method === 'PUT'));
    const ambiguous = mockApi(good, {});
    await assert.rejects(deploy(env, ambiguous.request, instant), /unconfirmed/);
    assert.equal(ambiguous.calls.filter(call => call.method === 'PUT').length, 1);
});
