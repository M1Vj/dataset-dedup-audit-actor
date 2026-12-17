import { setTimeout as delay } from 'node:timers/promises';
import { assertConservation, errorReceipt, prepareBatch, sha256 } from './core.mjs';

export const EVENT = 'dedup-batch-delivered';
export const PRICE_USD = 0.010;

const hasRowFee = prices => Number(prices?.['apify-default-dataset-item']) > 0;

// The SDK accounts for prior spend. An explicit run cap can only narrow that allowance.
export function canCharge(actor, maxTotalChargeUsd) {
    if (!actor.isAtHome()) return false;
    const manager = actor.getChargingManager();
    const { isPayPerEvent, perEventPrices } = manager.getPricingInfo();
    if (isPayPerEvent !== true || !Object.hasOwn(perEventPrices ?? {}, EVENT) || hasRowFee(perEventPrices)) return false;
    if (maxTotalChargeUsd !== undefined) {
        const cap = Number(maxTotalChargeUsd);
        // Tiered events can report zero here. The SDK resolves the remaining count.
        if (!Number.isFinite(cap) || cap <= 0 || cap < perEventPrices[EVENT]) return false;
    }
    const remaining = manager.calculateMaxEventChargeCountWithinLimit(EVENT);
    return remaining === Infinity || (Number.isSafeInteger(remaining) && remaining >= 1);
}

async function verifyDataset(actor, summary, verifyRetryDelayMs) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await readAndVerify(actor, summary);
        } catch (error) {
            if (attempt === 3) throw error;
            await delay(verifyRetryDelayMs);
        }
    }
}

async function readAndVerify(actor, summary) {
    const dataset = await actor.openDataset();
    const delivered = [];
    while (delivered.length < summary.retainedCount) {
        const { items, total } = await dataset.getData({ offset: delivered.length, limit: 500 });
        if (total !== summary.retainedCount || !Array.isArray(items) || items.length === 0) {
            throw new Error('INCOMPLETE_DATASET');
        }
        delivered.push(...items);
    }
    assertConservation(delivered, summary);
    if (sha256(delivered) !== summary.outputSha256) throw new Error('DATASET_MISMATCH');
}

async function saveReceipt(actor, summary) {
    await actor.setValue('OUTPUT', summary);
    if (sha256(await actor.getValue('OUTPUT')) !== sha256(summary)) throw new Error('RECEIPT_MISMATCH');
    return summary;
}

async function fail(actor, summary, code) {
    const receipt = { ...summary, status: 'error', billable: false, error: { code } };
    try {
        await actor.setValue('OUTPUT', receipt);
    } catch {
        // The entrypoint fails the run with a fixed message if storage is unavailable.
    }
    return receipt;
}

// One writer and one default store per Actor run. Never resume a partial append or
// repeat an uncertain charge. A new, separately requested run has its own store.
const active = new WeakSet();

export async function runBatch(input, actor, maxTotalChargeUsd, { verifyRetryDelayMs = 150 } = {}) {
    if (active.has(actor)) return errorReceipt('IN_PROGRESS');
    active.add(actor);
    let summary = errorReceipt('INVALID_INPUT');
    let chargeAttempted = false;
    let verified = false;
    try {
        const batch = prepareBatch(input);
        summary = batch.summary;
        const { deliveryKey, outputSha256, billable } = summary;
        // A failed lookup cannot establish that the store is empty. Preserve any
        // earlier receipt until its state can be reconciled.
        let previous;
        try {
            previous = await actor.getValue('DELIVERY');
        } catch {
            return errorReceipt('DELIVERY_UNAVAILABLE', summary.inputCount);
        }
        if (previous !== null) {
            if (previous?.deliveryKey !== deliveryKey || previous?.outputSha256 !== outputSha256) {
                return errorReceipt('DELIVERY_MISMATCH');
            }
            if (previous.state === (billable ? 'charged' : 'delivered')) {
                const receipt = await actor.getValue('OUTPUT').catch(() => null);
                if (sha256(receipt) === sha256(summary)) return receipt;
                return errorReceipt('RECEIPT_UNAVAILABLE', summary.inputCount);
            }
            return fail(actor, { ...summary, outputSha256: null }, 'UNRESOLVED_DELIVERY');
        }

        if (batch.rows.length === 0) return await saveReceipt(actor, summary);
        const blocked = billable ? !canCharge(actor, maxTotalChargeUsd)
            : actor.isAtHome() && hasRowFee(actor.getChargingManager().getPricingInfo().perEventPrices);
        if (blocked) {
            return await fail(actor, { ...summary, outputSha256: null }, 'BUDGET_OR_PRICING');
        }

        const mark = state => actor.setValue('DELIVERY', { deliveryKey, outputSha256, state });
        await mark('writing');
        await actor.pushData(batch.rows);
        await verifyDataset(actor, summary, verifyRetryDelayMs);
        verified = true;
        await saveReceipt(actor, summary);
        if (!billable) {
            await mark('delivered');
            return summary;
        }

        await mark('pending');
        const marker = await actor.getValue('DELIVERY');
        if (marker?.state !== 'pending' || marker.deliveryKey !== deliveryKey
            || marker.outputSha256 !== outputSha256) throw new Error('MISSING_MARKER');
        if (!canCharge(actor, maxTotalChargeUsd)) return await fail(actor, summary, 'BUDGET_OR_PRICING');

        chargeAttempted = true;
        const result = await actor.charge({ eventName: EVENT, count: 1, idempotencyKey: deliveryKey });
        if (result?.chargedCount !== 1) {
            return await fail(actor, summary, result?.chargedCount === 0 ? 'NOT_CHARGED' : 'UNRESOLVED_CHARGE');
        }
        await mark('charged');
        return summary;
    } catch {
        const receipt = verified ? summary : { ...summary, outputSha256: null };
        return await fail(actor, receipt, chargeAttempted ? 'UNRESOLVED_CHARGE' : 'DELIVERY_FAILED');
    } finally {
        active.delete(actor);
    }
}
