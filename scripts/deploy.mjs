import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export async function deploy(env, request = fetch, pause = delay) {
    const { APIFY_TOKEN, APIFY_ACTOR_SLUG, APIFY_ACTOR_VERSION, GITHUB_SHA } = env;
    if (!APIFY_TOKEN) return 'skipped';
    if (APIFY_ACTOR_SLUG !== 'm1vj~dataset-dedup-audit' || APIFY_ACTOR_VERSION !== '1.0'
        || !/^[0-9a-f]{40}$/.test(GITHUB_SHA)) throw new Error('Invalid build target');

    async function rest(path, method = 'GET', body) {
        const res = await request('https://api.apify.com/v2/' + path, {
            method, redirect: 'error', signal: AbortSignal.timeout(90_000),
            headers: { authorization: 'Bearer ' + APIFY_TOKEN, 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error('Apify request failed with status ' + res.status);
        return (await res.json()).data;
    }

    const actor = 'acts/' + APIFY_ACTOR_SLUG;
    let build = await rest(actor + '/builds?version=' + APIFY_ACTOR_VERSION
        + '&tag=staging&waitForFinish=60', 'POST');
    const id = build?.id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Missing build ID');
    for (let i = 0; i < 36 && ['READY', 'RUNNING'].includes(build.status); i++) {
        await pause(5000);
        build = await rest('actor-builds/' + id);
    }
    if (build?.id !== id || build.status !== 'SUCCEEDED' || build.gitCommitId !== GITHUB_SHA
        || typeof build.imageDigest !== 'string' || !build.imageDigest.trim()) {
        throw new Error('Staging build, commit or digest verification failed');
    }

    const promoted = await rest(actor, 'PUT', { taggedBuilds: { latest: { buildId: id } } });
    if (promoted?.taggedBuilds?.latest?.buildId !== id) throw new Error('Promotion unconfirmed');
    return 'promoted ' + id + ' at ' + GITHUB_SHA;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    console.log(await deploy(process.env));
}
