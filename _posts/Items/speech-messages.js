/*
 * speech-messages.js
 *
 * Hybrid playback:
 *  - Every sent message, and every received message outside the recorded section,
 *    is spoken with the browser's speechSynthesis, exactly as before.
 *  - The received messages from "Hey gorgeous, haven't spoken in a while" through
 *    "I dont know hahha" are played from the real voice recording (voice.m4a),
 *    each bubble playing its own stretch of the recording, with word highlighting
 *    following the word timestamps in voice-timestamps.json.
 *
 * Click a message: it is spoken, then the following messages and groups.
 * Click again while speaking: stop.
 */

let speechStopped = false;
let speaking = false;

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Original speechSynthesis behaviour (unchanged)
// ---------------------------------------------------------------------------
function speakTextSynth(element) {
    return new Promise(resolve => {

        if (!('speechSynthesis' in window)) {
            alert('Sorry, your browser does not support speech synthesis.');
            resolve();
            return;
        }

        const text = element.innerText;
        const words = text.split(/\s+/);

        const utterance = new SpeechSynthesisUtterance(text);

        utterance.lang = 'en-AU';

        const parent = element.closest('.messages');

        if (parent?.classList.contains('messages--received')) {
            // Slightly higher-pitched voice
            utterance.pitch = 1.15;
            utterance.rate = 1.0;
        } else if (parent?.classList.contains('messages--sent')) {
            // Slightly faster and higher-pitched voice
            utterance.pitch = 1.3;
            utterance.rate = 1.12;
        } else {
            // Default
            utterance.pitch = 1;
            utterance.rate = 1;
        }

        let wordIndex = 0;

        function highlightWord() {
            element.innerHTML = words.map((word, index) => {
                return index === wordIndex
                    ? '<span style="background-color:#00000020">' + word + '</span>'
                    : word;
            }).join(' ');

            wordIndex++;
        }

        utterance.onboundary = e => {
            if (e.name === "word") {
                highlightWord();
            }
        };

        utterance.onend = () => {
            element.innerHTML = text;
            element.style.textDecoration = "none";
            resolve();
        };

        utterance.onerror = () => {
            element.innerHTML = text;
            element.style.textDecoration = "none";
            resolve();
        };

        element.style.textDecoration = "underline";
        element.style.textDecorationColor = "#0000fe70";

        speechSynthesis.speak(utterance);

    });
}

