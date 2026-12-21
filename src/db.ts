import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { storedAmbience, type AmbiencePreset } from "./calls/ambience.js";
import type { CallerIdSource } from "./calls/caller-id.js";
import type { CallOutcome, CallStatus } from "./calls/state.js";
import type { CallMode, CallType, VoicemailBehavior } from "./calls/personal.js";
import type { TransferStatus } from "./calls/transfer.js";

export interface CallRecord {
  id: string;
  idempotencyKey: string | null;
  leadName: string;
  phone: string;
  timezone: string;
  notes: string | null;
  consentTimestamp: string;
  consentSource: string;
  consentText: string | null;
  status: CallStatus;
  outcome: CallOutcome | null;
  outcomeDetail: string | null;
  refusalCode: string | null;
  fromNumber: string | null;
  callerIdSource: CallerIdSource | null;
  twilioCallSid: string | null;
  streamToken: string | null;
  answeredBy: string | null;
  callbackTime: string | null;
  productInterest: string | null;
  nationalDnc: string | null;
  startedAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  error: string | null;
  transferStatus: TransferStatus | null;
  transferTo: string | null;
  transferDetail: string | null;
  transferAttemptedAt: string | null;
  callType: CallType;
  recipient: string | null;
  onBehalfOf: string | null;
  goal: string | null;
  authority: string | null;
  voice: string | null;
  voicemailBehavior: VoicemailBehavior | null;
  voicemailMessage: string | null;
  language: string | null;
  allowTransfer: boolean;
  maxDurationSeconds: number | null;
  outcomeSummary: string | null;
  greeting: string | null;
  hangupReason: string | null;
  clientRelationship: string | null;
  recordingSid: string | null;
  recordingUrl: string | null;
  recordingStatus: string | null;
  recordingDurationSeconds: number | null;
  recordingAccessToken: string | null;
  recordingAccessExpiresAt: string | null;
  screenerMessage: string | null;
  screenerPhrase: string | null;
  screenerResult: string | null;
  salesOverride: boolean;
  salesOverrideReason: string | null;
  salesOverrideRule: string | null;
  callMode: CallMode;
  /** JSON of the checked client_context. Kept only when HUMAN_STYLE_ENABLED is on. Never logged or listed. */
  clientContext: string | null;
  /**
   * BOB_AMBIENCE_PRESETS_ENABLED: the background a personal call asked for, or with the presets on, the last one kept
   * for its number. Absent when it has none (home), so a call with none is the record it was before the column.
   */
  ambience?: AmbiencePreset;
  createdAt: string;
  updatedAt: string;
}

export interface TranscriptLine {
  id: number;
  callId: string;
  speaker: "assistant" | "lead" | "system" | "screener" | "owner";
  text: string;
  itemId: string | null;
  createdAt: string;
}

export interface DncEntry {
  phone: string;
  reason: string;
  source: string;
  callId: string | null;
  createdAt: string;
}

export type CallPatch = Partial<
  Omit<CallRecord, "id" | "createdAt" | "leadName" | "phone" | "timezone" | "consentTimestamp" | "consentSource">
>;

