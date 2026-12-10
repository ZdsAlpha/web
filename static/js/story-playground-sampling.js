export const contextLength = 1024;
export const vocabularySize = 4096;
export const bos = 0;
export const eos = 1;
export const pad = 2;
export const unfiltered = { temperature: 1, topK: 0, topP: 1 };

export function distribution(logits, { temperature, topK, topP, ignoreEOS = false }) {
	const ranked = [];
	for (let id = 0; id < logits.length; id++) {
		if (id === bos || id === pad || (ignoreEOS && id === eos)) continue;
		ranked.push({ id, score: logits[id] });
	}
	ranked.sort((a, b) => b.score - a.score);
	if (topK > 0 && topK < ranked.length) {
		const cutoff = ranked[topK - 1].score;
		while (ranked.at(-1).score < cutoff) ranked.pop();
	}
	const maximum = ranked[0].score;
	let total = 0;
	for (const token of ranked) {
		token.probability = Math.exp((token.score - maximum) / temperature);
		total += token.probability;
	}
	if (topP < 1) {
		let mass = 0;
		let count = 0;
		const threshold = total * topP;
		do {
			mass += ranked[count++].probability;
		} while (mass < threshold && count < ranked.length);
		ranked.length = count;
		total = mass;
	}
	return ranked.map(({ id, probability }) => ({ id, probability: probability / total }));
}

export function sampleToken(logits, settings, nextRandom) {
	const candidates = distribution(logits, settings);
	let draw = nextRandom();
	for (const { id, probability } of candidates) {
		draw -= probability;
		if (draw < 0) return id;
	}
	return candidates.at(-1).id;
}

export function randomForSeed(seed) {
	if (seed === null) return Math.random;
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}
