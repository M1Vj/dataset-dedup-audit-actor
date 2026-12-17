import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertConservation, prepareBatch, sha256 } from '../src/core.mjs';
import { EVENT, PRICE_USD, runBatch } from '../src/billing.mjs';

const read = name => readFileSync(new URL('../.actor/' + name, import.meta.url), 'utf8');
const input = {
    mode: 'deduplicate', rightsConfirmed: true, previewOnly: false,
    rows: [{ sku: 'A', price: 15 }, { sku: 'B', price: 12 }, { sku: 'A', price: 18 }],
    keyFields: ['sku'], keep: 'last', textMatch: 'exact',
};

function mockActor(options = {}) {
    const store = options.store ?? new Map();
    const dataset = [];
    const calls = [];
    const trace = [];
    let budgetChecks = 0;
    let reads = 0;
    const pricing = options.pricing ?? { isPayPerEvent: true, perEventPrices: { [EVENT]: PRICE_USD } };
    const actor = {
        store, dataset, calls, trace,
        isAtHome: () => options.atHome ?? true,
        getChargingManager: () => ({
            getPricingInfo: () => pricing,
            calculateMaxEventChargeCountWithinLimit: name => {
                trace.push('budget:' + name);
                return (options.budget ?? [1, 1])[budgetChecks++];
            },
        }),
        getValue: async key => {
            if (options.fault === 'read') throw new Error('private-source');
            if (key === 'OUTPUT' && options.fault === 'receipt') return {};
            return structuredClone(store.get(key) ?? null);
        },
        setValue: async (key, value) => {
            const step = key === 'OUTPUT' ? 'OUTPUT' : value.state;
            trace.push(step);
            if (options.fault === step) throw new Error('private-source');
            store.set(key, structuredClone(value));
        },
        pushData: async rows => {
            trace.push('push');
            dataset.push(...structuredClone(rows));
            if (options.fault === 'push') throw new Error('private-source');
            if (options.fault === 'incomplete') dataset.pop();
            if (options.fault === 'duplicate') dataset.push(dataset[0]);
            if (options.fault === 'index') dataset[1].duplicateIndexes = [1];
            if (options.fault === 'cell') dataset[0].keptRow.price = 999;
        },
        openDataset: async () => ({
            getData: async ({ offset, limit }) => {
                trace.push('read:' + offset);
                if (++reads <= options.lag) return { total: 0, items: [] };
                const items = options.fault === 'empty' ? [] : dataset.slice(offset, offset + Math.min(limit, 1));
                return { total: dataset.length, items };
            },
        }),
        charge: async event => {
            calls.push(event);
            trace.push('charge');
            if (options.fault === 'timeout') throw new Error('private-source');
            return options.ack ?? { chargedCount: 1 };
        },
    };
    return actor;
}

test('A, B, A with last keeps 1 and 2, assigns 0 to 2 and reconciles before one charge', async () => {
    const { rows, summary } = prepareBatch(input);
    assert.deepEqual(rows.map(row => row.keptIndex), [1, 2]);
    assert.deepEqual(rows[0].duplicateIndexes, []);
    assert.deepEqual(rows[1].duplicateIndexes, [0]);
    assert.deepEqual(rows[1].conflictingFields, ['price']);
    assert.deepEqual(rows[1].conflictSummary, [{ field: 'price', disagreeingRows: 1 }]);
    assert.deepEqual(summary, {
        status: 'ok', inputCount: 3, retainedCount: 2, removedCount: 1,
        conflictCount: 1, duplicateGroupCount: 1, billable: true,
        outputSha256: 'ce4dd9d8b20244f4d24aacae8ac15f18833c089742cf38d58bd922f7d8db3ebd',
        deliveryKey: '5297e5feced98adc9fb32a51a39339ac1bdba6e88573097548ecb49a8a6213a1',
    });
    assertConservation(rows, summary);
    const actor = mockActor();
    assert.deepEqual(await runBatch(input, actor, '0.010'), summary);
    assert.deepEqual(actor.dataset, rows);
    assert.deepEqual(actor.store.get('OUTPUT'), summary);
    assert.deepEqual(actor.trace, [
        'budget:' + EVENT, 'writing', 'push', 'read:0', 'read:1', 'OUTPUT',
        'pending', 'budget:' + EVENT, 'charge', 'charged',
    ]);
    assert.deepEqual(actor.calls, [{ eventName: 'dedup-batch-delivered', count: 1, idempotencyKey: summary.deliveryKey }]);
});

