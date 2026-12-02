import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCliProcess } from '../drivers/index.js';
import { cliCommandResolvable, resolveCliConfigs, resolveExecutionBounds } from '../http/cli-config.js';
import { createPairing, isClaimRequestAllowed, pairingBaseUrl } from '../http/pairing.js';
const HOST = '127.0.0.1';
const PORT = 8791;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const executionError = { disposition: 'execution_error', stdout: '', stderr_tail: '' };
function sendJson(response, status, body) {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
}
function isPositiveInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
async function readRequest(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES)
            return { tooLarge: true };
        chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 4 ||
        !('kind' in body) || (body.kind !== 'codex' && body.kind !== 'claude') ||
        !('prompt' in body) || typeof body.prompt !== 'string' ||
        !('timeout_ms' in body) || !isPositiveInteger(body.timeout_ms) ||
        !('output_limit_bytes' in body) || !isPositiveInteger(body.output_limit_bytes))
        return undefined;
    return { kind: body.kind, prompt: body.prompt, timeoutMs: body.timeout_ms, outputLimitBytes: body.output_limit_bytes };
}
export function createExecutorServer(env = process.env) {
    const token = env.COUNCIL_EXECUTOR_TOKEN?.trim();
    if (!token)
        throw new Error('COUNCIL_EXECUTOR_TOKEN is required');
    const expectedAuthorization = Buffer.from(`Bearer ${token}`);
    const configs = resolveCliConfigs(env);
    const bounds = resolveExecutionBounds(env);
    const lastOutcomes = { codex: null, claude: null };
    const pairing = createPairing({
        COUNCIL_HOME: resolve(env.COUNCIL_HOME ?? join(homedir(), '.council-tool'), 'executor'),
        COUNCIL_PAIRING_ARM: env.COUNCIL_EXECUTOR_PAIRING_ARM,
    }, token);
    const server = createServer(async (request, response) => {
        const authorization = Buffer.from(request.headers.authorization ?? '');
        const authenticated = authorization.length === expectedAuthorization.length &&
            timingSafeEqual(authorization, expectedAuthorization);
        if (request.method === 'GET' && request.url === '/health') {
            response.setHeader('cache-control', 'no-store');
            const available = (kind) => lastOutcomes[kind]?.disposition !== 'execution_error' &&
                cliCommandResolvable(env, configs, kind).resolvable;
            return sendJson(response, 200, {
                ok: true,
                kinds: { codex: available('codex'), claude: available('claude') },
                last_outcomes: lastOutcomes,
                ...(authenticated && { internal: true }),
            });
        }
        if (request.method === 'POST' && request.url === '/pairing/claim' &&
            isClaimRequestAllowed(request) && pairing.claim()) {
            const address = server.address();
            const bound = address !== null && typeof address === 'object' ? address : null;
            const baseUrl = pairingBaseUrl(bound, {
                COUNCIL_HTTP_HOST: HOST, COUNCIL_HTTP_PORT: env.COUNCIL_EXECUTOR_PORT?.trim() || String(PORT),
            });
            response.setHeader('cache-control', 'no-store');
            return sendJson(response, 200, { baseUrl, token });
        }
        if (request.method !== 'POST' || request.url !== '/execute')
            return sendJson(response, 404, executionError);
        if (!authenticated) {
            return sendJson(response, 401, executionError);
        }
        let body;
        try {
            body = await readRequest(request);
        }
        catch {
            return sendJson(response, 400, executionError);
        }
        if (!body)
            return sendJson(response, 400, executionError);
        if ('tooLarge' in body) {
            response.setHeader('connection', 'close');
            return sendJson(response, 413, executionError);
        }
        try {
            const result = await runCliProcess({
                ...configs[body.kind],
                env: { ...process.env, ...env },
                timeoutMs: Math.min(body.timeoutMs, bounds.timeoutMs),
                outputLimitBytes: Math.min(body.outputLimitBytes, bounds.outputLimitBytes),
            }, body.prompt);
            const disposition = 'error' in result ? result.error.disposition : 'completed';
            lastOutcomes[body.kind] = { disposition, at: new Date().toISOString() };
            return sendJson(response, 200, {
                disposition,
                stdout: 'stdout' in result ? result.stdout : '',
                stderr_tail: result.stderrTail,
            });
        }
        catch {
            lastOutcomes[body.kind] = { disposition: executionError.disposition, at: new Date().toISOString() };
            return sendJson(response, 200, executionError);
        }
    });
    return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const server = createExecutorServer();
        const port = Number(process.env.COUNCIL_EXECUTOR_PORT?.trim() || PORT);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error('COUNCIL_EXECUTOR_PORT must be an integer from 1 to 65535');
        }
        server.listen(port, HOST);
    }
    catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
