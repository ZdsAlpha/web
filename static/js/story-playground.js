import { contextLength, distribution, unfiltered, vocabularySize } from "./story-playground-sampling.js";

const app = document.getElementById("story-playground");
const field = (name) => document.getElementById("story-" + name);
const story = field("text");
const candidates = field("candidates");
const modes = [...app.querySelectorAll("[data-mode]")];
const settingFields = ["new", "temperature", "top-k", "top-p", "seed", "limit", "ignore-eos"];
const narrow = matchMedia("(max-width: 680px)");
const countFormat = new Intl.NumberFormat();
let worker;
let revision = 0;
let request = 0;
let editTimer;
let ready = false;
let pending = true;
let busy = false;
let stopping = false;
let composingStory = false;
let restoreCandidateFocus = false;
let mode = "sampler";
let visibleCount = initialCandidateCount();
let labels = [];
let state = { count: 1, logits: null, ended: false, status: field("status").textContent.trim() };

function initialCandidateCount() {
	return narrow.matches ? 4 : 8;
}

function configuration(ignoreEOS) {
	const count = field("new").valueAsNumber;
	const temperature = field("temperature").valueAsNumber;
	const topK = field("top-k").valueAsNumber;
	const topP = field("top-p").valueAsNumber;
	const seed = field("seed").value === "" ? null : field("seed").valueAsNumber;
	const limit = field("limit").value === "" ? contextLength : field("limit").valueAsNumber;
	if (!Number.isInteger(count) || count < 1 || count > contextLength ||
		!Number.isFinite(temperature) || temperature <= 0 ||
		!Number.isInteger(topK) || topK < 0 || topK > vocabularySize ||
		!Number.isFinite(topP) || topP <= 0 || topP > 1 ||
		(seed !== null && !Number.isSafeInteger(seed)) ||
		!Number.isInteger(limit) || limit < 1 || limit > contextLength) {
		return null;
	}
	return { count, temperature, topK, topP, seed, limit, ignoreEOS };
}

function render() {
	const ignoreEOS = field("ignore-eos").checked;
	const settings = configuration(ignoreEOS);
	const limit = settings?.limit ?? contextLength;
	const full = state.count >= limit;
	const ended = state.ended && !ignoreEOS;
	const locked = !ready || pending || busy || full || ended || !state.logits || !settings;
	let status = state.status;
	if (ready && !pending && !busy && !ended && state.count <= contextLength) {
		if (!settings) status = "Check the generation settings.";
		else if (full) status = "Token limit reached";
		else if (state.ended) status = "Ready to continue";
	}
	field("usage").textContent = countFormat.format(state.count) + " / " + countFormat.format(limit) + " tokens";
	if (field("status").textContent !== status) field("status").textContent = status;
	field("generate").disabled = locked;
	field("next").disabled = locked;
	field("generate").hidden = busy;
	field("stop").hidden = !busy;
	field("stop").disabled = stopping;
	for (const name of settingFields) field(name).disabled = busy;
	const activeDistribution = mode === "sampler" && settings ? settings : { ...unfiltered, ignoreEOS };
	renderCandidates(activeDistribution, locked, ended);
}

function renderCandidates(settings, locked, ended) {
	candidates.setAttribute("aria-busy", String(pending));
	const more = field("more");
	more.disabled = pending;
	if (pending) {
		for (const button of candidates.querySelectorAll("button")) button.disabled = true;
		return;
	}
	const probabilities = !ended && state.logits ? distribution(state.logits, settings) : [];
	more.hidden = probabilities.length <= visibleCount;
	const rows = document.createDocumentFragment();
	for (const { id, probability } of probabilities.slice(0, visibleCount)) {
		const row = document.createElement("li");
		const button = document.createElement("button");
		const token = document.createElement("code");
		const meter = document.createElement("meter");
		const percentage = document.createElement("span");
		const numeric = probability * 100;
		const label = labels[id];
		button.type = "button";
		button.disabled = locked;
		token.textContent = label;
		meter.max = 1;
		meter.value = probability;
		meter.setAttribute("aria-hidden", "true");
		percentage.textContent = numeric > 0 && numeric < 0.01 ? "<0.01%" : numeric.toFixed(numeric < 1 ? 2 : 1) + "%";
		button.setAttribute("aria-label", "Append " + label
			.replaceAll("␠", " space ").replaceAll("↵", " newline ").replaceAll("⇥", " tab ") + ", " + percentage.textContent);
		button.addEventListener("click", (event) => {
			restoreCandidateFocus = event.detail === 0;
			start("pick", id);
		});
		button.append(token, meter, percentage);
		row.append(button);
		rows.append(row);
	}
	candidates.replaceChildren(rows);
}