test('first retains 0 and 1, with duplicate 2 linked to index 0', () => {
    const { rows } = prepareBatch({ ...input, keep: undefined });
    assert.deepEqual(rows.map(row => row.keptIndex), [0, 1]);
    assert.deepEqual(rows[0].duplicateIndexes, [2]);
    assert.equal(rows[0].keepRule, 'first');
    assert.equal(rows[0].keptRow.price, 15);
});

test('typed keys distinguish strings, numbers, booleans and delimiter-containing tuples', () => {
    const rows = ['100', 100, 'true', true, false, 0, '0'].map(sku => ({ sku }));
    const batch = prepareBatch({ ...input, rows });
    assert.equal(batch.rows.length, rows.length);
    assert.equal(new Set(batch.rows.map(row => row.groupId)).size, rows.length);
    const composite = prepareBatch({
        ...input, keyFields: ['x', 'y'],
        rows: [{ x: 'a|b', y: 'c' }, { x: 'a', y: 'b|c' }, { x: 'a|b', y: 'c' }],
    });
    assert.deepEqual(composite.rows.map(row => row.duplicateIndexes), [[], [0]]);
});

test('ASCII folding is opt-in and keeps original values and raw disagreements', () => {
    const rows = [{ sku: '  Sku-1 ' }, { sku: 'sku-1' }, { sku: 'Ä' }, { sku: 'ä' }];
    assert.equal(prepareBatch({ ...input, rows }).rows.length, 4);
    const batch = prepareBatch({ ...input, rows, keep: 'first', textMatch: 'trim_ascii_lower' });
    assert.equal(batch.rows.length, 3);
    assert.equal(batch.rows[0].keptRow.sku, '  Sku-1 ');
    assert.deepEqual(batch.rows[0].conflictingFields, ['sku']);
    assert.deepEqual(batch.rows[0].duplicateIndexes, [1]);
});

test('conflicts count each disagreement against the chosen row, distinguishing null and missing', () => {
    const rows = [
        { sku: 'A', z: 1, extra: null }, { sku: 'B' }, { sku: 'A', a: null, z: 2 },
        { sku: 'A', z: 1, a: null }, { sku: 'B' },
    ];
    const batch = prepareBatch({ ...input, rows });
    assert.equal(batch.summary.conflictCount, 3);
    assert.equal(batch.summary.duplicateGroupCount, 2);
    assert.deepEqual(batch.rows[0].duplicateIndexes, [0, 2]);
    assert.deepEqual(batch.rows[0].conflictingFields, ['a', 'extra', 'z']);
    assert.deepEqual(batch.rows[0].conflictSummary.map(item => item.disagreeingRows), [1, 1, 1]);
    assert.deepEqual(batch.rows[1].conflictingFields, []);
});

test('hashes ignore property insertion order, preserve key-field order and bind all delivery options', () => {
    const { summary } = prepareBatch(input);
    const rows = input.rows.map(({ sku, price }) => ({ price, sku }));
    assert.deepEqual(prepareBatch({ ...input, rows }).summary, summary);
    const variants = [
        {}, { keyFields: ['sku', 'price'] }, { keyFields: ['price', 'sku'] },
        { keep: 'first' }, { textMatch: 'trim_ascii_lower' }, { mode: 'synthetic_demo' },
        { rows: [...rows].reverse() },
    ];
    const keys = variants.map(delta => prepareBatch({ ...input, ...delta }).summary.deliveryKey);
    assert.equal(new Set(keys).size, variants.length);
    assert.equal(prepareBatch({ ...input, previewOnly: true }).summary.deliveryKey, summary.deliveryKey);
});

