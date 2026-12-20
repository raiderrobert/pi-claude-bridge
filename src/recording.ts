export interface Recording {
	digests: string[];
	uuids: (string | null)[];
	cuttable: boolean[];
}

export interface SessionState extends Recording {
	ccSessionId: string;
	cwd: string;
	model: string;
	/** Digest of the system prompt append CC recorded for this session, which it
	 *  replays on every resume until a full import. */
	promptDigest: string;
	dirtyTail: boolean;
}

/** A recording that breaks the slot invariants; persisted state rejects only this. */
export class InvalidRecordingError extends Error {}

export function validateRecording(recorded: Recording): void {
	if (!Array.isArray(recorded.digests) || !Array.isArray(recorded.uuids) || !Array.isArray(recorded.cuttable)
		|| recorded.digests.length !== recorded.uuids.length || recorded.digests.length !== recorded.cuttable.length) {
		throw new InvalidRecordingError("Session recording arrays must be present and aligned");
	}
	for (let i = 0; i < recorded.digests.length; i++) {
		const uuid = recorded.uuids[i];
		if (typeof recorded.digests[i] !== "string" || typeof recorded.cuttable[i] !== "boolean"
			|| (uuid !== null && (typeof uuid !== "string" || !uuid.length)) || (uuid === null && recorded.cuttable[i])) {
			throw new InvalidRecordingError(`Invalid session recording slot ${i}`);
		}
	}
}

export function copyRecording(recorded: Recording = { digests: [], uuids: [], cuttable: [] }): Recording {
	validateRecording(recorded);
	return { digests: [...recorded.digests], uuids: [...recorded.uuids], cuttable: [...recorded.cuttable] };
}
