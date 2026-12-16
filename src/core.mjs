import { createHash } from 'node:crypto';

const MAX_BYTES = 2 * 1024 * 1024;
const SAMPLE = [
    { sku: 'A', price: 15 },
    { sku: 'B', price: 12 },
    { sku: 'A', price: 18 },
];

const isRecord = value => value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function canonicalJson(value) {
    return JSON.stringify(value, (_, item) => isRecord(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
        : item);
}

export function sha256(value) {
    return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

// Only fixed error codes and zero-based positions leave validation.
export function errorReceipt(code, inputCount = 0, positions = {}) {
    return {
        status: 'error', inputCount, retainedCount: 0, removedCount: 0,
        conflictCount: 0, duplicateGroupCount: 0, outputSha256: null,
        deliveryKey: null, billable: false, error: { code, ...positions },
    };
}

function validateRows(rows, keyFields) {
    if (!Array.isArray(rows) || rows.length < 2 || rows.length > 5000) return { code: 'ROW_COUNT' };
    if (!Array.isArray(keyFields) || keyFields.length < 1 || keyFields.length > 5
        || new Set(keyFields).size !== keyFields.length
        || Array.from(keyFields).some(key => typeof key !== 'string' || !key.trim())) {
        return { code: 'KEY_FIELDS' };
    }

    let bytes = rows.length + 1; // brackets and commas in compact JSON
    for (const [rowIndex, row] of rows.entries()) {
        if (!isRecord(row)) return { code: 'ROW_OBJECT', rowIndex };
        for (const [keyIndex, key] of keyFields.entries()) {
            if (!Object.hasOwn(row, key) || row[key] == null
                || (typeof row[key] === 'string' && !row[key].trim())) {
                return { code: 'KEY_COMPONENT', rowIndex, keyIndex };
            }
        }
        for (const value of Object.values(row)) {
            if (value !== null && typeof value !== 'string' && typeof value !== 'boolean'
                && !Number.isFinite(value)) return { code: 'NON_SCALAR', rowIndex };
        }
        bytes += Buffer.byteLength(JSON.stringify(row), 'utf8');
        if (bytes > MAX_BYTES) return { code: 'ROWS_TOO_LARGE' };
    }
    return null;
}

function typedComponent(value, textMatch) {
    if (typeof value === 'string' && textMatch === 'trim_ascii_lower') {
        value = value.trim().replace(/[A-Z]/g, letter => letter.toLowerCase());
    }
    return [typeof value, value];
}

function conflicts(kept, rows, removed) {
    // Count missing columns as disagreements without scanning every kept column per row.
    const counts = new Map(Object.keys(kept).map(field => [field, removed.length]));
    for (const index of removed) {
        for (const [field, value] of Object.entries(rows[index])) {
            if (!Object.hasOwn(kept, field)) counts.set(field, (counts.get(field) ?? 0) + 1);
            else if (value === kept[field]) counts.set(field, counts.get(field) - 1);
        }
    }
    return [...counts.keys()].filter(field => counts.get(field) > 0).sort()
        .map(field => ({ field, disagreeingRows: counts.get(field) }));
}

export function assertConservation(output, { inputCount, retainedCount, removedCount }) {
    const seen = new Set();
    const fail = () => { throw new Error('INDEX_CONSERVATION'); };
    if (output.length !== retainedCount || inputCount !== retainedCount + removedCount) fail();
    for (const { keptIndex, duplicateIndexes, duplicateCount } of output) {
        if (duplicateCount !== duplicateIndexes.length) fail();
        for (const index of [keptIndex, ...duplicateIndexes]) {
            if (!Number.isInteger(index) || index < 0 || index >= inputCount || seen.has(index)) fail();
            seen.add(index);
        }
    }
    if (seen.size !== inputCount) fail();
}

export function prepareBatch(input = {}) {
    const reject = (code, positions) => ({
        rows: [], summary: errorReceipt(code, Array.isArray(input?.rows) ? input.rows.length : 0, positions),
    });
    if (!isRecord(input)) return reject('INVALID_INPUT');
    const {
        mode = 'synthetic_demo', keep = 'first', textMatch = 'exact', previewOnly = true,
    } = input;
    if (!['synthetic_demo', 'deduplicate'].includes(mode)) return reject('MODE');
    if (!['first', 'last'].includes(keep)) return reject('KEEP');
    if (!['exact', 'trim_ascii_lower'].includes(textMatch)) return reject('TEXT_MATCH');
    if (typeof previewOnly !== 'boolean') return reject('PREVIEW_ONLY');

    const demo = mode === 'synthetic_demo';
    if (!demo && input.rightsConfirmed !== true) return reject('RIGHTS_REQUIRED');
    const rows = demo ? SAMPLE.map(row => ({ ...row })) : input.rows;
    const keyFields = demo ? ['sku'] : input.keyFields;
    const problem = validateRows(rows, keyFields);
    if (problem) {
        const { code, ...positions } = problem;
        return reject(code, positions);
    }

    const groups = new Map();
    for (const [index, row] of rows.entries()) {
        const tuple = keyFields.map(key => typedComponent(row[key], textMatch));
        const key = JSON.stringify(tuple);
        if (!groups.has(key)) groups.set(key, { groupId: sha256(tuple).slice(0, 24), indexes: [] });
        groups.get(key).indexes.push(index);
    }

    const output = [];
    for (const { groupId, indexes } of groups.values()) {
        const keptIndex = keep === 'first' ? indexes[0] : indexes.at(-1);
        const keptRow = rows[keptIndex];
        const duplicateIndexes = indexes.filter(index => index !== keptIndex);
        const conflictSummary = conflicts(keptRow, rows, duplicateIndexes);
        output.push({
            groupId, keptIndex, keptRow, duplicateIndexes, duplicateCount: duplicateIndexes.length,
            conflictingFields: conflictSummary.map(item => item.field), conflictSummary,
            keepRule: keep, textMatch,
        });
    }
    output.sort((a, b) => a.keptIndex - b.keptIndex);

    const delivered = previewOnly ? [] : output;
    const inputSha256 = sha256(rows);
    const removedCount = rows.length - output.length;
    const status = previewOnly ? 'preview' : 'ok';
    const summary = {
        status, inputCount: rows.length, retainedCount: output.length, removedCount,
        conflictCount: output.reduce((sum, row) => sum + row.conflictingFields.length, 0),
        duplicateGroupCount: output.filter(row => row.duplicateCount > 0).length,
        outputSha256: sha256(delivered),
        deliveryKey: sha256([mode, keep, textMatch, keyFields, inputSha256]),
        billable: mode === 'deduplicate' && !previewOnly && status === 'ok' && removedCount > 0,
    };
    if (demo && previewOnly) {
        const { keptIndex, duplicateIndexes, conflictingFields } = output.find(row => row.duplicateCount);
        summary.sampleAudit = { keptIndex, duplicateIndexes, conflictingFields };
    }
    assertConservation(output, summary);
    return { rows: delivered, summary };
}