test('only own key fields count, including columns named __proto__', () => {
    const rows = JSON.parse('[{"__proto__":"A"},{"__proto__":"A"}]');
    assert.equal(prepareBatch({ ...input, rows, keyFields: ['__proto__'] }).summary.removedCount, 1);
    assert.equal(prepareBatch({ ...input, rows, keyFields: ['toString'] }).summary.status, 'error');
});

test('exactly 5,000 rows and five ordered fields are accepted and conserved', () => {
    const rows = Array.from({ length: 5000 }, (_, index) => ({ a: index % 97, b: 0, c: false, d: 1, e: 'x' }));
    const batch = prepareBatch({ ...input, keyFields: ['a', 'b', 'c', 'd', 'e'], rows });
    assert.equal(batch.summary.removedCount, 4903);
    assertConservation(batch.rows, batch.summary);
    const indexes = batch.rows.flatMap(row => [row.keptIndex, ...row.duplicateIndexes]).sort((a, b) => a - b);
    assert.deepEqual(indexes, rows.map((_, i) => i));
});

test('exact 2 MiB UTF-8 boundary is accepted and one byte over is rejected before delivery', async () => {
    const rows = [{ sku: 'A', note: 'é' }, { sku: 'A' }];
    rows[0].note += 'x'.repeat(2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(rows)));
    assert.equal(prepareBatch({ ...input, rows }).summary.status, 'ok');
    rows[0].note += 'x';
    const actor = mockActor();
    const result = await runBatch({ ...input, rows }, actor);
    assert.equal(result.error.code, 'ROWS_TOO_LARGE');
    assert.equal(result.billable, false);
    assert.equal(actor.calls.length, 0);
    assert.equal(actor.dataset.length, 0);
});

test('conservation rejects missing, repeated, non-integral and out-of-range indexes and count drift', () => {
    const { rows, summary } = prepareBatch(input);
    for (const invalid of [[1], [3], [-1], [0.1], []]) {
        const copy = structuredClone(rows);
        copy[1].duplicateIndexes = invalid;
        copy[1].duplicateCount = invalid.length;
        assert.throws(() => assertConservation(copy, summary), /INDEX_CONSERVATION/);
    }
    assert.throws(() => assertConservation(rows, { ...summary, removedCount: 0 }), /INDEX_CONSERVATION/);
    assert.throws(() => assertConservation([{ ...rows[0], duplicateCount: 1 }, rows[1]], summary));
});

for (const [label, data, status, delivered] of [
    ['one-click demo', {}, 'preview', 0],
    ['full demo ignores supplied data', { mode: 'synthetic_demo', rows: [null], previewOnly: false }, 'ok', 2],
    ['default preview', { ...input, previewOnly: undefined }, 'preview', 0],
    ['explicit preview', { ...input, previewOnly: true }, 'preview', 0],
    ['no duplicates', { ...input, rows: input.rows.slice(0, 2) }, 'ok', 2],
]) {
    test(label + ' is free and respects dataset visibility', async () => {
        const actor = mockActor({ atHome: false });
        const result = await runBatch(data, actor, '0');
        assert.equal(result.status, status);
        assert.equal(result.billable, false);
        assert.equal(result.removedCount, label === 'no duplicates' ? 0 : 1);
        if (label === 'one-click demo') {
            assert.deepEqual(result.sampleAudit, { keptIndex: 0, duplicateIndexes: [2], conflictingFields: ['price'] });
        } else {
            assert.ok(!Object.hasOwn(result, 'sampleAudit'));
        }
        assert.equal(actor.calls.length, 0);
        assert.equal(actor.dataset.length, delivered);
        assert.equal(result.outputSha256, sha256(actor.dataset));
        assert.deepEqual(actor.store.get('OUTPUT'), result);
    });
}

