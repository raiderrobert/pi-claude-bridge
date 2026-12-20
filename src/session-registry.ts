import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { debug, moduleInstanceId } from "./debug.js";
import { diagLogPath } from "./log-paths.js";
import { copyRecording, type SessionState } from "./recording.js";
import { loadSessionState } from "./session-store.js";
import { sessions } from "./extension.js";

/** Unconditional diagnostic dump — for "should never happen" paths. Creates pi's agent
 *  dir itself: callers run inside streamSimple, where a missing dir must not throw. */
export function diagDump(label: string, data: Record<string, unknown>) {
	const ts = new Date().toISOString();
	const entry = { ts, moduleInstanceId, label, ...data };
	const logPath = diagLogPath();
	mkdirSync(dirname(logPath), { recursive: true });
	appendFileSync(logPath, JSON.stringify(entry) + "\n");
	debug(`DIAG: ${label} (see ${logPath})`);
}

// One process serves several pi sessions at once (in-process subagents), so log
// lines diag/audit-cache.mjs pairs on carry the pi session they belong to.
export function sessionTag(piSessionId: string | null | undefined): string {
	return `piSession=${piSessionId ?? "none"}`;
}

// --- Session persistence ---

/** Mirror of the CC conversation one pi session's turns are running on. One
 *  entry per pi session: a bridge process serves several sessions at once
 *  (pi-subagents children run their own AgentSessions), and a single shared
 *  slot forced them to fight over it — a length-matching foreign sync could
 *  REUSE or rebuild another session's CC file, and the completion capture was
 *  last-writer-wins (a foreground child in the parent's first turn permanently
 *  reassigned the parent's conversation). Keyed lookup removes the fight: each
 *  session's reads, writes and teardown marks touch only its own mirror.
 *
 *  One registry per process, shared by every module instance (Symbol.for, like
 *  MARK_REBUILD_HOOKS_KEY): a /reload or worktree instance must see the newest
 *  in-memory state, compare-and-set against the same objects, and wait on the
 *  same stopping children, or an old instance's post-exit save could overwrite
 *  a newer pointer. */
const SESSION_REGISTRY_KEY = Symbol.for("claude-bridge:sessionRegistry");
interface SessionRegistry {
	states: Map<string, SessionState>;
	/** Keys whose persisted state has been read once; memory is authoritative after. */
	loaded: Set<string>;
	/** Real pi session ids this process has read or written state for. */
	known: Set<string>;
	writers: Map<string, Promise<void>>;
}
export const sessionRegistry: SessionRegistry = ((globalThis as Record<symbol, unknown>)[SESSION_REGISTRY_KEY] as SessionRegistry | undefined)
	?? { states: new Map(), loaded: new Set(), known: new Set(), writers: new Map() };
(globalThis as Record<symbol, unknown>)[SESSION_REGISTRY_KEY] = sessionRegistry;
export const sharedSessions = sessionRegistry.states;
export const loadedSessionStates = sessionRegistry.loaded;
export const knownSessionIds = sessionRegistry.known;

/** The mirror for `piSessionId`, or null when this session has none yet. A pi
 *  session reads its persisted pointer on first use (restart, /reload).
 *  Unattributed calls (a host that omits options.sessionId) cannot safely share a
 *  mirror, so they have none and always import independently. */
export function sessionStateFor(piSessionId: string | null | undefined): SessionState | null {
	if (piSessionId == null) return null;
	const parent = sessions.forks.get(piSessionId);
	if (parent) {
		sessions.forks.delete(piSessionId);
		inheritSessionState(parent, piSessionId);
	}
	if (!loadedSessionStates.has(piSessionId)) {
		knownSessionIds.add(piSessionId);
		const stored = loadSessionState(piSessionId, (message) => diagDump("session_state_rejected", { piSessionId, message }));
		loadedSessionStates.add(piSessionId);
		if (stored) sharedSessions.set(piSessionId, stored);
	}
	return sharedSessions.get(piSessionId) ?? null;
}

/** A pi fork or clone starts from its parent's state, dirty, so its first turn
 *  forks the parent's CC session instead of importing pi's history. Memory only:
 *  the parent's own pointer is saved only once its child exits. */
export function inheritSessionState(parentFile: string, piSessionId: string): void {
	let text: string;
	try { text = readFileSync(parentFile, "utf8"); }
	catch (error) {
		// pi writes a session file at its first message, so a parent without one has no state.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const header = JSON.parse(text.split("\n", 1)[0]);
	if (header?.type !== "session" || typeof header.id !== "string") throw new Error(`no session header in ${parentFile}`);
	const parent = sessionStateFor(header.id);
	if (!parent) return;
	setSessionStateFor(piSessionId, { ...parent, ...copyRecording(parent), dirtyTail: true });
	debug(`session_start:fork: inherited ${parent.ccSessionId} from piSession=${header.id} ${sessionTag(piSessionId)}`);
}

/** Replace (or plant) the mirror for `piSessionId`. */
export function setSessionStateFor(piSessionId: string, state: SessionState | null): void {
	knownSessionIds.add(piSessionId);
	loadedSessionStates.add(piSessionId);
	if (state === null) sharedSessions.delete(piSessionId);
	else sharedSessions.set(piSessionId, state);
}

/** Handlers that arm rewrite staleness, one per module instance. Worktree-
 *  spawned subagents can load this module fresh (pi's loader cache is keyed on
 *  cwd, and a worktree cwd clears it), while the serving instance — whose
 *  streamSimple the pi sessions actually call — is whoever registered first.
 *  A fresh instance must forward its session's rewrites to the serving one.
 *  Symbol.for: one registry per process, like SHARED_CAPTURES_KEY below. */
const MARK_REBUILD_HOOKS_KEY = Symbol.for("claude-bridge:markRebuildHooks");
type MarkRebuildHook = (piSession: string | null, event: string) => void;
export const markRebuildHooks: Set<MarkRebuildHook> =
	((globalThis as Record<symbol, unknown>)[MARK_REBUILD_HOOKS_KEY] as Set<MarkRebuildHook> | undefined) ?? new Set();
(globalThis as Record<symbol, unknown>)[MARK_REBUILD_HOOKS_KEY] = markRebuildHooks;

/** Event handlers call this: it fans the rewrite out to every module instance
 *  in the process, of which exactly one is serving provider traffic for any
 *  given pi session. */
export function sponsorMarkRebuildForSession(piSession: string | null, event: string): void {
	const state = sharedSessions.get(piSession);
	if (state) state.dirtyTail = true;
	for (const hook of markRebuildHooks) hook(piSession, event);
}

sessions.inherit = inheritSessionState;
sessions.rewrite = sponsorMarkRebuildForSession;
