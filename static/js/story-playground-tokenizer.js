const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const preTokens = /'(?:s|t|re|ve|m|ll|d)| ?\p{L}+| ?\p{N}+| ?[^\p{White_Space}\p{L}\p{N}]+|\p{White_Space}+(?!\P{White_Space})|\p{White_Space}+/gu;
const byteSymbols = [];
const symbolBytes = new Map();

// ByteLevel uses GPT-2's reversible mapping from all 256 bytes to printable symbols.
let extra = 256;
for (let byte = 0; byte < 256; byte++) {
	const printable = (byte >= 33 && byte <= 126) || (byte >= 161 && byte <= 172) || byte >= 174;
	const symbol = String.fromCharCode(printable ? byte : extra++);
	byteSymbols.push(symbol);
	symbolBytes.set(symbol, byte);
}

export function createTokenizer(config) {
	const { model, pre_tokenizer: preTokenizer } = config;
	const vocab = new Map(Object.entries(model.vocab));
	if (model.type !== "BPE" || vocab.size !== 4096 || config.normalizer !== null ||
		preTokenizer.type !== "ByteLevel" || preTokenizer.add_prefix_space || !preTokenizer.use_regex ||
		vocab.get("<|bos|>") !== 0 || vocab.get("<|eos|>") !== 1 || vocab.get("<|pad|>") !== 2) {
		throw new Error("Unexpected story-model tokenizer");
	}
	const ranks = new Map(model.merges.map(([first, second], index) => [first + " " + second, index]));
	const tokenBytes = new Array(vocab.size);
	for (const [token, id] of vocab) {
		tokenBytes[id] = Uint8Array.from(token, (symbol) => symbolBytes.get(symbol));
	}
	const cachedPieces = new Map();

	function encodePiece(piece) {
		const cached = cachedPieces.get(piece);
		if (cached) return cached;
		let symbols = Array.from(encoder.encode(piece), (byte) => byteSymbols[byte]);
		for (;;) {
			let best = Infinity;
			let first, second;
			for (let i = 0; i + 1 < symbols.length; i++) {
				const rank = ranks.get(symbols[i] + " " + symbols[i + 1]);
				if (rank < best) {
					best = rank;
					first = symbols[i];
					second = symbols[i + 1];
				}
			}
			if (best === Infinity) break;
			const merged = [];
			for (let i = 0; i < symbols.length; i++) {
				if (symbols[i] === first && symbols[i + 1] === second) {
					merged.push(first + second);
					i++;
				} else {
					merged.push(symbols[i]);
				}
			}
			symbols = merged;
		}
		const ids = symbols.map((symbol) => vocab.get(symbol));
		if (piece.length <= 64) {
			if (cachedPieces.size >= 2048) cachedPieces.clear();
			cachedPieces.set(piece, ids);
		}
		return ids;
	}

	return {
		encode(text) {
			// Literal editor text never creates control tokens. The worker adds BOS itself.
			const ids = [];
			for (const [piece] of text.matchAll(preTokens)) {
				for (const id of encodePiece(piece)) ids.push(id);
			}
			return ids;
		},
		bytes(id) {
			return tokenBytes[id];
		},
	};
}

export function describeToken(bytes) {
	try {
		const text = utf8.decode(bytes);
		return text.replace(/\p{White_Space}|\p{Cc}/gu, (character) => {
			switch (character) {
				case " ": return "␠";
				case "\n": return "↵";
				case "\t": return "⇥";
				default: return "\\u" + character.codePointAt(0).toString(16).padStart(4, "0");
			}
		});
	} catch {
		return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0").toUpperCase())
			.map((byte) => "0x" + byte).join(" ");
	}
}