for (const [label, delta, code] of [
    ['missing rights', { rightsConfirmed: undefined }, 'RIGHTS_REQUIRED'],
    ['false rights', { rightsConfirmed: false, previewOnly: true }, 'RIGHTS_REQUIRED'],
    ['string rights', { rightsConfirmed: 'true' }, 'RIGHTS_REQUIRED'],
    ['invalid mode', { mode: 'other' }, 'MODE'],
    ['invalid preview', { previewOnly: 'false' }, 'PREVIEW_ONLY'],
    ['invalid keep', { keep: null }, 'KEEP'],
    ['invalid matching', { textMatch: 'fold' }, 'TEXT_MATCH'],
    ['missing rows', { rows: undefined }, 'ROW_COUNT'],
    ['one row', { rows: [{ sku: 1 }] }, 'ROW_COUNT'],
    ['5,001 rows', { rows: Array(5001).fill({ sku: 1 }) }, 'ROW_COUNT'],
    ['array row', { rows: [{ sku: 1 }, []] }, 'ROW_OBJECT'],
    ['null row', { rows: [{ sku: 1 }, null] }, 'ROW_OBJECT'],
    ['absent fields', { keyFields: undefined }, 'KEY_FIELDS'],
    ['empty field list', { keyFields: [] }, 'KEY_FIELDS'],
    ['duplicate fields', { keyFields: ['sku', 'sku'] }, 'KEY_FIELDS'],
    ['blank field name', { keyFields: [' '] }, 'KEY_FIELDS'],
    ['too many fields', { keyFields: ['a', 'b', 'c', 'd', 'e', 'f'] }, 'KEY_FIELDS'],
    ['missing key', { rows: [{ sku: 1 }, {}] }, 'KEY_COMPONENT'],
    ['null key', { rows: [{ sku: 1 }, { sku: null }] }, 'KEY_COMPONENT'],
    ['undefined key', { rows: [{ sku: 1 }, { sku: undefined }] }, 'KEY_COMPONENT'],
    ['blank key', { rows: [{ sku: 1 }, { sku: ' \t\n' }] }, 'KEY_COMPONENT'],
    ['nested object', { rows: [{ sku: 1 }, { sku: 1, x: {} }] }, 'NON_SCALAR'],
    ['nested array', { rows: [{ sku: 1 }, { sku: 1, x: [] }] }, 'NON_SCALAR'],
    ['non-finite number', { rows: [{ sku: 1 }, { sku: 1, x: Infinity }] }, 'NON_SCALAR'],
]) {
    test('reject ' + label + ' without charging or writing dataset rows', async () => {
        const actor = mockActor();
        const receipt = await runBatch({ ...input, ...delta }, actor);
        assert.equal(receipt.status, 'error');
        assert.equal(receipt.error.code, code);
        assert.equal(receipt.billable, false);
        assert.equal(actor.calls.length, 0);
        assert.equal(actor.dataset.length, 0);
        assert.deepEqual(actor.store.get('OUTPUT'), receipt);
    });
}

test('preview reports row and key positions without field names or values', async () => {
    const actor = mockActor();
    const data = { ...input, previewOnly: true, keyFields: ['sku', 'private-column'],
        rows: [{ sku: 'A', 'private-column': 0 }, { sku: 'private-value' }] };
    const receipt = await runBatch(data, actor);
    assert.deepEqual(receipt.error, { code: 'KEY_COMPONENT', rowIndex: 1, keyIndex: 1 });
    assert.doesNotMatch(JSON.stringify(receipt), /private/);
    assert.equal(actor.calls.length, 0);
});

for (const fault of ['read', 'writing', 'push', 'incomplete', 'duplicate', 'empty', 'index', 'cell', 'OUTPUT', 'receipt', 'pending']) {
    test('no charge on failed or corrupt delivery at ' + fault, async () => {
        const actor = mockActor({ fault });
        const result = await runBatch(input, actor, undefined, { verifyRetryDelayMs: 0 });
        assert.equal(result.status, 'error');
        assert.equal(result.billable, false);
        if (['push', 'incomplete', 'duplicate', 'empty', 'index', 'cell'].includes(fault)) {
            assert.equal(result.outputSha256, null);
        }
        assert.equal(actor.calls.length, 0);
        assert.doesNotMatch(JSON.stringify(result), /private-source/);
    });
}

