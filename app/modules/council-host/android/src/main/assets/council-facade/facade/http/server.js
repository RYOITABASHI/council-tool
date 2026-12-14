import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { personaSeatPrompt } from '../core/persona-prompt.js';
import { loadPersonaRegistry } from '../core/personas.js';
import { blank, record, requireArgument, validate } from '../core/validation.js';
import { resolveHttpSeatConfigs } from '../drivers/openai-compatible.js';
import { createSeatExecutor } from '../drivers/remote.js';
import { assertCliCommandsResolvable, cliSeatKindAvailability, createExecutorHealthCache, resolveCliConfigs, resolveExecutionBounds } from './cli-config.js';
import { HostRunner, isCliSeatKind } from './host-runner.js';
import { createMeetingViews } from './meeting-views.js';
import { createPairing, isClaimRequestAllowed, pairingBaseUrl } from './pairing.js';
function sendJson(response, status, body) {
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify(body));
}
const errorStatuses = {
    invalid_argument: 400,
    // The core uses unauthorized for both missing and inaccessible meetings.
    unauthorized: 404,
    not_found: 404,
    invalid_state: 409,
    runner_active: 409,
    seat_kind_unavailable: 422,
};
async function readJson(request, allowEmpty = false) {
    const chunks = [];
    for await (const chunk of request)
        chunks.push(chunk);
    if (allowEmpty && chunks.length === 0)
        return {};
    let body;
    try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    }
    catch {
        throw { code: 'invalid_argument' };
    }
    requireArgument(record(body));
    return body;
}
function createArgs(body, principal, getPersona, httpKinds = new Set()) {
    const { topic, seats, persona_selection_reason, ...unknownFields } = body;
    requireArgument(Object.keys(unknownFields).length === 0 && typeof topic === 'string' && !blank(topic) &&
        Array.isArray(seats) && seats.length > 0);
    const configuredSeats = seats.map(seat => {
        requireArgument(record(seat));
        const { seat_id, kind, seat_class, persona_id, ...unknownSeatFields } = seat;
        requireArgument(Object.keys(unknownSeatFields).length === 0 && typeof seat_id === 'string');
        requireArgument(isCliSeatKind(kind) || kind === 'api' || kind === 'local');
        const driver = {
            seat_id, principal: `agent:${seat_id}`, driver_principals: [principal],
            connection: isCliSeatKind(kind) ? 'cli' : kind, role: kind,
        };
        if (seat_class === undefined && persona_id === undefined)
            return driver;
        requireArgument(seat_class === 'perspective' && typeof persona_id === 'string');
        getPersona(persona_id);
        return { ...driver, seat_class, persona_id };
    });
    const perspectiveCount = configuredSeats.filter(seat => 'persona_id' in seat).length;
    requireArgument(perspectiveCount === 0 || (perspectiveCount >= 2 && perspectiveCount <= 3 &&
        perspectiveCount < configuredSeats.length));
    requireArgument(persona_selection_reason === undefined ||
        (perspectiveCount > 0 && typeof persona_selection_reason === 'string'));
    const args = validate('create_meeting', {
        topic, chair: { principal }, human_participants: [principal], seats: configuredSeats,
        ...(persona_selection_reason === undefined ? {} : { persona_selection_reason }),
    });
    // api / local seats are creatable only when that kind's OpenAI-compatible
    // endpoint is configured on this host; the runner re-checks at start.
    if (configuredSeats.some(seat => seat.connection !== 'cli' && !httpKinds.has(seat.connection))) {
        throw { code: 'seat_kind_unavailable' };
    }
    return args;
}
export function createConfiguredHttpServer(env = process.env, options = {}) {
    const token = env.COUNCIL_HTTP_TOKEN;
    if (!token?.trim())
        throw new Error('COUNCIL_HTTP_TOKEN must be set');
    const expectedAuthorization = Buffer.from(`Bearer ${token}`);
    const views = createMeetingViews(env);
    const cliConfigs = resolveCliConfigs(env);
    const httpConfigs = resolveHttpSeatConfigs(env, resolveExecutionBounds(env));
    const httpKinds = new Set(Object.keys(httpConfigs));
    const executorHealth = createExecutorHealthCache(env);
    let personas;
    const getPersonas = () => personas ??= loadPersonaRegistry(env.COUNCIL_PERSONAS_DIR);
    const getPersona = (id) => {
        const persona = getPersonas().get(id);
        requireArgument(persona !== undefined);
        return persona;
    };
    const runner = new HostRunner(views.getCore, views.principal, options.runCli ?? createSeatExecutor(env), cliConfigs, {
        seatPromptPrefix: personaSeatPrompt(getPersona),
        httpConfigs,
    });
    const pairing = createPairing(env, token);
    const server = createServer(async (request, response) => {
        const path = request.url?.split('?', 1)[0] ?? '';
        if (request.method === 'GET' && path === '/health') {
            // CLI seat kinds only (codex / claude); api and local kinds are not claimed here.
            return sendJson(response, 200, { ok: true, cli_seat_kinds: cliSeatKindAvailability(env, cliConfigs, executorHealth()) });
        }
        // Requests that fail the claim guards use the same auth and routing as an unknown path.
        if (request.method === 'POST' && path === '/pairing/claim' && isClaimRequestAllowed(request)) {
            if (!pairing.claim()) {
                return sendJson(response, 404, { code: 'not_found' });
            }
            const address = server.address();
            const bound = address !== null && typeof address === 'object' ? address : null;
            return sendJson(response, 200, { baseUrl: pairingBaseUrl(bound, env), token });
        }
        const authorization = Buffer.from(request.headers.authorization ?? '');
        if (authorization.length !== expectedAuthorization.length || !timingSafeEqual(authorization, expectedAuthorization)) {
            response.setHeader('WWW-Authenticate', 'Bearer');
            return sendJson(response, 401, { code: 'unauthorized' });
        }
        try {
            if (path === '/personas' && request.method === 'GET') {
                const metadata = [...getPersonas().values()].map(({ id, name, description, tags, blind_spot, verification_note }) => ({ id, name, description, tags, blind_spot, verification_note }));
                return sendJson(response, 200, metadata);
            }
            if (path === '/meetings') {
                if (request.method === 'GET')
                    return sendJson(response, 200, views.list());
                if (request.method === 'POST') {
                    const args = createArgs(await readJson(request), views.principal, getPersona, httpKinds);
                    const { meeting_id } = await views.getCore().create_meeting(views.principal, args);
                    return sendJson(response, 201, { meeting_id });
                }
            }
            const route = /^\/meetings\/([^/]+)(?:\/(state|packets|runner|start|resume|mention|approve))?$/.exec(path);
            if (!route)
                return sendJson(response, 404, { code: 'not_found' });
            let meetingId;
            try {
                meetingId = decodeURIComponent(route[1]);
            }
            catch {
                return sendJson(response, 404, { code: 'not_found' });
            }
            if (meetingId.includes('/'))
                return sendJson(response, 404, { code: 'not_found' });
            const action = route[2];
            if (request.method === 'DELETE' && action === undefined) {
                return sendJson(response, 200, await runner.deleteMeeting(meetingId));
            }
            if (request.method === 'GET') {
                if (action === 'state')
                    return sendJson(response, 200, await views.state(meetingId));
                if (action === 'packets')
                    return sendJson(response, 200, await views.packets(meetingId));
                if (action === 'runner')
                    return sendJson(response, 200, await runner.status(meetingId));
            }
            if (request.method === 'POST') {
                if (action === 'start' || action === 'resume') {
                    requireArgument(Object.keys(await readJson(request, true)).length === 0);
                    const { phase } = await runner[action](meetingId);
                    return sendJson(response, 202, { runner: { phase } });
                }
                if (action === 'mention') {
                    const body = await readJson(request);
                    const args = validate('open_round', { meeting_id: meetingId, mention: body });
                    requireArgument('mention' in args);
                    const { runner: runnerState, packet_id } = await runner.mention(meetingId, args.mention);
                    return sendJson(response, 202, { runner: runnerState, packet_id });
                }
                if (action === 'approve') {
                    const body = await readJson(request);
                    const { decision } = body;
                    requireArgument(Object.keys(body).length === 1 && (decision === 'approve' || decision === 'reject'));
                    const { meeting_state } = await views.getCore().approve(views.principal, { meeting_id: meetingId, decision });
                    return sendJson(response, 200, { meeting_state });
                }
            }
            return sendJson(response, 404, { code: 'not_found' });
        }
        catch (error) {
            if (record(error) && typeof error.code === 'string' && Object.hasOwn(errorStatuses, error.code)) {
                const { code, detail } = error;
                return sendJson(response, errorStatuses[code], { code, ...(detail === undefined ? {} : { detail }) });
            }
            return sendJson(response, 500, { code: 'internal_error' });
        }
    });
    server.once('close', views.close);
    return Object.assign(server, {
        reconcile: () => runner.reconcile(views.list().map(({ meeting_id }) => meeting_id)),
    });
}
async function main() {
    assertCliCommandsResolvable(process.env, resolveCliConfigs(process.env));
    const server = createConfiguredHttpServer();
    const host = process.env.COUNCIL_HTTP_HOST || '127.0.0.1';
    const port = Number(process.env.COUNCIL_HTTP_PORT || 8790);
    try {
        await server.reconcile();
        server.listen(port, host);
        await once(server, 'listening');
    }
    catch (error) {
        server.close();
        throw error;
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    });
}