function edit(composing = false) {
	composingStory = composing;
	if (!worker) return;
	revision++;
	pending = true;
	busy = false;
	stopping = false;
	restoreCandidateFocus = false;
	worker.postMessage({ type: "edit", revision });
	if (ready) state.status = "Updating next token…";
	render();
	clearTimeout(editTimer);
	if (!composing && ready) editTimer = setTimeout(sync, 180);
}

function sync() {
	pending = true;
	worker.postMessage({ type: "sync", text: story.value, revision, request: ++request });
}

function start(type, id) {
	const settings = configuration(field("ignore-eos").checked);
	if (!settings || busy || pending || !state.logits || state.count >= settings.limit ||
		(state.ended && !settings.ignoreEOS)) return;
	if (document.activeElement === story) story.blur();
	busy = type === "generate";
	pending = !busy;
	state.status = busy ? "Generating…" : "Updating next token…";
	worker.postMessage({ type, id, settings, revision, request: ++request });
	render();
	if (busy) field("stop").focus({ preventScroll: true });
}

function stop() {
	if (!busy || stopping) return;
	stopping = true;
	state.status = "Stopping…";
	worker.postMessage({ type: "stop", revision, request: ++request });
	render();
}

function applyText(text) {
	if (story.value === text) return;
	const previousScroll = story.scrollTop;
	const followingEnd = story.scrollHeight - story.clientHeight - previousScroll <= 24;
	story.value = text;
	story.scrollTop = followingEnd ? story.scrollHeight : previousScroll;
}

function load() {
	const { modelUrl: modelURL, tokenizerUrl: tokenizerURL } = app.dataset;
	if (!modelURL || !tokenizerURL) {
		pending = false;
		render();
		return;
	}
	worker?.terminate();
	ready = false;
	pending = true;
	state.status = "Loading the model and runtime (about 22 MB the first time)…";
	field("retry").hidden = true;
	render();
	const instance = new Worker(new URL("./story-playground-worker.js", import.meta.url), { type: "module" });
	worker = instance;
	instance.addEventListener("error", () => {
		if (worker === instance) showLoadError();
	});
	instance.addEventListener("message", ({ data }) => {
		if (worker !== instance) return;
		switch (data.type) {
			case "initializing":
				state.status = "Initializing the model…";
				render();
				break;
			case "ready":
				labels = data.labels;
				ready = true;
				worker.postMessage({ type: "edit", revision });
				if (!composingStory) sync();
				break;
			case "load-error":
				showLoadError();
				break;
			case "state":
				if (data.revision !== revision || data.request !== request) return;
				const focusAfterStop = stopping && data.done;
				applyText(data.text);
				state = data;
				pending = false;
				busy = !data.done;
				if (data.done) stopping = false;
				render();
				if (focusAfterStop) field("generate").focus({ preventScroll: true });
				if (restoreCandidateFocus && data.done) {
					const focus = candidates.querySelector("button:not(:disabled)") ?? modes.find((button) => button.dataset.mode === mode);
					focus.focus({ preventScroll: true });
					restoreCandidateFocus = false;
				}
				break;
			case "error":
				if (data.revision !== revision || data.request !== request) return;
				pending = busy = stopping = false;
				state.logits = null;
				state.status = "Couldn’t evaluate this story. Edit the text to try again.";
				render();
				break;
		}
	});
	instance.postMessage({ type: "initialize", modelURL, tokenizerURL });
}

function showLoadError() {
	pending = false;
	ready = false;
	state.status = "Couldn’t start the model in this browser.";
	field("retry").hidden = false;
	render();
}

story.addEventListener("input", (event) => edit(event.isComposing));
story.addEventListener("compositionend", () => edit());
field("next").addEventListener("click", () => start("sample"));
field("generate").addEventListener("click", () => start("generate"));
field("stop").addEventListener("click", stop);
field("retry").addEventListener("click", load);
field("more").addEventListener("click", () => {
	visibleCount += 8;
	render();
});
for (const button of app.querySelectorAll("[data-starter]")) {
	button.addEventListener("click", (event) => {
		story.value = button.dataset.starter;
		edit();
		story.scrollIntoView({ block: "center" });
		if (event.detail === 0) story.focus({ preventScroll: true });
	});
}
for (const button of modes) {
	button.addEventListener("click", () => {
		mode = button.dataset.mode;
		for (const option of modes) option.setAttribute("aria-pressed", String(option === button));
		field("distribution-description").textContent = mode === "model"
			? "Pick a token to append it. Probabilities are from the model before sampling."
			: "Pick a token to append it. Probabilities reflect your settings.";
		visibleCount = initialCandidateCount();
		render();
	});
}
for (const name of settingFields) field(name).addEventListener("input", render);
narrow.addEventListener("change", () => {
	visibleCount = initialCandidateCount();
	render();
});
load();
