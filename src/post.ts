import {
	type Core,
	credentialedRequest,
	describeRefusal,
	isSessionToken,
	parseOrigin,
	parseRevoked,
	REVOKE_PATH,
	type Seams,
	SESSION_TTL_MINUTES,
	STATE_ORIGIN,
	STATE_SESSION,
} from './protocol'

const EXPIRES = `it expires on its own within ${SESSION_TTL_MINUTES} minutes`
export const UNEXPECTED_POST_FAILURE = `The post step failed unexpectedly; the session was not revoked, ${EXPIRES}`

/** Revokes the session the main step saved. A failure only warns: the session expires on its own. */
export async function post(core: Core, seams: Seams = {}): Promise<void> {
	try {
		await revoke(core, seams)
	} catch {
		// A fixed message, and only a warning: the job's outcome is not the post step's to change.
		core.warning(UNEXPECTED_POST_FAILURE)
	}
}

async function revoke(core: Core, seams: Seams): Promise<void> {
	const session = core.getState(STATE_SESSION)
	if (session === '') {
		return
	}
	core.setSecret(session)
	const origin = parseOrigin(core.getState(STATE_ORIGIN), seams)
	if (!origin.ok || !isSessionToken(session)) {
		core.warning(`The saved broker session could not be read, so it was not revoked; ${EXPIRES}`)
		return
	}
	const called = await credentialedRequest(`${origin.value}${REVOKE_PATH}`, { method: 'POST', headers: { authorization: `Bearer ${session}` } })
	if (called.kind === 'unreachable') {
		core.warning(`The broker could not be reached to revoke the session (${called.reason}); ${EXPIRES}`)
		return
	}
	if (called.kind === 'redirect') {
		core.warning(`The broker answered the revoke with a redirect, HTTP ${called.status}, which is not followed; ${EXPIRES}`)
		return
	}
	if (called.status !== 200) {
		core.warning(`The broker did not revoke the session (${describeRefusal(called.status, called.body)}); ${EXPIRES}`)
		return
	}
	if (!parseRevoked(called.body)) {
		core.warning(`The broker answered the revoke with HTTP 200 but did not confirm it; ${EXPIRES}`)
		return
	}
	core.info('Broker session revoked')
}