// ---------------------------------------------------------------------------
// Recorded-voice section
// ---------------------------------------------------------------------------
const VoiceClip = (() => {
    const SECTION_START = "hey gorgeous haven't spoken in a while";
    const SECTION_END = "i don't know haha";
    const LEAD_IN = 0.08;    // audio kept before the first word of a bubble (s)
    const TAIL = 0.15;       // audio kept after the last word of a bubble (s)
    const FADE = 0.012;

    let audioCtx = null;
    let masterGain = null;
    let voiceBuffer = null;
    let loadPromise = null;
    let sectionMap = null;   // Map<element, clip>
    const active = { source: null, raf: 0, finish: null };

    const normText = s => String(s)
        .toLowerCase()
        .replace(/[\u2018\u2019\u02BC\u0060]/g, "'")
        .replace(/[^a-z0-9'\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const normWord = s => String(s)
        .toLowerCase()
        .replace(/[\u2018\u2019\u02BC\u0060]/g, "'")
        .replace(/[^a-z0-9']/g, '');

    // similarity 0..1 (1 = identical)
    function similarity(a, b) {
        if (a === b) return 1;
        if (!a.length || !b.length) return 0;
        const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
        for (let j = 1; j <= b.length; j++) dp[0][j] = j;
        for (let i = 1; i <= a.length; i++) {
            for (let j = 1; j <= b.length; j++) {
                dp[i][j] = Math.min(
                    dp[i - 1][j] + 1,
                    dp[i][j - 1] + 1,
                    dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
                );
            }
        }
        return 1 - dp[a.length][b.length] / Math.max(a.length, b.length);
    }

    // Find the received bubbles of the recorded section, in document order.
    function findSectionBubbles() {
        const all = Array.from(document.querySelectorAll('.message'));
        const isReceived = el => !!el.closest('.messages--received');
        let startIdx = -1;
        for (let i = 0; i < all.length; i++) {
            if (isReceived(all[i]) && normText(all[i].innerText).startsWith(SECTION_START)) { startIdx = i; break; }
        }
        if (startIdx < 0) return [];
        let endIdx = -1;
        for (let i = startIdx; i < all.length; i++) {
            if (!isReceived(all[i])) continue;
            const t = normText(all[i].innerText).replace(/'/g, '');
            // "i dont know hahha"  ~  transcript "I don't know. Haha?"
            if (t.startsWith(SECTION_END.replace(/'/g, '')) || /^i dont know ha+h*a*$/.test(t)) { endIdx = i; break; }
        }
        if (endIdx < 0) return [];
        return all.slice(startIdx, endIdx + 1).filter(isReceived);
    }

    // Align the displayed words of the section bubbles to the transcript words (Needleman-Wunsch).
    function alignWords(disp, trans) {
        const n = disp.length, m = trans.length;
        const score = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
        const back = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
        const GAP = -0.6;
        for (let i = 1; i <= n; i++) { score[i][0] = i * GAP; back[i][0] = 1; }
        for (let j = 1; j <= m; j++) { score[0][j] = j * GAP; back[0][j] = 2; }
        for (let i = 1; i <= n; i++) {
            for (let j = 1; j <= m; j++) {
                const sim = similarity(disp[i - 1], trans[j - 1]);
                const diag = score[i - 1][j - 1] + (sim >= 0.5 ? sim : sim - 0.8);
                const up = score[i - 1][j] + GAP;
                const left = score[i][j - 1] + GAP;
                if (diag >= up && diag >= left) { score[i][j] = diag; back[i][j] = 0; }
                else if (up >= left) { score[i][j] = up; back[i][j] = 1; }
                else { score[i][j] = left; back[i][j] = 2; }
            }
        }
        const pairs = []; // [dispIndex, transIndex or -1]
        let i = n, j = m;
        while (i > 0 || j > 0) {
            const b = back[i][j];
            if (i > 0 && j > 0 && b === 0) { pairs.push([i - 1, j - 1]); i--; j--; }
            else if (i > 0 && (b === 1 || j === 0)) { pairs.push([i - 1, -1]); i--; }
            else { j--; }
        }
        return pairs.reverse();
    }

    function buildSectionMap(transcript) {
        const trans = ((transcript && transcript.words) || []).filter(w => !w.type || w.type === 'word');
        const bubbles = findSectionBubbles();
        const map = new Map();
        if (!bubbles.length || !trans.length) return map;

        // displayed word tokens (emoji-only tokens are kept for display but not aligned)
        const disp = [];
        bubbles.forEach((el, bi) => {
            el.innerText.trim().split(/\s+/).forEach((tok, di) => {
                const nw = normWord(tok);
                if (nw) disp.push({ bi, di, norm: nw });
            });
        });
        const pairs = alignWords(disp.map(d => d.norm), trans.map(w => normWord(w.text)));

        const perBubble = bubbles.map(() => []);
        pairs.forEach(([di, ti]) => {
            if (ti < 0) return;
            const d = disp[di];
            perBubble[d.bi].push({ displayIndex: d.di, transIndex: ti, start: +trans[ti].start, end: +trans[ti].end, text: trans[ti].text });
        });

        bubbles.forEach((el, bi) => {
            const ws = perBubble[bi];
            if (!ws.length) return;
            const first = ws[0], last = ws[ws.length - 1];
            const prev = trans[first.transIndex - 1];
            const next = trans[last.transIndex + 1];
            // keep a little lead-in/tail, but never cross the middle of the silence
            // between this bubble and the neighbouring transcript words
            let start = first.start - LEAD_IN;
            if (prev) start = Math.max(start, (+prev.end + first.start) / 2, +prev.end - 0.02);
            let end = last.end + TAIL;
            if (next) end = Math.min(end, (last.end + +next.start) / 2, +next.start + 0.02);
            map.set(el, {
                start: Math.max(0, start),
                end,
                words: ws,
                text: el.innerText
            });
        });
        return map;
    }

    function b64ToArrayBuffer(b64) {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes.buffer;
    }

    function getCtx() {
        if (!audioCtx) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return null;
            audioCtx = new AC();
            masterGain = audioCtx.createGain();
            masterGain.connect(audioCtx.destination);
        }
        if (audioCtx.state === 'suspended') audioCtx.resume();
        return audioCtx;
    }

    async function tryFetch(url, asJson) {
        if (typeof fetch !== 'function') return null;
        try {
            const r = await fetch(url);
            if (!r.ok) return null;
            return asJson ? await r.json() : await r.arrayBuffer();
        } catch (e) {
            return null;
        }
    }

    function decode(ctx, buf) {
        return new Promise((resolve, reject) => {
            const p = ctx.decodeAudioData(buf, resolve, reject);
            if (p && p.then) p.then(resolve, reject);
        });
    }

    // Over http(s) the separate files are tried first; on file:// (fetch blocked) the
    // embedded copy in voice-data.js is used.
    function load() {
        if (loadPromise) return loadPromise;
        loadPromise = (async () => {
            const embedded = window.VOICE_SPEECH_DATA || null;
            let transcript = null, audioData = null;
            if (location.protocol !== 'file:') {
                transcript = await tryFetch('voice-timestamps.json', true);
                audioData = await tryFetch('voice.m4a', false);
            }
            if (!transcript && embedded && embedded.transcript) transcript = embedded.transcript;
            if (!audioData && embedded && embedded.audioBase64) audioData = b64ToArrayBuffer(embedded.audioBase64);
            if (!transcript || !audioData) throw new Error('Voice audio or timestamps not found. Keep voice-data.js next to this page.');
            const ctx = getCtx();
            if (!ctx) throw new Error('Sorry, your browser does not support audio playback.');
            voiceBuffer = await decode(ctx, audioData);
            sectionMap = buildSectionMap(transcript);
            return true;
        })();
        loadPromise.catch(() => { loadPromise = null; });
        return loadPromise;
    }

    function isSectionMessage(element) {
        return !!(sectionMap && sectionMap.has(element));
    }

    function stop() {
        if (active.source) { try { active.source.stop(); } catch (e) { } active.source = null; }
        if (active.raf) { cancelAnimationFrame(active.raf); active.raf = 0; }
        if (active.finish) { const f = active.finish; active.finish = null; f(); }
    }

    // Play the recorded clip for one bubble. Resolves when finished or stopped.
    async function play(element) {
        const text = element.innerText;
        const originalHtml = element.innerHTML;
        const displayWords = text.trim().split(/\s+/);
        const restore = () => {
            element.innerHTML = originalHtml;
            element.style.textDecoration = 'none';
        };

        try {
            await load();
        } catch (err) {
            console.error(err);
            // fall back to speech synthesis if the recording cannot be loaded
            return speakTextSynth(element);
        }
        const clip = sectionMap.get(element);
        if (!clip || speechStopped) return;
        const ctx = getCtx();

        element.style.textDecoration = 'underline';
        element.style.textDecorationColor = '#0000fe70';

        await new Promise(resolve => {
            const startAt = ctx.currentTime + 0.03;
            const clipStart = Math.max(0, clip.start);
            const clipEnd = Math.min(voiceBuffer.duration, clip.end);
            const dur = Math.max(0.01, clipEnd - clipStart);

            const src = ctx.createBufferSource();
            src.buffer = voiceBuffer;
            src.playbackRate.value = 1; // natural speed and pitch
            const gain = ctx.createGain();
            gain.gain.setValueAtTime(0, startAt);
            gain.gain.linearRampToValueAtTime(1, startAt + FADE);
            gain.gain.setValueAtTime(1, startAt + Math.max(FADE, dur - FADE));
            gain.gain.linearRampToValueAtTime(0, startAt + dur);
            src.connect(gain);
            gain.connect(masterGain);
            src.start(startAt, clipStart, dur);
            src.stop(startAt + dur + 0.02);
            active.source = src;

            let shown = -2;
            const render = idx => {
                if (idx === shown) return;
                shown = idx;
                element.innerHTML = displayWords.map((w, i) =>
                    i === idx ? '<span style="background-color:#00000020">' + escapeHtml(w) + '</span>' : escapeHtml(w)
                ).join(' ');
            };

            const tick = () => {
                if (speechStopped) return;
                const pos = clipStart + (ctx.currentTime - startAt); // position in the recording
                let idx = -1;
                for (const w of clip.words) {
                    if (pos >= w.start) idx = w.displayIndex; else break;
                }
                if (idx >= 0) render(idx);
                if (ctx.currentTime >= startAt + dur) {
                    active.raf = 0;
                    active.source = null;
                    active.finish = null;
                    restore();
                    resolve();
                    return;
                }
                active.raf = requestAnimationFrame(tick);
            };
            active.finish = () => { restore(); resolve(); };
            active.raf = requestAnimationFrame(tick);
        });
    }

    function escapeHtml(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    return {
        load,
        play,
        stop,
        isSectionMessage,
        getSectionMap: () => sectionMap,
        unlock: getCtx
    };
})();

// Decide per message: recorded clip for received bubbles in the section, otherwise speechSynthesis.
async function speakText(element) {
    const parent = element.closest('.messages');
    if (parent && parent.classList.contains('messages--received')) {
        try {
            await VoiceClip.load();
        } catch (e) {
            // recording unavailable: behave like the original
        }
        if (speechStopped) return;
        if (VoiceClip.isSectionMessage(element)) {
            return VoiceClip.play(element);
        }
    }
    return speakTextSynth(element);
}

async function speakMessages(messagesContainer) {

    let current = messagesContainer;

    while (current && !speechStopped) {

        if (current.classList.contains("messages")) {

            const msgs = current.querySelectorAll(":scope > .message");

            for (const msg of msgs) {

                if (speechStopped) return;

                await speakText(msg);

                if (speechStopped) return;

                await delay(700);
            }
        }

        current = current.nextElementSibling;
    }

    speaking = false;
}

function stopSpeaking() {

    speechStopped = true;
    speaking = false;

    if ('speechSynthesis' in window) speechSynthesis.cancel();
    VoiceClip.stop();

    document.querySelectorAll(".message").forEach(el => {
        el.innerHTML = el.innerText;
        el.style.textDecoration = "none";
    });
}

document.addEventListener("click", function(e) {

    const message = e.target.closest(".message");

    if (!message) return;

    // Toggle
    if (speaking) {
        stopSpeaking();
        return;
    }

    speechStopped = false;
    speaking = true;

    VoiceClip.unlock();
    VoiceClip.load().catch(() => { });

    const messagesContainer = message.closest(".messages");

    speakMessages(messagesContainer);

});

window.VoiceClip = VoiceClip;
