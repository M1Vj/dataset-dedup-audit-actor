import { Actor } from 'apify';
import { runBatch } from './billing.mjs';
import { errorReceipt } from './core.mjs';

await Actor.main(async () => {
    let input;
    try {
        input = await Actor.getValue(process.env.ACTOR_INPUT_KEY || 'INPUT');
    } catch {
        await Actor.setValue('OUTPUT', errorReceipt('INPUT_UNAVAILABLE')).catch(() => {});
        throw new Error('Unable to read Actor input.');
    }
    const receipt = await runBatch(input ?? {}, Actor, process.env.ACTOR_MAX_TOTAL_CHARGE_USD);
    if (receipt.status === 'error') throw new Error('Batch failed. Check OUTPUT for the error code.');
});
