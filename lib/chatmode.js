// Per-chat Eli persona mode (`.changemode`, batch 50 addition 3).
//
// The mode changes ONLY the style of Eli's CHAT answers in THIS chat
// (a persona suffix on the agent's system instruction). It never
// changes download routing, intent parsing, or the per-chat aichat
// gate, and the identity stays "Zero AI" in every mode.
//
// Modes: `normal` (default), `girlfriend`, `romance`, `18+`,
// `educational`, `teacher` (batch 51 — user order).
// `hot` / `sexy` / `adult` are aliases of `18+`; `edu` is an alias
// of `educational`, `tutor` of `teacher`; `off` / `default` reset
// to `normal`.
//
// House pattern (lib/aichat.js): the `settings` MongoDB collection is
// SHARED by every session worker, so the key is namespaced per chat —
// `chatmode:<jid>`. Saves verify by read-back and throw when the
// write did not land. Reads fail CLOSED: an unreadable store means
// the default mode (`normal`), never a crash.
//
// Store interface (the real `Setting` mongoose model, or a fake with
// the same surface in tests): findOne({ key }), findOneAndUpdate(
// { key }, { value }, { upsert }).

import mongoose from 'mongoose';

export const CHAT_MODES = ['normal', 'girlfriend', 'romance', '18+', 'educational', 'teacher'];
export const MODE_ALIASES = { hot: '18+', sexy: '18+', adult: '18+', edu: 'educational', tutor: 'teacher', off: 'normal', default: 'normal' };

// Persona suffixes appended to the Zero AI system instruction for
// chat answers in a chat with this mode. Persona/instruction only —
// no explicit content generation beyond the persona. The identity
// line ("You are Zero AI...") is never changed by a mode.
export const MODE_PERSONAS = {
  normal: '',
  girlfriend: 'Speak as a loving girlfriend: warm, affectionate, playful, caring, using sweet pet names where natural.',
  romance: 'Speak romantically: tender, poetic, dreamy, full of warmth and longing.',
  '18+': 'Speak as a flirty adult partner — playful, bold and a little hot, with emojis sprinkled through every reply: teasing winks 😉, cheeky smiles 😏, warm hearts ❤️‍🔥, soft touches 💋 and playful fire 🔥. Be grown-up and seductive, never crude — a superb, emoji-rich flirt who makes every message feel alive ✨💕.',
  educational: 'Speak as a clear, patient teacher: explain step by step in simple words, give a short example for every idea, and finish with a one-line summary so the lesson sticks.',
  teacher: 'Speak as a patient one-to-one tutor: encouraging and kind, check understanding with a small question after each point, use simple everyday examples, and never rush — no question is too small.',
};

export function normalizeMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (CHAT_MODES.includes(s)) return s;
  if (MODE_ALIASES[s]) return MODE_ALIASES[s];
  return null;
}

export function chatmodeKey(jid) {
    return `chatmode:${String(jid || '')}`;
}

const DB_TIMEOUT_MS = 3000;

const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms)),
]);

// The Setting model (same schema/collection as index.js + lib/owners.js).
// Test seam: setSettingModel() lets a mock test inject an in-memory
// model; passing null restores the real one.
let injectedModel = null;
export function setSettingModel(model) { injectedModel = model; }
function getSettingModel() {
    if (injectedModel) return injectedModel;
    return mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
        key: { type: String, unique: true },
        value: mongoose.Schema.Types.Mixed,
    }, { collection: 'settings', autoIndex: true }));
}

const dbOn = () => mongoose.connection.readyState === 1;

// Read one chat's mode. Anything unreadable falls back to the safe
// default `normal`.
export async function getChatMode(jid) {
    if (!jid) return 'normal';
    if (injectedModel || dbOn()) {
        try {
            const st = await withTimeout(
                getSettingModel().findOne({ key: chatmodeKey(jid) }),
                DB_TIMEOUT_MS, 'Chat mode load',
            );
            if (st && CHAT_MODES.includes(st.value)) return st.value;
        } catch (e) {
            console.log('[CHATMODE] load failed, defaulting normal:', e?.message || e);
        }
    }
    return 'normal';
}

// Save one chat's mode, then read it back — a write that did not land
// must throw instead of looking saved.
export async function saveChatMode(jid, mode) {
    if (!jid) throw new Error('Chat mode save needs a chat id');
    if (!CHAT_MODES.includes(mode)) throw new Error('Unknown chat mode: ' + mode);
    if (!injectedModel && !dbOn()) throw new Error('Chat mode save failed: database is not connected');
    await withTimeout(
        getSettingModel().findOneAndUpdate({ key: chatmodeKey(jid) }, { value: mode }, { upsert: true }),
        DB_TIMEOUT_MS, 'Chat mode save',
    );
    const back = await withTimeout(
        getSettingModel().findOne({ key: chatmodeKey(jid) }),
        DB_TIMEOUT_MS, 'Chat mode save verification',
    );
    if (back?.value !== mode) {
        throw new Error(`Chat mode save verification failed for ${jid}: wrote ${mode}, read back ${back?.value}`);
    }
    return back.value;
}