const COLUMNS: Record<keyof CallPatch, string> = {
  idempotencyKey: "idempotency_key",
  notes: "notes",
  consentText: "consent_text",
  status: "status",
  outcome: "outcome",
  outcomeDetail: "outcome_detail",
  refusalCode: "refusal_code",
  fromNumber: "from_number",
  callerIdSource: "caller_id_source",
  twilioCallSid: "twilio_call_sid",
  streamToken: "stream_token",
  answeredBy: "answered_by",
  callbackTime: "callback_time",
  productInterest: "product_interest",
  nationalDnc: "national_dnc",
  startedAt: "started_at",
  answeredAt: "answered_at",
  endedAt: "ended_at",
  durationSeconds: "duration_seconds",
  error: "error",
  transferStatus: "transfer_status",
  transferTo: "transfer_to",
  transferDetail: "transfer_detail",
  transferAttemptedAt: "transfer_attempted_at",
  callType: "call_type",
  recipient: "recipient",
  onBehalfOf: "on_behalf_of",
  goal: "goal",
  authority: "authority",
  voice: "voice",
  voicemailBehavior: "voicemail_behavior",
  voicemailMessage: "voicemail_message",
  language: "language",
  allowTransfer: "allow_transfer",
  maxDurationSeconds: "max_duration_seconds",
  outcomeSummary: "outcome_summary",
  greeting: "greeting",
  hangupReason: "hangup_reason",
  clientRelationship: "client_relationship",
  recordingSid: "recording_sid",
  recordingUrl: "recording_url",
  recordingStatus: "recording_status",
  recordingDurationSeconds: "recording_duration_seconds",
  recordingAccessToken: "recording_access_token",
  recordingAccessExpiresAt: "recording_access_expires_at",
  screenerMessage: "screener_message",
  screenerPhrase: "screener_phrase",
  screenerResult: "screener_result",
  salesOverride: "sales_override",
  salesOverrideReason: "sales_override_reason",
  salesOverrideRule: "sales_override_rule",
  callMode: "call_mode",
  clientContext: "client_context",
  ambience: "ambience",
  updatedAt: "updated_at",
};

interface CallSql {
  id: string;
  idempotency_key: string | null;
  lead_name: string;
  phone: string;
  timezone: string;
  notes: string | null;
  consent_timestamp: string;
  consent_source: string;
  consent_text: string | null;
  status: CallStatus;
  outcome: CallOutcome | null;
  outcome_detail: string | null;
  refusal_code: string | null;
  from_number: string | null;
  caller_id_source: CallerIdSource | null;
  twilio_call_sid: string | null;
  stream_token: string | null;
  answered_by: string | null;
  callback_time: string | null;
  product_interest: string | null;
  national_dnc: string | null;
  started_at: string | null;
  answered_at: string | null;
  ended_at: string | null;
  duration_seconds: number | null;
  error: string | null;
  transfer_status: TransferStatus | null;
  transfer_to: string | null;
  transfer_detail: string | null;
  transfer_attempted_at: string | null;
  call_type: string | null;
  recipient: string | null;
  on_behalf_of: string | null;
  goal: string | null;
  authority: string | null;
  voice: string | null;
  voicemail_behavior: string | null;
  voicemail_message: string | null;
  language: string | null;
  allow_transfer: number | null;
  max_duration_seconds: number | null;
  outcome_summary: string | null;
  greeting: string | null;
  hangup_reason: string | null;
  client_relationship: string | null;
  recording_sid: string | null;
  recording_url: string | null;
  recording_status: string | null;
  recording_duration_seconds: number | null;
  recording_access_token: string | null;
  recording_access_expires_at: string | null;
  screener_message: string | null;
  screener_phrase: string | null;
  screener_result: string | null;
  sales_override: number | null;
  sales_override_reason: string | null;
  sales_override_rule: string | null;
  call_mode: string | null;
  client_context: string | null;
  ambience: string | null;
  created_at: string;
  updated_at: string;
}

