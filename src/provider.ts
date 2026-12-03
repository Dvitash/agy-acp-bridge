/**
 * agy ACP stream for omp's built-in `antigravity-cli` provider: one stateful
 * ACP conversation spans multiple omp stream calls. An MCP request parks at
 * each tool boundary until the next stream call supplies its result.
 * Authentication reuses omp's staged agy credential directory.
 */
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	AssistantMessageEventStream,
	type Context,
	type Model,
	type ProviderSessionState,
	type StreamFunction,
	type StreamOptions,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { agyGeminiDir } from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import {
	agyCredentialKey,
	agyCredentialVersion,
	stageAgyCredentials,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AgyHost } from "./host";

/** Per-request settings supported by the ACP transport. */
export interface AntigravityCliOptions extends StreamOptions {
	/** Selected model's native `thought_level`. */
	reasoning?: Effort;
}

interface RetainedHost {
	host: AgyHost;
	account: string;
	idle?: NodeJS.Timeout;
}

const implicitSessions = new Map<string, RetainedHost>();
const IDLE_MS = 5 * 60_000;
const SESSIONS_KEY = "antigravity-acp";

interface SessionHost {
	host: AgyHost;
	sessionId: string;
	idle?: NodeJS.Timeout;
}

/**
 * The agy hosts of one omp session, one per account and request session id. omp gives side
 * requests (recaps, composer predictions, /btw) their own session id and releases it after the
 * reply; advisors and speculative compaction never release theirs. Every host owns an agy
 * process, so a released host is disposed and an idle one stops its process.
 */
class AgyHosts implements ProviderSessionState {
	readonly #hosts = new Map<string, SessionHost>();

	async step(
		account: string,
		sessionId: string,
		directory: string,
		run: (host: AgyHost) => Promise<void>,
	): Promise<void> {
		const key = `${account}:${sessionId}`;
		const retained = this.#hosts.get(key);
		clearTimeout(retained?.idle);
		const entry = retained ?? { host: new AgyHost(directory), sessionId };
		this.#hosts.set(key, entry);
		try {
			await run(entry.host);
		} finally {
			// A release or close during the step already stopped this host.
			if (this.#hosts.get(key) === entry) {
				clearTimeout(entry.idle);
				entry.idle = setTimeout(() => entry.host.suspend(), IDLE_MS);
				entry.idle.unref();
			}
		}
	}

	releaseSession(sessionId: string): void {
		for (const [key, entry] of this.#hosts) {
			if (entry.sessionId !== sessionId) continue;
			clearTimeout(entry.idle);
			this.#hosts.delete(key);
			// Nothing resumes a released conversation, so its agy store goes with the process.
			entry.host.dispose().catch(error => {
				logger.debug("Antigravity CLI released session cleanup failed", { error: String(error) });
			});
		}
	}

	close(): void {
		for (const entry of this.#hosts.values()) {
			clearTimeout(entry.idle);
			entry.host.close();
		}
		this.#hosts.clear();
	}
}

/** Streams one assistant step while retaining agy's unfinished turn across tool results. */
export const streamAntigravityCli: StreamFunction<"antigravity-acp"> = (
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(model, stream);
	void runStep(model, context, options, writer).catch(async error => {
		writer.fail(
			await AIError.finalize(error, {
				api: model.api,
				provider: model.provider,
				model: model.id,
				signal: options.signal,
			}),
		);
	});
	return stream;
};

async function runStep(
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
	writer: StepWriter,
): Promise<void> {
	options.signal?.throwIfAborted();
	if (!options.apiKey) throw new Error("Antigravity CLI requires sign-in. Run /login antigravity-cli.");
	const account = agyCredentialKey(options.apiKey);
	const directory = path.join(agyGeminiDir(), account);
	await stageAgyCredentials(options.apiKey, directory);
	const stepOptions = {
		cwd: options.cwd,
		reasoning: options.reasoning,
		signal: options.signal,
		credentialVersion: agyCredentialVersion(options.apiKey),
	};
	const sessions = options.providerSessionState;
	const sessionId = options.sessionId ?? "default";
	if (sessions) {
		const existing = sessions.get(SESSIONS_KEY);
		const hosts = existing instanceof AgyHosts ? existing : new AgyHosts();
		if (hosts !== existing) sessions.set(SESSIONS_KEY, hosts);
		await hosts.step(account, sessionId, directory, host => host.step(model, context, stepOptions, writer));
		return;
	}

	// SDK callers may omit a session-state map. A stable session id owns the
	// host; otherwise the native conversation recorded on the last assistant
	// step identifies the parked turn. This never requires a caller-visible key.
	const latest = context.messages.findLast(message => message.role === "assistant");
	const payload = latest?.role === "assistant" ? latest.providerPayload : undefined;
	let implicitKey = options.sessionId ? `antigravity-acp:${account}:${sessionId}` : undefined;
	if (!implicitKey && payload?.type === "antigravityCli") {
		for (const [candidate, entry] of implicitSessions) {
			if (entry.account === account && entry.host.conversationId === payload.conversationId) {
				implicitKey = candidate;
				break;
			}
		}
	}
	implicitKey ??= `${account}:request:${crypto.randomUUID()}`;
	const retained = implicitSessions.get(implicitKey);
	clearTimeout(retained?.idle);
	const host = retained?.host ?? new AgyHost(directory);
	const entry = retained ?? { host, account };
	// Register before publishing any terminal event: callers can immediately
	// start the next stream when toolUse resolves, before our finally runs.
	implicitSessions.set(implicitKey, entry);
	try {
		await host.step(model, context, stepOptions, writer);
	} finally {
		if (host.hasPendingTurn || options.sessionId) {
			retireWhenIdle(implicitKey, entry);
		} else {
			implicitSessions.delete(implicitKey);
			await host.dispose();
		}
	}
}

// A request clears this timer, so it fires only after IDLE_MS without one. A parked or
// detached tool turn still counts as idle: one-shot callers (forced tool calls) never
// send its result, and a late caller is served from an earlier checkpoint or a replay.
function retireWhenIdle(key: string, entry: RetainedHost): void {
	entry.idle = setTimeout(() => {
		if (implicitSessions.get(key) !== entry) return;
		entry.host.close();
		implicitSessions.delete(key);
	}, IDLE_MS);
	entry.idle.unref();
}