for (const [name, options, cap] of [
    ['exhausted budget', { budget: [0] }], ['unknown budget', { budget: [] }],
    ['local runtime', { atHome: false }], ['invalid cap', {}, 'bogus'], ['small cap', {}, '0.009'],
    ['no PPE', { pricing: { isPayPerEvent: false } }],
    ['missing event', { pricing: { isPayPerEvent: true, perEventPrices: {} } }],
    ['inherited event', { pricing: { isPayPerEvent: true, perEventPrices: Object.create({ [EVENT]: 0.01 }) } }],
    ['automatic row fee', { pricing: { isPayPerEvent: true,
        perEventPrices: { [EVENT]: 0.01, 'apify-default-dataset-item': 0.0005 } } }],
]) {
    test(name + ' fails before dataset writes or charges', async () => {
        const actor = mockActor(options);
        const result = await runBatch(input, actor, cap);
        assert.equal(result.billable, false);
        assert.equal(result.error.code, 'BUDGET_OR_PRICING');
        assert.equal(result.outputSha256, null);
        assert.equal(actor.dataset.length, 0);
        assert.equal(actor.calls.length, 0);
    });
}

for (const [label, perEventPrices, cap] of [
    ['default start fee', { [EVENT]: 0.01, 'apify-actor-start': 0.00005 }, '0.02'],
    ['tiered event', { [EVENT]: 0 }, '0.009'],
]) {
    test(label + ' permits one verified batch charge within the SDK budget', async () => {
        const actor = mockActor({ pricing: { isPayPerEvent: true, perEventPrices } });
        assert.equal((await runBatch(input, actor, cap)).status, 'ok');
        assert.deepEqual(actor.calls.map(c => [c.eventName, c.count]), [[EVENT, 1]]);
    });
}

test('an automatic row fee also blocks free dataset exports', async () => {
    for (const data of [{ mode: 'synthetic_demo', previewOnly: false }, { ...input, rows: input.rows.slice(0, 2) }]) {
        const actor = mockActor({ pricing: { isPayPerEvent: true, perEventPrices: { 'apify-default-dataset-item': 0.0005 } } });
        assert.equal((await runBatch(data, actor)).error.code, 'BUDGET_OR_PRICING');
        assert.equal(actor.dataset.length + actor.calls.length, 0);
    }
});

for (const lag of [1, 3]) {
    test('dataset lag for ' + lag + ' reads retries only verification, at most three times', async () => {
        const actor = mockActor({ lag });
        const result = await runBatch(input, actor, undefined, { verifyRetryDelayMs: 0 });
        assert.equal(result.status, lag === 1 ? 'ok' : 'error');
        assert.equal(actor.trace.filter(s => s === 'read:0').length, lag === 1 ? 2 : 3);
        assert.equal(actor.trace.filter(s => s === 'push').length, 1);
        assert.equal(actor.calls.length, lag === 1 ? 1 : 0);
    });
}

test('budget disappearing after delivery still prevents charging', async () => {
    const actor = mockActor({ budget: [1, 0] });
    const result = await runBatch(input, actor);
    assert.equal(result.billable, false);
    assert.equal(actor.store.get('OUTPUT').billable, false);
    assert.equal(actor.calls.length, 0);
});

test('confirmed retry in the same run neither appends nor charges twice, including after restart', async () => {
    const actor = mockActor();
    const first = await runBatch(input, actor);
    const restart = mockActor({ store: actor.store });
    assert.deepEqual(await runBatch(input, restart), first);
    assert.equal(actor.calls.length, 1);
    assert.equal(restart.calls.length, 0);
    assert.equal(restart.dataset.length, 0);
    assert.equal((await runBatch({ ...input, keep: 'first' }, restart)).error.code, 'DELIVERY_MISMATCH');
    assert.deepEqual(restart.store.get('OUTPUT'), first);
});

test('overlapping calls on one Actor reserve a single delivery', async () => {
    const actor = mockActor();
    const results = await Promise.all([runBatch(input, actor), runBatch(input, actor)]);
    assert.deepEqual(results.map(r => r.status), ['ok', 'error']);
    assert.equal(actor.calls.length, 1);
    assert.equal(actor.dataset.length, 2);
});

