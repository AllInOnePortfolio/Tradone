// ── Vault: encrypted, browser-local, device-only data store ────────────────
// Replaces the old app's server-side JSON-file profile (see the root
// server.js/app.js `syncProfileToServer`/`loadProfileAndRestore`) with an
// IndexedDB database encrypted at rest under a passphrase that never leaves
// this device and is never itself persisted anywhere — only a non-extractable
// AES-GCM key derived from it lives in memory, for the current tab session.
//
// Deliberately excludes tradingRules/trades — the new site has no Trading
// tab. Deliberately does NOT touch the ~20 plain-localStorage UI-preference
// keys (currency, language, etc.) — those stay unencrypted local prefs, same
// as before, since the passphrase screen itself needs to render in the
// user's saved language before the vault unlocks.
//
// Exposes a single global `Vault` object (plain script, no bundler — same
// "one big global-scope file" pattern the rest of this app uses).
const Vault = (() => {
  const DB_NAME = 'tradone';
  const DB_VERSION = 1;
  const STORE_META = 'meta';
  const STORE_PROFILE = 'profile';
  const PROFILE_RECORD_ID = 'profile';

  // A fixed plaintext, encrypted under the derived key and stored alongside
  // the salt. Unlocking re-encrypts nothing and decrypts only this — if it
  // comes back wrong (AES-GCM's authentication tag fails), the passphrase
  // was wrong. This lets "wrong passphrase" be a clean `false` return
  // instead of a thrown exception indistinguishable from real corruption.
  const CANARY_PLAINTEXT = 'tradone-vault-canary-v1';

  // OWASP's current (2023+) minimum for PBKDF2-SHA256. Costs ~0.3-0.6s on
  // typical hardware — deliberate: this is the only defense against a
  // stolen device's IndexedDB being brute-forced offline.
  const PBKDF2_ITERATIONS = 600000;

  // Every field ever stored in the `profile` record, with its default value
  // when absent (a fresh vault, or a field added after some vaults already
  // existed). Keep this list in sync with what the app actually reads/writes
  // — it's also the whitelist `saveField` validates against.
  const PROFILE_FIELDS = {
    accounts: [],
    walletAddresses: [],
    manualCryptoPositions: [],
    manualCryptoSales: [],
    expenses: [],
    customExpenseCategories: [],
    hiddenExpenseCategories: [],
    budgetGoal: null,
    budgetGoals: [],
    categoryImportance: {},
    avanzaSnapshot: null,
    paypalSnapshot: null,
    avanzaSession: null,
    paypalSession: null,
    // Live bank connections via Enable Banking — each one's session ID,
    // consent expiry, bank name/country, and its accounts (uid, masked
    // number, last balance, fetched transactions). Kept only here, in the
    // encrypted vault; the relay stores none of it.
    bankConnections: [],
    // Live expenses tab: the user's category picks per bank transaction,
    // remembered categories per transaction description, and hidden
    // transactions — { categories, rules, hidden }.
    liveExpenseSettings: null,
    // Deleted manual expense entries, restorable for 30 days —
    // [{ entry, deletedAt }].
    deletedExpenses: [],
    // The user's own names for the built-in cards (Crypto portfolio,
    // Avanza, PayPal) — { [cardId]: name }. Bank and manual accounts keep
    // their names on the account itself.
    cardNames: {},
    // Crypto: cost basis remembered per position, and coins the user hid —
    // both keyed by position ids that include wallet addresses.
    costBasisOverrides: {},
    hiddenPositionIds: []
  };

  // Mirrors the bounds the old server's sanitizeTrades (server.js:76-92)
  // enforced for trade journal entries — expenses are the one remaining
  // field here that can carry attacker-or-bug-controlled size (long notes,
  // many entries), so the same kind of backstop applies, just scoped to
  // what this build actually stores.
  const MAX_EXPENSES = 20000;
  const MAX_EXPENSE_NOTE_LENGTH = 5000;

  // Non-extractable AES-GCM key for the unlocked vault, memory-only —
  // cleared by simply reloading the page. Never written to localStorage or
  // sessionStorage. The one exception is the bank-login handover below
  // (saveHandoff): for the few minutes the browser is away at the bank, the
  // same non-extractable key object is parked in IndexedDB, tied to that
  // login's random state, single-use and expiring — so coming back from the
  // bank doesn't ask for the passphrase again.
  let sessionKey = null;
  const HANDOFF_RECORD = 'handoff';

  // Every write to the `profile` record does its own read-modify-write
  // (get the record, change one or more fields, put the whole record back)
  // — IndexedDB has no per-field update. Two such read-modify-writes
  // overlapping (e.g. several fields saved via Promise.all) would race:
  // whichever `put` lands last wins with a stale snapshot of every field
  // it didn't itself touch, silently discarding the other write. Routing
  // every read-modify-write through this chained queue serializes them —
  // each one only starts once the previous one's put has fully landed.
  let writeQueue = Promise.resolve();
  function enqueueWrite(fn) {
    const result = writeQueue.then(fn);
    // Swallow so one failed write doesn't permanently wedge the queue for
    // every write after it — the caller of enqueueWrite still sees the
    // rejection via `result`.
    writeQueue = result.catch(() => {});
    return result;
  }

  function bufToBase64(buf) {
    return btoa(String.fromCharCode(...new Uint8Array(buf)));
  }

  function base64ToBuf(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_PROFILE)) {
          db.createObjectStore(STORE_PROFILE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbGet(db, storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbPut(db, storeName, value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).put(value);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  async function deriveKey(passphrase, saltBuf) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey(
      'raw',
      enc.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: saltBuf, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false, // non-extractable — the raw key material can never be read back out
      ['encrypt', 'decrypt']
    );
  }

  // Every encrypted field gets its own random 12-byte IV (AES-GCM's
  // recommended size) rather than reusing one per vault — reusing an IV
  // with the same key breaks AES-GCM's confidentiality guarantee outright.
  async function encryptValue(key, value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const enc = new TextEncoder();
    const plaintext = enc.encode(JSON.stringify(value));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    return { iv: bufToBase64(iv), data: bufToBase64(ciphertext) };
  }

  async function decryptValue(key, encrypted) {
    const iv = new Uint8Array(base64ToBuf(encrypted.iv));
    const plaintextBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, base64ToBuf(encrypted.data));
    return JSON.parse(new TextDecoder().decode(plaintextBuf));
  }

  function requireUnlocked() {
    if (!sessionKey) throw new Error('Vault is locked — call unlockVault() first.');
  }

  async function hasExistingVault() {
    const db = await openDatabase();
    const saltRecord = await idbGet(db, STORE_META, 'salt');
    return !!saltRecord;
  }

  // Bounds an expenses array the same defensive way the old server's
  // sanitizeTrades bounded trades — this is the client's own last line of
  // defense now that there's no server in the write path at all.
  function sanitizeExpenses(rawExpenses) {
    if (!Array.isArray(rawExpenses)) return [];
    return rawExpenses.slice(0, MAX_EXPENSES).map((e) => ({
      id: typeof e?.id === 'string' ? e.id : crypto.randomUUID(),
      type: e?.type === 'earning' ? 'earning' : 'expense',
      category: typeof e?.category === 'string' ? e.category.slice(0, 80) : 'other',
      description: typeof e?.description === 'string' ? e.description.slice(0, 200) : '',
      amount: Number.isFinite(e?.amount) ? e.amount : 0,
      // The exact figure/currency this entry was originally typed in —
      // kept alongside the canonical USD `amount` purely so it can be
      // echoed back exactly if the display currency is ever switched back
      // to this one, instead of showing a value round-tripped through USD
      // (which picks up rounding and exchange-rate drift). Optional: older
      // entries from before this existed just fall back to the USD figure.
      amountOriginal: Number.isFinite(e?.amountOriginal) ? e.amountOriginal : null,
      amountCurrency: typeof e?.amountCurrency === 'string' ? e.amountCurrency.slice(0, 10) : null,
      date: typeof e?.date === 'string' ? e.date.slice(0, 10) : '',
      accountId: typeof e?.accountId === 'string' ? e.accountId : null,
      notes: typeof e?.notes === 'string' ? e.notes.slice(0, MAX_EXPENSE_NOTE_LENGTH) : undefined,
      createdAt: typeof e?.createdAt === 'string' ? e.createdAt : new Date().toISOString()
    }));
  }

  // Clamps every numeric input to a finite, non-negative value and every
  // enum-like field to a known option, same spirit as sanitizeExpenses above
  // — this is real financial data a corrupted/tampered record shouldn't be
  // able to turn into a NaN/Infinity that breaks the budget math downstream.
  // `id`/`name` are only meaningful once a goal lives inside the
  // `budgetGoals` array (see sanitizeBudgetGoals) — kept optional here so
  // this same function still sanitizes a legacy single `budgetGoal` record
  // that predates both fields.
  function sanitizeBudgetGoal(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
    const numOrNull = (v) => (v == null ? null : num(v));
    const categoryBudget = {};
    if (raw.manualCategoryBudget && typeof raw.manualCategoryBudget === 'object') {
      for (const [key, val] of Object.entries(raw.manualCategoryBudget)) {
        if (typeof key === 'string') categoryBudget[key.slice(0, 80)] = num(val);
      }
    }
    // Same "remember exactly what was typed" idea as sanitizeExpenses'
    // amountOriginal/amountCurrency — every currency figure on a goal is
    // entered in one sitting under whatever the display currency was at
    // the time, so one shared entryCurrency covers all of them rather than
    // tracking a currency per field.
    const categoryBudgetOriginal = {};
    if (raw.manualCategoryBudgetOriginal && typeof raw.manualCategoryBudgetOriginal === 'object') {
      for (const [key, val] of Object.entries(raw.manualCategoryBudgetOriginal)) {
        if (typeof key === 'string') categoryBudgetOriginal[key.slice(0, 80)] = num(val);
      }
    }
    return {
      id: typeof raw.id === 'string' ? raw.id : crypto.randomUUID(),
      name: typeof raw.name === 'string' ? raw.name.slice(0, 80) : '',
      targetAmount: num(raw.targetAmount),
      solveMode: raw.solveMode === 'byRate' ? 'byRate' : 'byDate',
      deadline: typeof raw.deadline === 'string' ? raw.deadline.slice(0, 10) : null,
      contributionAmount: raw.contributionAmount == null ? null : num(raw.contributionAmount),
      contributionPeriod: raw.contributionPeriod === 'month' ? 'month' : 'week',
      dataSource: raw.dataSource === 'manual' ? 'manual' : 'tracked',
      historyWindowMonths: [1, 3, 6].includes(raw.historyWindowMonths) ? raw.historyWindowMonths : 3,
      manualIncome: raw.manualIncome == null ? null : num(raw.manualIncome),
      manualCategoryBudget: Object.keys(categoryBudget).length ? categoryBudget : null,
      entryCurrency: typeof raw.entryCurrency === 'string' ? raw.entryCurrency.slice(0, 10) : null,
      targetAmountOriginal: numOrNull(raw.targetAmountOriginal),
      contributionAmountOriginal: numOrNull(raw.contributionAmountOriginal),
      manualIncomeOriginal: numOrNull(raw.manualIncomeOriginal),
      manualCategoryBudgetOriginal: Object.keys(categoryBudgetOriginal).length ? categoryBudgetOriginal : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString()
    };
  }

  const MAX_BUDGET_GOALS = 50;

  function sanitizeBudgetGoals(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, MAX_BUDGET_GOALS).map(sanitizeBudgetGoal).filter(Boolean);
  }

  // One importance level (1-5) per expense category value — a plain object,
  // not keyed by a MAX-sized array, so the only real guard needed is a cap
  // on how many distinct keys get stored (matches the category count this
  // app could plausibly ever have, with generous headroom for custom ones).
  const MAX_CATEGORY_IMPORTANCE_ENTRIES = 500;

  function sanitizeCategoryImportance(raw) {
    if (!raw || typeof raw !== 'object') return {};
    const result = {};
    for (const [key, val] of Object.entries(raw).slice(0, MAX_CATEGORY_IMPORTANCE_ENTRIES)) {
      if (typeof key !== 'string') continue;
      const level = Math.round(Number(val));
      if (Number.isFinite(level) && level >= 1 && level <= 5) result[key.slice(0, 80)] = level;
    }
    return result;
  }

  function sanitizeField(name, value) {
    if (name === 'expenses') return sanitizeExpenses(value);
    if (name === 'budgetGoal') return sanitizeBudgetGoal(value);
    if (name === 'budgetGoals') return sanitizeBudgetGoals(value);
    if (name === 'categoryImportance') return sanitizeCategoryImportance(value);
    if (Array.isArray(PROFILE_FIELDS[name])) return Array.isArray(value) ? value : [];
    return value;
  }

  // Creates a brand-new, empty vault. Throws if one already exists for this
  // origin — callers must check hasExistingVault() first (the boot flow
  // branches on this instead of silently overwriting).
  async function createVault(passphrase) {
    if (!passphrase || passphrase.length < 8) {
      throw new Error('Passphrase must be at least 8 characters.');
    }
    const db = await openDatabase();
    if (await idbGet(db, STORE_META, 'salt')) {
      throw new Error('A vault already exists — unlock it instead of creating a new one.');
    }

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(passphrase, salt);
    const canary = await encryptValue(key, CANARY_PLAINTEXT);

    await idbPut(db, STORE_META, { key: 'salt', value: bufToBase64(salt) });
    await idbPut(db, STORE_META, { key: 'canary', value: canary });
    await idbPut(db, STORE_META, { key: 'schemaVersion', value: 1 });

    const emptyProfile = { id: PROFILE_RECORD_ID };
    for (const [field, defaultValue] of Object.entries(PROFILE_FIELDS)) {
      emptyProfile[field] = await encryptValue(key, defaultValue);
    }
    await idbPut(db, STORE_PROFILE, emptyProfile);

    sessionKey = key;
    return true;
  }

  // Attempts to unlock an existing vault. Returns false (not a throw) on a
  // wrong passphrase — see CANARY_PLAINTEXT above for why that distinction
  // matters. Any other failure (no vault at all, IndexedDB unavailable)
  // still throws, since those aren't "try again" situations.
  async function unlockVault(passphrase) {
    const db = await openDatabase();
    const saltRecord = await idbGet(db, STORE_META, 'salt');
    if (!saltRecord) throw new Error('No vault exists yet — call createVault() first.');
    const canaryRecord = await idbGet(db, STORE_META, 'canary');

    const salt = base64ToBuf(saltRecord.value);
    const key = await deriveKey(passphrase, salt);

    try {
      const decoded = await decryptValue(key, canaryRecord.value);
      if (decoded !== CANARY_PLAINTEXT) return false;
    } catch {
      // AES-GCM's authentication tag check throws on any wrong key —
      // this is the expected shape of "wrong passphrase", not an error.
      return false;
    }

    sessionKey = key;
    return true;
  }

  // Waits for every queued write to finish (each one still needs the key
  // to encrypt), then forgets the key.
  async function lockVault() {
    await writeQueue;
    sessionKey = null;
    await clearHandoff().catch(() => {});
  }

  function idbDelete(db, storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  // Bank-login handover. Called right before the page leaves for a bank's
  // login: stores the unlocked vault's key object — still non-extractable,
  // so its raw bytes can't be read out even from here — together with the
  // login's random `tag` (its OAuth state) and an expiry.
  async function saveHandoff(tag, ttlMs) {
    requireUnlocked();
    const db = await openDatabase();
    await idbPut(db, STORE_META, { key: HANDOFF_RECORD, value: { cryptoKey: sessionKey, tag, expiresAt: Date.now() + ttlMs } });
  }

  // On the way back: unlocks with the stored key only if the tag matches the
  // state the bank sent back and it hasn't expired. The record is deleted
  // first, whatever the outcome, so it can be used at most once.
  async function resumeFromHandoff(tag) {
    const db = await openDatabase();
    const record = await idbGet(db, STORE_META, HANDOFF_RECORD);
    await idbDelete(db, STORE_META, HANDOFF_RECORD);
    const h = record?.value;
    if (!h || !tag || h.tag !== tag || !(h.expiresAt > Date.now()) || !(h.cryptoKey instanceof CryptoKey)) return false;
    const canaryRecord = await idbGet(db, STORE_META, 'canary');
    try {
      if (await decryptValue(h.cryptoKey, canaryRecord.value) !== CANARY_PLAINTEXT) return false;
    } catch {
      return false;
    }
    sessionKey = h.cryptoKey;
    return true;
  }

  async function clearHandoff() {
    const db = await openDatabase();
    await idbDelete(db, STORE_META, HANDOFF_RECORD);
  }

  function isUnlocked() {
    return !!sessionKey;
  }

  // Decrypts every field in the profile record and returns them as one
  // plain object, e.g. { accounts: [...], expenses: [...], ... } — the
  // same shape the old app's loadProfileAndRestore populated its client-side
  // variables from.
  async function loadAllFields() {
    requireUnlocked();
    const db = await openDatabase();
    const record = await idbGet(db, STORE_PROFILE, PROFILE_RECORD_ID);
    if (!record) throw new Error('Vault has no profile record — it may be corrupted.');

    const result = {};
    for (const field of Object.keys(PROFILE_FIELDS)) {
      result[field] = record[field] ? await decryptValue(sessionKey, record[field]) : PROFILE_FIELDS[field];
    }
    return result;
  }

  // Re-encrypts and writes back just one field — every other field's
  // ciphertext is untouched, so saving one edited expense never requires
  // touching e.g. avanzaSnapshot or accounts. Queued (see enqueueWrite)
  // so it can never race another saveField/saveFields call.
  function saveField(name, value) {
    return saveFields({ [name]: value });
  }

  // Re-encrypts and writes back several fields in one read-modify-write —
  // the atomic version saveField itself is built on. Always use this (not
  // several parallel saveField calls) when writing more than one field at
  // once — see the enqueueWrite comment above for exactly what goes wrong
  // otherwise.
  function saveFields(fields) {
    requireUnlocked();
    for (const name of Object.keys(fields)) {
      if (!(name in PROFILE_FIELDS)) throw new Error(`Unknown vault field "${name}".`);
    }
    return enqueueWrite(async () => {
      const db = await openDatabase();
      const record = (await idbGet(db, STORE_PROFILE, PROFILE_RECORD_ID)) || { id: PROFILE_RECORD_ID };
      for (const [name, value] of Object.entries(fields)) {
        record[name] = await encryptValue(sessionKey, sanitizeField(name, value));
      }
      await idbPut(db, STORE_PROFILE, record);
    });
  }

  // Decrypts everything and returns a plain JSON string — the basis for
  // both the one-time import-from-old-app flow (writes each field via
  // saveField after createVault) and the "download an unencrypted backup"
  // feature (see the plan: recommended given a lost passphrase means lost
  // data, with no server-side recovery possible by design).
  async function exportProfileJson() {
    const fields = await loadAllFields();
    return JSON.stringify(fields, null, 2);
  }

  // Writes every recognized field from a plain object (e.g. parsed from an
  // export, or from the old app's GET /api/account/profile response) into
  // the just-created vault. Unknown fields (like the old app's
  // tradingRules/trades) are silently ignored — this build has no Trading
  // tab to receive them.
  async function importProfileFields(fields) {
    requireUnlocked();
    const toSave = {};
    for (const name of Object.keys(PROFILE_FIELDS)) {
      if (name in fields) toSave[name] = fields[name];
    }
    await saveFields(toSave);
  }

  // Backup format tag, bumped only if the raw record shape below ever
  // changes — importBackup refuses anything that doesn't match, rather
  // than guessing at an incompatible shape.
  const BACKUP_FORMAT = 'tradone-vault-backup-v1';

  // Exports the vault's raw records (salt, canary, schema version, and the
  // still-encrypted profile record) exactly as stored — nothing is ever
  // decrypted here, so this never touches the passphrase or derived key,
  // and doesn't even require the vault to be unlocked. The resulting file
  // is exactly as secure as the vault itself: useless without the same
  // passphrase, on any device — a deliberate choice over a cloud-synced
  // account so no server ever holds even encrypted copies of user data.
  async function exportBackup() {
    const db = await openDatabase();
    const salt = await idbGet(db, STORE_META, 'salt');
    if (!salt) throw new Error('No vault exists yet — nothing to back up.');
    const canary = await idbGet(db, STORE_META, 'canary');
    const schemaVersion = await idbGet(db, STORE_META, 'schemaVersion');
    const profile = await idbGet(db, STORE_PROFILE, PROFILE_RECORD_ID);
    return { format: BACKUP_FORMAT, salt, canary, schemaVersion, profile };
  }

  // Writes a previously-exported backup's raw records directly into this
  // device's vault storage, moving a vault device-to-device without ever
  // decrypting anything here either — the same passphrase that worked on
  // the original device unlocks it here too, since the salt/canary/profile
  // ciphertext are copied verbatim. Only usable when no vault exists yet on
  // this device, same "don't silently overwrite" rule createVault follows.
  async function importBackup(backup) {
    if (!backup || backup.format !== BACKUP_FORMAT) {
      throw new Error('Not a recognized Tradone vault backup file.');
    }
    const db = await openDatabase();
    if (await idbGet(db, STORE_META, 'salt')) {
      throw new Error('A vault already exists on this device — restoring would overwrite it.');
    }
    await idbPut(db, STORE_META, backup.salt);
    await idbPut(db, STORE_META, backup.canary);
    await idbPut(db, STORE_META, backup.schemaVersion);
    await idbPut(db, STORE_PROFILE, backup.profile);
  }

  return {
    hasExistingVault,
    createVault,
    unlockVault,
    lockVault,
    isUnlocked,
    saveHandoff,
    resumeFromHandoff,
    clearHandoff,
    loadAllFields,
    saveField,
    saveFields,
    exportProfileJson,
    importProfileFields,
    exportBackup,
    importBackup,
    PROFILE_FIELDS
  };
})();
