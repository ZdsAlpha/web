import * as ort from "../ort/1.31.1/ort.wasm.min.mjs";
import { bos, contextLength, eos, randomForSeed, sampleToken, vocabularySize } from "./story-playground-sampling.js";
import { createTokenizer, describeToken } from "./story-playground-tokenizer.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = new URL("../ort/1.31.1/", import.meta.url).href;

const prefillChunk = 128;
const cacheShape = [12, 1, 4, 0, 32];
const yieldToMessages = () => new Promise((resolve) => setTimeout(resolve, 0));
let session, tokenizer;
let ids = [];
let cache;
let text = "";
let decoder;
let ended = false;
let seed;
let nextRandom;
let revision = 0;
let operation = 0;
let queue = Promise.resolve();

self.addEventListener("message", ({ data }) => {
	if (data.type === "initialize") {
		queue = queue.then(() => initialize(data)).catch((error) => {
			console.error("Story playground initialization", error);
			self.postMessage({ type: "load-error" });
		});
		return;
	}
	if (data.type === "edit") {
		revision = data.revision;
		operation++;
		return;
	}
	if (data.revision !== revision) return;
	const ticket = ++operation;
	const fresh = () => operation === ticket;
	queue = queue.then(async () => {
		if (!fresh() || !session) return;
		switch (data.type) {
			case "sync":
				await sync(data, fresh);
				break;
			case "sample":
			case "generate":
			case "pick":
				await generate(data, fresh);
				break;
			case "stop":
				publish(data, "Stopped", true);
				break;
		}
	}).catch((error) => {
		console.error("Story playground", error);
		if (fresh()) self.postMessage({ type: "error", revision: data.revision, request: data.request });
	});
});

async function initialize({ modelURL, tokenizerURL }) {
	const [model, config] = await Promise.all([
		fetchAsset(modelURL).then((response) => response.arrayBuffer()),
		fetchAsset(tokenizerURL).then((response) => response.json()),
	]);
	tokenizer = createTokenizer(config);
	self.postMessage({ type: "initializing" });
	session = await ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ["wasm"] });
	const labels = Array.from({ length: vocabularySize }, (_, id) =>
		id === eos ? "End of story" : describeToken(tokenizer.bytes(id)));
	self.postMessage({ type: "ready", labels });
}

async function fetchAsset(url) {
	const response = await fetch(url, { redirect: "error" });
	if (!response.ok) throw new Error("Story model asset unavailable");
	return response;
}

async function sync(data, fresh) {
	const next = [bos, ...tokenizer.encode(data.text)];
	if (next.length > contextLength) {
		self.postMessage({
			type: "state", revision: data.revision, request: data.request, done: true,
			text: data.text, count: next.length, status: "Trim the story to fit the 1,024-token context.", logits: null,
		});
		return;
	}
	const canExtend = cache && ids.length <= next.length && ids.every((id, index) => id === next[index]);
	const start = canExtend ? ids.length : 0;
	if (start < next.length) {
		let result;
		try {
			for (let index = start; index < next.length; index += prefillChunk) {
				const previous = result ?? (canExtend ? cache : undefined);
				const updated = await forward(next.slice(index, index + prefillChunk), previous);
				disposeCache(result);
				result = updated;
				if (index + prefillChunk < next.length) await yieldToMessages();
				if (!fresh()) return;
			}
			replaceCache(result);
			result = undefined;
		} finally {
			disposeCache(result);
		}
	}
	ids = next;
	text = data.text;
	decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	ended = false;
	nextRandom = undefined;
	publish(data, "", true);
}

async function generate(data, fresh) {
	const { settings } = data;
	const blockedPick = settings.ignoreEOS && data.type === "pick" && data.id === eos;
	if (!cache || (ended && !settings.ignoreEOS) || blockedPick) {
		publish(data, ended ? "End of story" : "", true);
		return;
	}
	ended = false;
	const limit = Math.min(settings.limit, contextLength);
	const budget = Math.min(data.type === "generate" ? settings.count : 1, limit - ids.length);
	if (data.type !== "pick" && (!nextRandom || seed !== settings.seed)) {
		seed = settings.seed;
		nextRandom = randomForSeed(seed);
	}
	let generated = 0;
	let sentAt = performance.now();
	for (; generated < budget; generated++) {
		const token = data.type === "pick" ? data.id : sampleToken(cache.logits, settings, nextRandom);
		if (token === eos) {
			text += decoder.decode();
			ended = true;
			break;
		}
		const updated = await forward([token], cache);
		if (!fresh()) {
			disposeCache(updated);
			return;
		}
		replaceCache(updated);
		ids.push(token);
		text += decoder.decode(tokenizer.bytes(token), { stream: true });

		if (performance.now() - sentAt >= 40 && generated + 1 < budget) {
			publish(data, "Generating…", false);
			sentAt = performance.now();
		}
		if ((generated + 1) % 4 === 0 && generated + 1 < budget) {
			await yieldToMessages();
			if (!fresh()) return;
		}
	}
	const status = ended ? "End of story" : ids.length >= limit ? "Token limit reached" :
		generated === 1 ? "1 token appended" : generated + " tokens appended";
	publish(data, status, true);
}

async function forward(input, previous) {
	const inputIDs = new ort.Tensor("int64", BigInt64Array.from(input, BigInt), [1, input.length]);
	const pastKeys = previous?.keys ?? new ort.Tensor("float32", new Float32Array(0), cacheShape);
	const pastValues = previous?.values ?? new ort.Tensor("float32", new Float32Array(0), cacheShape);
	try {
		const { logits, present_keys: keys, present_values: values } = await session.run({
			input_ids: inputIDs, past_keys: pastKeys, past_values: pastValues,
		});
		try {
			return { keys, values, logits: logits.data.slice(-vocabularySize) };
		} finally {
			logits.dispose();
		}
	} finally {
		inputIDs.dispose();
		if (!previous) {
			pastKeys.dispose();
			pastValues.dispose();
		}
	}
}

function replaceCache(updated) {
	disposeCache(cache);
	cache = updated;
}

function disposeCache(result) {
	result?.keys.dispose();
	result?.values.dispose();
}

function publish(data, status, done) {
	self.postMessage({
		type: "state", revision: data.revision, request: data.request, text, count: ids.length,
		logits: cache?.logits, ended, status, done,
	});
}