test('an unreadable prior marker or receipt cannot overwrite a confirmed delivery', async () => {
    const original = mockActor();
    const receipt = await runBatch(input, original);
    for (const fault of ['read', 'receipt']) {
        const retry = mockActor({ store: original.store, fault });
        const result = await runBatch(input, retry);
        assert.equal(result.status, 'error');
        assert.equal(result.billable, false);
        assert.deepEqual(original.store.get('OUTPUT'), receipt);
        assert.equal(retry.calls.length, 0);
        assert.equal(retry.dataset.length, 0);
    }
});

for (const [name, options, attempts] of [
    ['interrupted append', { fault: 'push' }, 0],
    ['failed marker write', { fault: 'pending' }, 0],
    ['lost acknowledgement', { fault: 'timeout' }, 1],
    ['ambiguous count', { ack: {} }, 1],
    ['refused charge', { ack: { chargedCount: 0 } }, 1],
    ['failed acknowledgement persistence', { fault: 'charged' }, 1],
]) {
    test(name + ' never replays an append or a charge', async () => {
        const actor = mockActor(options);
        const first = await runBatch(input, actor);
        assert.equal(first.billable, false);
        assert.equal(actor.calls.length, attempts);
        const restart = mockActor({ store: actor.store });
        const retry = await runBatch(input, restart);
        assert.equal(retry.error.code, 'UNRESOLVED_DELIVERY');
        assert.equal(retry.billable, false);
        assert.equal(restart.calls.length, 0);
        assert.equal(restart.dataset.length, 0);
    });
}

test('Store README has no forbidden terms and both JSON examples agree with execution', () => {
    const readme = read('README.md');
    assert.doesNotMatch(readme, /worker|workers\.dev|x402|usdc|rapidapi|api[_ ]?key|payto|payment_mode|402|smithery|ghcr/i);
    const examples = [...readme.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    assert.equal(examples.length, 2);
    assert.deepEqual(examples[0], input);
    assert.deepEqual(prepareBatch(examples[0]).rows[1], examples[1]);
});

test('Actor references, defaults, dataset fields, export links and single PPE event match the engine', () => {
    const actor = JSON.parse(read('actor.json'));
    assert.equal(actor.usesStandbyMode, false);
    assert.deepEqual(actor.defaultRunOptions, { timeoutSecs: 300, memoryMbytes: 1024 });
    assert.ok(read(actor.dockerfile).includes('node:22'));
    assert.ok(read(actor.readme).includes(actor.title));
    const schema = JSON.parse(read(actor.input));
    const defaults = Object.fromEntries(Object.entries(schema.properties).filter(([, p]) => 'default' in p)
        .map(([name, p]) => [name, p.default]));
    assert.deepEqual(defaults, { mode: 'synthetic_demo', previewOnly: true, keep: 'first', textMatch: 'exact', rightsConfirmed: false });
    assert.deepEqual(prepareBatch(defaults), prepareBatch({}));
    const dataset = JSON.parse(read(actor.storages.dataset));
    const columns = Object.keys(prepareBatch(input).rows[0]).sort();
    assert.deepEqual(dataset.fields.required.sort(), columns);
    assert.deepEqual(dataset.views.audit.transformation.fields.sort(), columns);
    assert.deepEqual(Object.keys(dataset.views.audit.display.properties).sort(), columns);
    const output = JSON.parse(read(actor.output)).properties;
    assert.match(output.summary.template, /records\/OUTPUT$/);
    assert.match(output.csv.template, /format=csv/);
    assert.match(output.json.template, /format=json/);
    const events = JSON.parse(read('pay_per_event.json'));
    assert.deepEqual(Object.keys(events), [EVENT]);
    assert.equal(events[EVENT].eventPriceUsd, 0.010);
    assert.equal(PRICE_USD, 0.010);
    assert.ok(read(actor.readme).includes('$' + PRICE_USD.toFixed(3) + '/batch'));
});