function mapCall(row: CallSql): CallRecord {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    leadName: row.lead_name,
    phone: row.phone,
    timezone: row.timezone,
    notes: row.notes,
    consentTimestamp: row.consent_timestamp,
    consentSource: row.consent_source,
    consentText: row.consent_text,
    status: row.status,
    outcome: row.outcome,
    outcomeDetail: row.outcome_detail,
    refusalCode: row.refusal_code,
    fromNumber: row.from_number,
    callerIdSource: row.caller_id_source,
    twilioCallSid: row.twilio_call_sid,
    streamToken: row.stream_token,
    answeredBy: row.answered_by,
    callbackTime: row.callback_time,
    productInterest: row.product_interest,
    nationalDnc: row.national_dnc,
    startedAt: row.started_at,
    answeredAt: row.answered_at,
    endedAt: row.ended_at,
    durationSeconds: row.duration_seconds,
    error: row.error,
    transferStatus: row.transfer_status,
    transferTo: row.transfer_to,
    transferDetail: row.transfer_detail,
    transferAttemptedAt: row.transfer_attempted_at,
    callType: row.call_type === "personal" ? "personal" : row.call_type === "client_service" ? "client_service" : "lead",
    recipient: row.recipient,
    onBehalfOf: row.on_behalf_of,
    goal: row.goal,
    authority: row.authority,
    voice: row.voice,
    voicemailBehavior: row.voicemail_behavior === "leave_message" ? "leave_message" : row.voicemail_behavior === "end" ? "end" : null,
    voicemailMessage: row.voicemail_message,
    language: row.language,
    allowTransfer: row.allow_transfer == null ? row.call_type === "lead" : Boolean(row.allow_transfer),
    maxDurationSeconds: row.max_duration_seconds,
    outcomeSummary: row.outcome_summary,
    greeting: row.greeting,
    hangupReason: row.hangup_reason,
    clientRelationship: row.client_relationship,
    recordingSid: row.recording_sid,
    recordingUrl: row.recording_url,
    recordingStatus: row.recording_status,
    recordingDurationSeconds: row.recording_duration_seconds,
    recordingAccessToken: row.recording_access_token,
    recordingAccessExpiresAt: row.recording_access_expires_at,
    screenerMessage: row.screener_message ?? null,
    screenerPhrase: row.screener_phrase ?? null,
    screenerResult: row.screener_result ?? null,
    salesOverride: row.sales_override === 1,
    salesOverrideReason: row.sales_override_reason ?? null,
    salesOverrideRule: row.sales_override_rule ?? null,
    callMode: row.call_mode === "phone_tree" ? "phone_tree" : "person",
    clientContext: row.client_context ?? null,
    ...ambienceOf(row.ambience),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The ambience field of a record: there only when the call has one. */
function ambienceOf(value: unknown): { ambience?: AmbiencePreset } {
  const ambience = storedAmbience(value);
  return ambience ? { ambience } : {};
}

export class Store {
  private readonly db: Database.Database;

  constructor(filename: string) {
    if (filename !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
    }
    this.db = new Database(filename);
    this.db.pragma("foreign_keys = ON");
    if (filename !== ":memory:") this.db.pragma("journal_mode = WAL");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS calls (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        lead_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        timezone TEXT NOT NULL,
        notes TEXT,
        consent_timestamp TEXT NOT NULL,
        consent_source TEXT NOT NULL,
        consent_text TEXT,
        status TEXT NOT NULL,
        outcome TEXT,
        outcome_detail TEXT,
        refusal_code TEXT,
        from_number TEXT,
        caller_id_source TEXT,
        twilio_call_sid TEXT,
        stream_token TEXT,
        answered_by TEXT,
        callback_time TEXT,
        product_interest TEXT,
        national_dnc TEXT,
        started_at TEXT,
        answered_at TEXT,
        ended_at TEXT,
        duration_seconds INTEGER,
        error TEXT,
        transfer_status TEXT,
        transfer_to TEXT,
        transfer_detail TEXT,
        transfer_attempted_at TEXT,
        call_type TEXT NOT NULL DEFAULT 'lead',
        recipient TEXT,
        on_behalf_of TEXT,
        goal TEXT,
        authority TEXT,
        voice TEXT,
        voicemail_behavior TEXT,
        voicemail_message TEXT,
        language TEXT,
        allow_transfer INTEGER NOT NULL DEFAULT 1,
        max_duration_seconds INTEGER,
        outcome_summary TEXT,
        greeting TEXT,
        hangup_reason TEXT,
        client_relationship TEXT,
        recording_sid TEXT,
        recording_url TEXT,
        recording_status TEXT,
        recording_duration_seconds INTEGER,
        recording_access_token TEXT,
        recording_access_expires_at TEXT,
        screener_message TEXT,
        screener_phrase TEXT,
        screener_result TEXT,
        sales_override INTEGER,
        sales_override_reason TEXT,
        sales_override_rule TEXT,
        call_mode TEXT,
        client_context TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calls_phone ON calls(phone);
      CREATE INDEX IF NOT EXISTS idx_calls_created ON calls(created_at);
      CREATE INDEX IF NOT EXISTS idx_calls_sid ON calls(twilio_call_sid);
      CREATE TABLE IF NOT EXISTS transcript_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
        speaker TEXT NOT NULL,
        text TEXT NOT NULL,
        item_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_transcript_call ON transcript_lines(call_id, id);
      CREATE INDEX IF NOT EXISTS idx_transcript_item ON transcript_lines(call_id, item_id);
      CREATE TABLE IF NOT EXISTS call_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      );
    `);
    this.ensureColumn("calls", "transfer_status", "transfer_status TEXT");
    this.ensureColumn("calls", "transfer_to", "transfer_to TEXT");
    this.ensureColumn("calls", "transfer_detail", "transfer_detail TEXT");
    this.ensureColumn("calls", "transfer_attempted_at", "transfer_attempted_at TEXT");
    this.ensureColumn("calls", "call_type", "call_type TEXT NOT NULL DEFAULT 'lead'");
    this.ensureColumn("calls", "recipient", "recipient TEXT");
    this.ensureColumn("calls", "on_behalf_of", "on_behalf_of TEXT");
    this.ensureColumn("calls", "goal", "goal TEXT");
    this.ensureColumn("calls", "authority", "authority TEXT");
    this.ensureColumn("calls", "voice", "voice TEXT");
    this.ensureColumn("calls", "voicemail_behavior", "voicemail_behavior TEXT");
    this.ensureColumn("calls", "voicemail_message", "voicemail_message TEXT");
    this.ensureColumn("calls", "language", "language TEXT");
    this.ensureColumn("calls", "allow_transfer", "allow_transfer INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("calls", "max_duration_seconds", "max_duration_seconds INTEGER");
    this.ensureColumn("calls", "outcome_summary", "outcome_summary TEXT");
    this.ensureColumn("calls", "greeting", "greeting TEXT");
    this.ensureColumn("calls", "hangup_reason", "hangup_reason TEXT");
    this.ensureColumn("calls", "client_relationship", "client_relationship TEXT");
    this.ensureColumn("calls", "recording_sid", "recording_sid TEXT");
    this.ensureColumn("calls", "recording_url", "recording_url TEXT");
    this.ensureColumn("calls", "recording_status", "recording_status TEXT");
    this.ensureColumn("calls", "recording_duration_seconds", "recording_duration_seconds INTEGER");
    this.ensureColumn("calls", "recording_access_token", "recording_access_token TEXT");
    this.ensureColumn("calls", "recording_access_expires_at", "recording_access_expires_at TEXT");
    this.ensureColumn("calls", "screener_message", "screener_message TEXT");
    this.ensureColumn("calls", "screener_phrase", "screener_phrase TEXT");
    this.ensureColumn("calls", "screener_result", "screener_result TEXT");
    this.ensureColumn("calls", "sales_override", "sales_override INTEGER");
    this.ensureColumn("calls", "sales_override_reason", "sales_override_reason TEXT");
    this.ensureColumn("calls", "sales_override_rule", "sales_override_rule TEXT");
    this.ensureColumn("calls", "call_mode", "call_mode TEXT");
    this.ensureColumn("calls", "client_context", "client_context TEXT");
    this.ensureColumn("calls", "ambience", "ambience TEXT");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS portal_credentials (
        id TEXT PRIMARY KEY,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL,
        transports TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS portal_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dnc (
        phone TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        source TEXT NOT NULL,
        call_id TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  private ensureColumn(table: string, name: string, ddl: string): void {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!rows.some((row) => row.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  }

  ping(): void {
    this.db.prepare("SELECT 1").get();
  }

  insertCall(call: CallRecord): void {
    this.db
      .prepare(
        `INSERT INTO calls (
          id, idempotency_key, lead_name, phone, timezone, notes,
          consent_timestamp, consent_source, consent_text, status, outcome,
          outcome_detail, refusal_code, from_number, caller_id_source,
          twilio_call_sid, stream_token, answered_by, callback_time,
          product_interest, national_dnc, started_at, answered_at, ended_at,
          duration_seconds, error, transfer_status, transfer_to, transfer_detail,
          transfer_attempted_at, call_type, recipient, on_behalf_of, goal, authority,
          voice, voicemail_behavior, voicemail_message, language, allow_transfer,
          max_duration_seconds, outcome_summary, greeting, hangup_reason, client_relationship,
          recording_sid, recording_url, recording_status, recording_duration_seconds,
          recording_access_token, recording_access_expires_at,
          screener_message, screener_phrase, screener_result,
          sales_override, sales_override_reason, sales_override_rule, call_mode, client_context, ambience,
          created_at, updated_at
        ) VALUES (
          @id, @idempotencyKey, @leadName, @phone, @timezone, @notes,
          @consentTimestamp, @consentSource, @consentText, @status, @outcome,
          @outcomeDetail, @refusalCode, @fromNumber, @callerIdSource,
          @twilioCallSid, @streamToken, @answeredBy, @callbackTime,
          @productInterest, @nationalDnc, @startedAt, @answeredAt, @endedAt,
          @durationSeconds, @error, @transferStatus, @transferTo, @transferDetail,
          @transferAttemptedAt, @callType, @recipient, @onBehalfOf, @goal, @authority,
          @voice, @voicemailBehavior, @voicemailMessage, @language, @allowTransfer,
          @maxDurationSeconds, @outcomeSummary, @greeting, @hangupReason, @clientRelationship,
          @recordingSid, @recordingUrl, @recordingStatus, @recordingDurationSeconds,
          @recordingAccessToken, @recordingAccessExpiresAt,
          @screenerMessage, @screenerPhrase, @screenerResult,
          @salesOverride, @salesOverrideReason, @salesOverrideRule, @callMode, @clientContext, @ambience,
          @createdAt, @updatedAt
        )`,
      )
      .run({
        ...{
          recordingSid: null,
          recordingUrl: null,
          recordingStatus: null,
          recordingDurationSeconds: null,
          recordingAccessToken: null,
          recordingAccessExpiresAt: null,
          screenerMessage: null,
          screenerPhrase: null,
          screenerResult: null,
          salesOverrideReason: null,
          salesOverrideRule: null,
          clientContext: null,
          ambience: null,
        },
        ...call,
        allowTransfer: call.allowTransfer ? 1 : 0,
        salesOverride: call.salesOverride ? 1 : 0,
        callMode: call.callMode === "phone_tree" ? "phone_tree" : "person",
      });
  }

  updateCall(id: string, patch: CallPatch): CallRecord | null {
    const sets: string[] = [];
    const values: Record<string, unknown> = { id };
    for (const key of Object.keys(patch) as (keyof CallPatch)[]) {
      const column = COLUMNS[key];
      if (!column || key === "updatedAt") continue;
      sets.push(`${column} = @${key}`);
      values[key] = patch[key] ?? null;
    }
    sets.push("updated_at = @updatedAt");
    values.updatedAt = new Date().toISOString();
    if (sets.length === 1 && Object.keys(patch).length === 0) return this.getCall(id);
    this.db.prepare(`UPDATE calls SET ${sets.join(", ")} WHERE id = @id`).run(values);
    return this.getCall(id);
  }

  getCall(id: string): CallRecord | null {
    const row = this.db.prepare("SELECT * FROM calls WHERE id = ?").get(id) as CallSql | undefined;
    return row ? mapCall(row) : null;
  }

  getCallBySid(sid: string): CallRecord | null {
    const row = this.db.prepare("SELECT * FROM calls WHERE twilio_call_sid = ?").get(sid) as
      | CallSql
      | undefined;
    return row ? mapCall(row) : null;
  }

  getCallByIdempotency(key: string): CallRecord | null {
    const row = this.db.prepare("SELECT * FROM calls WHERE idempotency_key = ?").get(key) as
      | CallSql
      | undefined;
    return row ? mapCall(row) : null;
  }

  listCalls(filter: { limit: number; outcome?: string; status?: string; type?: string }): CallRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.outcome) {
      where.push("outcome = ?");
      params.push(filter.outcome);
    }
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.type) {
      where.push("call_type = ?");
      params.push(filter.type);
    }
    const sql = `SELECT * FROM calls ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
    params.push(filter.limit);
    const rows = this.db.prepare(sql).all(...params) as CallSql[];
    return rows.map(mapCall);
  }

  countCallsSince(iso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM calls
         WHERE created_at >= ? AND status != 'refused'`,
      )
      .get(iso) as { n: number };
    return row.n;
  }

  /** Placed or dialed overrides in a rolling window. Refused attempts do not count. */
  countPhoneTreeSince(iso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM calls
         WHERE call_mode = 'phone_tree' AND status != 'refused' AND created_at >= ?`,
      )
      .get(iso) as { n: number };
    return row.n;
  }

  countSalesOverridesSince(iso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM calls
         WHERE sales_override = 1 AND status != 'refused' AND created_at >= ?`,
      )
      .get(iso) as { n: number };
    return row.n;
  }

  countActiveCalls(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM calls
         WHERE status IN ('queued', 'dialing', 'ringing', 'in_progress')`,
      )
      .get() as { n: number };
    return row.n;
  }

  listActiveCalls(): CallRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM calls
         WHERE status IN ('queued', 'dialing', 'ringing', 'in_progress')
         ORDER BY created_at ASC`,
      )
      .all() as CallSql[];
    return rows.map(mapCall);
  }

  /**
   * BOB_AMBIENCE_PRESETS_ENABLED: the background asked for on the latest person call to this number that had one, refused
   * or unanswered ones included, so a retry sounds the same. A phone tree never plays one, so its ambience does not count.
   */
  lastAmbienceTo(phone: string): AmbiencePreset | null {
    const row = this.db
      .prepare(
        `SELECT ambience FROM calls
         WHERE phone = ? AND ambience IS NOT NULL AND COALESCE(call_mode, 'person') != 'phone_tree'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(phone) as { ambience: string } | undefined;
    return row ? storedAmbience(row.ambience) : null;
  }

  findActiveCallTo(phone: string): CallRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM calls
         WHERE phone = ? AND status IN ('queued', 'dialing', 'ringing', 'in_progress')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(phone) as CallSql | undefined;
    return row ? mapCall(row) : null;
  }

  addTranscript(line: Omit<TranscriptLine, "id">): void {
    if (line.itemId) {
      const existing = this.db
        .prepare("SELECT id FROM transcript_lines WHERE call_id = ? AND item_id = ?")
        .get(line.callId, line.itemId) as { id: number } | undefined;
      if (existing) {
        this.db
          .prepare("UPDATE transcript_lines SET text = ?, speaker = ?, created_at = ? WHERE id = ?")
          .run(line.text, line.speaker, line.createdAt, existing.id);
        return;
      }
    }
    this.db
      .prepare(
        `INSERT INTO transcript_lines (call_id, speaker, text, item_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(line.callId, line.speaker, line.text, line.itemId, line.createdAt);
  }

  listTranscript(callId: string): TranscriptLine[] {
    return this.db
      .prepare(
        `SELECT id, call_id AS callId, speaker, text, item_id AS itemId, created_at AS createdAt
         FROM transcript_lines WHERE call_id = ? ORDER BY id ASC`,
      )
      .all(callId) as TranscriptLine[];
  }

  addEvent(callId: string, type: string, detail: string | null): void {
    this.db
      .prepare("INSERT INTO call_events (call_id, type, detail, created_at) VALUES (?, ?, ?, ?)")
      .run(callId, type, detail, new Date().toISOString());
  }

  listEvents(callId: string): { type: string; detail: string | null; createdAt: string }[] {
    return this.db
      .prepare(
        `SELECT type, detail, created_at AS createdAt FROM call_events
         WHERE call_id = ? ORDER BY id ASC`,
      )
      .all(callId) as { type: string; detail: string | null; createdAt: string }[];
  }

  dncHas(phone: string): DncEntry | null {
    const row = this.db.prepare("SELECT * FROM dnc WHERE phone = ?").get(phone) as
      | {
          phone: string;
          reason: string;
          source: string;
          call_id: string | null;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      phone: row.phone,
      reason: row.reason,
      source: row.source,
      callId: row.call_id,
      createdAt: row.created_at,
    };
  }

  dncAdd(entry: DncEntry): void {
    this.db
      .prepare(
        `INSERT INTO dnc (phone, reason, source, call_id, created_at)
         VALUES (@phone, @reason, @source, @callId, @createdAt)
         ON CONFLICT(phone) DO UPDATE SET
           reason = excluded.reason,
           source = excluded.source,
           call_id = excluded.call_id`,
      )
      .run(entry);
  }

  dncRemove(phone: string): boolean {
    const result = this.db.prepare("DELETE FROM dnc WHERE phone = ?").run(phone);
    return result.changes > 0;
  }

  dncList(): DncEntry[] {
    const rows = this.db.prepare("SELECT * FROM dnc ORDER BY created_at DESC").all() as {
      phone: string;
      reason: string;
      source: string;
      call_id: string | null;
      created_at: string;
    }[];
    return rows.map((row) => ({
      phone: row.phone,
      reason: row.reason,
      source: row.source,
      callId: row.call_id,
      createdAt: row.created_at,
    }));
  }

  pruneCallsBefore(iso: string): number {
    const result = this.db.prepare("DELETE FROM calls WHERE created_at < ?").run(iso);
    return result.changes;
  }

  savePortalCredential(row: { id: string; publicKey: Uint8Array; counter: number; transports: string | null; createdAt: string }): void {
    this.db
      .prepare(
        `INSERT INTO portal_credentials (id, public_key, counter, transports, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(row.id, Buffer.from(row.publicKey), row.counter, row.transports, row.createdAt);
  }

  addPortalEvent(type: string, detail: string): void {
    this.db.prepare("INSERT INTO portal_events (type, detail, created_at) VALUES (?, ?, ?)").run(type, detail, new Date().toISOString());
  }

  listPortalEvents(): { type: string; detail: string | null; createdAt: string }[] {
    return this.db
      .prepare("SELECT type, detail, created_at AS createdAt FROM portal_events ORDER BY id ASC")
      .all() as { type: string; detail: string | null; createdAt: string }[];
  }

  listPortalCredentials(): { id: string; publicKey: Uint8Array; counter: number; transports: string | null }[] {
    const rows = this.db
      .prepare("SELECT id, public_key AS publicKey, counter, transports FROM portal_credentials ORDER BY created_at ASC")
      .all() as { id: string; publicKey: Buffer; counter: number; transports: string | null }[];
    return rows.map((row) => ({
      id: row.id,
      publicKey: new Uint8Array(row.publicKey),
      counter: row.counter,
      transports: row.transports,
    }));
  }

  getPortalCredential(id: string): { id: string; publicKey: Uint8Array; counter: number; transports: string | null } | null {
    const row = this.db
      .prepare("SELECT id, public_key AS publicKey, counter, transports FROM portal_credentials WHERE id = ?")
      .get(id) as { id: string; publicKey: Buffer; counter: number; transports: string | null } | undefined;
    if (!row) return null;
    return { id: row.id, publicKey: new Uint8Array(row.publicKey), counter: row.counter, transports: row.transports };
  }

  updatePortalCounter(id: string, counter: number): void {
    this.db.prepare("UPDATE portal_credentials SET counter = ? WHERE id = ?").run(counter, id);
  }

  close(): void {
    this.db.close();
  }
}

export function databasePath(dataDir: string): string {
  return path.join(dataDir, "calls.sqlite");
}
