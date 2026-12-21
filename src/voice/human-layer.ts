import { attributionsTo } from "../calls/honesty.js";
import {
  attributionNote,
  DisfluencyGate,
  firstWord,
  RhythmGuard,
  unclearNote,
  unclearTurn,
  type HumanNote,
  type HumanRegister,
} from "./bob-human.js";
import { CallMemory, memoryNote } from "./call-memory.js";
import { ChatPace, keepChattingAsk, keepChattingGoal, keepChattingRefusal, type CloseVerdict, type KeepChatting } from "./keep-chatting.js";
import { KnownNames, nameCorrection, nameFixedNote, nameSlipNote } from "./name-check.js";
import { roleEndNote, type Role } from "./role-play.js";
import {
  BackchannelPlanner,
  BACKCHANNELS,
  FILLER_AFTER_MS,
  FILLER_LATEST_MS,
  FILLER_WORDS_WAIT_MS,
  FILLERS,
  pickOne,
} from "./human-audio.js";
import { isBackchannel, isBareThanks, isClosingLine, soundsUnfinished } from "./natural.js";
import { isNonSpeechTranscript } from "./phone-tree.js";

// BOB_HUMAN_ENABLED on one call: the five rules, run from the session's events through a narrow host, so the session
// itself only calls in. Rules 1 (backchannels), 2 (disfluency), and 5 (memory) are for personal and errand calls only.
// Rules 3 (fillers) and 4 (rhythm) are for every call, in its register's words.

/** What a call gets with BOB_HUMAN_ENABLED on. Missing from a session keeps today's. */
export interface HumanCall {
  register: HumanRegister;
  /** Whom Bob calls for, on a personal call: the memory note and the honesty check name them. */
  onBehalfOf?: string | null;
  /** The goal: what it says the person said, Bob may say they said. */
  goal?: string | null;
  /** HIDDEN_CONTEXT_GUARD_ENABLED: the memory note says the goal stays private. */
  hiddenContext?: boolean;
  /**
   * A personal or lead call: a question asked like a form's field gets a note (item 3, call 0a48344e), and a name said
   * another way than they said it, or than the goal or notes have it, gets one too (follow-up 8c, call 1f824222).
   */
  personalOrLead?: boolean;
  /** Whom the call is to, and its notes: names the call knows as they are (follow-up 8c). */
  recipient?: string | null;
  notes?: string | null;
  /** A clip in the call's voice, from xAI's text-to-speech, once it is ready. Missing: no backchannel or filler plays. */
  clip?: ((text: string) => Buffer | null) | null;
  /** A number in [0, 1), for which clip. Tests pass their own. */
  random?: () => number;
}

/** What the layer reads and calls on its session. */
export interface HumanHost {
  now(): number;
  /** Bob may make a sound now: live with a person, nothing of his playing, on the way, or held. */
  quiet(): boolean;
  /**
   * A filler may go out now for the turn that just ended: its reply has no audio yet, nothing holds it, and xAI has no
   * reply going, unless `toolCall`: the reply going is only a tool call so far, so its words are a round trip away.
   */
  mayFill(toolCall: boolean): boolean;
  /** Plays a clip into the call. Returns how long it plays, in ms. */
  play(audio: Buffer, kind: "backchannel" | "filler"): number;
  /** Drops a backchannel still playing. Only called when nothing else of Bob's is queued behind it. */
  cut(): void;
  /** A system note into the conversation. It asks for no reply. */
  note(body: Record<string, unknown>): void;
  event(type: string, detail: string): void;
}

const NUMBER_WORD =
  /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b/gi;

/** They are reading out a number or spelling something, maybe for Bob to write down: no "mm-hm" over it. */
export function dictating(text: string): boolean {
  const digits = (text.match(/\d/g) ?? []).length;
  const numberWords = (text.match(NUMBER_WORD) ?? []).length;
  const letters = (text.match(/(?:^|[\s,.-])\p{L}(?=[\s,.-]|$)/gu) ?? []).filter((one) => !/\b[aAI]$/.test(one)).length;
  return digits >= 2 || numberWords >= 2 || letters >= 3;
}

/** A line in a language other than English: the clips are English, so they stop for the call. */
export function soundsForeign(text: string): boolean {
  if (/[¿¡]/.test(text)) return true;
  if (/[^\p{Script=Latin}\p{N}\p{P}\p{S}\p{Z}\s]/u.test(text)) return true;
  const marked = text
    .replace(/[’‘“”—–…]/g, "")
    .split(/\s+/)
    .filter((word) => /[^\u0000-\u007f]/.test(word)).length;
  return marked >= 2;
}

/** Their turn wants an answer that may take a moment: not an "mm-hm", a goodbye, a thanks, or a turn that trails off. */
function fillerFits(words: string): boolean {
  const line = words.trim();
  if (!line || isNonSpeechTranscript(line) || isBackchannel(line)) return false;
  if (isClosingLine(line) || isBareThanks(line) || soundsUnfinished(line)) return false;
  return true;
}

/**
 * Follow-up 8c: names a call always knows as they are, whoever it is to: Bob's own, Alex's, and the agency's. A lead
 * named Corina is not Alex said wrong.
 */
const OWN_NAMES = ["Bob", "Alex", "the caller", "The owner", "Owner"];

/** Follow-up 8a: this many turned-down end_calls at most, but for their talking, before Bob's goes through. */
export const KEEP_CHATTING_REFUSALS = 3;

export class HumanLayer {
  private readonly planner = new BackchannelPlanner();
  private readonly rhythm: RhythmGuard;
  private readonly gate = new DisfluencyGate();
  private readonly memory = new CallMemory();
  private readonly random: () => number;
  /** Fillers said on this call. Each is said once at most. */
  private readonly used = new Set<string>();
  /** Their last final lines, which Bob may say back as theirs. */
  private readonly heard: string[] = [];
  /** Their words since their latest speech_started, partial or final, and the latest final ones. */
  private turnText = "";
  private turnFinal: string | null = null;
  /** A backchannel on the line, until when. */
  private backchannel: { until: number } | null = null;
  /** The turn that just ended, owed a filler if its reply is slow. tool: xAI's reply so far is a tool call and no audio. */
  private fill: { stoppedAt: number; words: string | null; done: boolean; tool: boolean; timer: NodeJS.Timeout | null } | null = null;
  /** Bob's audio has gone out on this call: backchannels only after he has spoken. */
  private bobSpoke = false;
  /** His reply to their latest turn has started playing. */
  private replying = false;
  /** How his latest reply started, so a filler starts another way. */
  private lastOpener = "";
  /** The other person is not speaking English: the English clips stop for the call. */
  private clipsOff = false;
  private stopped = false;
  /** Follow-up 8c: the names the call knows as they are, and Bob's last line, which their next turn may put right. */
  private readonly names: KnownNames | null;
  private lastBobLine = "";
  /** Follow-up 8a: the goal or the notes ask Bob to keep the conversation going. Null when they do not. */
  private readonly keep: KeepChatting | null;
  private readonly pace = new ChatPace();
  private refusals = 0;

  constructor(
    private readonly call: HumanCall,
    private readonly host: HumanHost,
  ) {
    this.random = call.random ?? Math.random;
    this.rhythm = new RhythmGuard({ personalOrLead: call.personalOrLead === true });
    this.names = call.personalOrLead ? new KnownNames([call.goal, call.notes, call.recipient, call.onBehalfOf, ...OWN_NAMES]) : null;
    this.keep = call.register === "personal" ? keepChattingGoal(call.goal, call.notes) : null;
  }

  private get personal(): boolean {
    return this.call.register === "personal";
  }

  private get clips(): ((text: string) => Buffer | null) | null {
    return this.stopped || this.clipsOff ? null : (this.call.clip ?? null);
  }

  /** One inbound frame of theirs, loud enough to be voice or not (rule 1). */
  frame(voice: boolean): void {
    const clips = this.clips;
    if (!clips || !this.personal) return;
    const clip = this.planner.frame(
      this.host.now(),
      voice,
      () => this.bobSpoke && !dictating(this.turnText) && this.host.quiet(),
      (exclude) => pickOne(BACKCHANNELS.filter((text) => clips(text) !== null), exclude, this.random),
    );
    const audio = clip ? clips(clip) : null;
    if (!clip || !audio) return;
    const ms = this.host.play(audio, "backchannel");
    this.backchannel = { until: this.host.now() + ms };
    this.host.event("human_backchannel", `clip="${clip}" ms=${Math.round(ms)}`);
  }

  speechStarted(): void {
    this.turnText = "";
    this.turnFinal = null;
    this.planner.turnStarted();
    this.clearFill();
  }

  /** Their turn ended: a backchannel still playing stops now, and a slow reply gets a filler (rule 3). */
  speechStopped(): void {
    this.planner.turnEnded();
    this.cutBackchannel("turn_end");
    this.replying = false;
    this.armFill();
  }

  /** Their words, partial or final, with xAI's transcript event. */
  callerWords(text: string, final: boolean, event: Record<string, unknown>): void {
    this.turnText = text;
    if (!final || this.stopped) return;
    const line = text.trim();
    if (!line || isNonSpeechTranscript(line)) return;
    this.turnFinal = line;
    this.heard.push(line);
    if (this.heard.length > 20) this.heard.shift();
    if (!this.clipsOff && soundsForeign(line)) {
      this.clipsOff = true;
      this.clearFill();
      this.host.event("human_clips_off", "reason=language");
    }
    const fill = this.fill;
    if (fill && !fill.done) {
      fill.words = line;
      if (this.host.now() - fill.stoppedAt >= FILLER_AFTER_MS) this.tryFill();
    }
    this.noteNames(line);
    if (this.keep) this.pace.hear(line);
    if (!this.personal) return;
    const added = this.memory.hear(line);
    if (added.length > 0) {
      this.host.note(this.memoryNote());
      this.host.event("human_memory", `facts=${this.memory.facts().length} added=${added.map((fact) => fact.kind).join(",")}`);
    }
    if (!this.replying && this.gate.open() && unclearTurn(event, line)) {
      this.host.note(unclearNote());
      this.host.event("human_unclear", "note=say_again");
    }
  }

  private memoryNote(): Record<string, unknown> {
    return memoryNote(this.memory.facts(), {
      name: this.call.onBehalfOf?.trim() || "the person you call for",
      hiddenContext: this.call.hiddenContext,
      role: this.memory.role(),
    });
  }

  /**
   * A role they gave Bob for a role-play, or null once they end it (rule 5, call 71f526b0): the in-call memory keeps it,
   * and every memory note after says it. `note`: the memory goes to Bob now, when no other note gives him the role.
   */
  roleChanged(role: Role | null, options: { note: boolean }): void {
    if (this.stopped || !this.personal) return;
    this.memory.setRole(role);
    this.host.event("human_memory", `facts=${this.memory.facts().length} role=${role ? "set" : "ended"}`);
    if (options.note) this.host.note(role ? this.memoryNote() : roleEndNote());
  }

  /** A reply started: a backchannel still playing stops. */
  replyStarted(): void {
    this.cutBackchannel("reply");
    if (this.fill) this.fill.tool = false;
  }

  /** The reply going called a tool before any of its audio: its words are a round trip away, so a filler fits now. */
  toolCall(): void {
    const fill = this.fill;
    if (!fill || fill.done) return;
    fill.tool = true;
    if (this.host.now() - fill.stoppedAt >= FILLER_AFTER_MS) this.tryFill();
  }

  /** A reply ended with no audio: the next one has not begun, so a filler fits once it is due. */
  replyDone(): void {
    const fill = this.fill;
    if (!fill || fill.done) return;
    if (this.host.now() - fill.stoppedAt >= FILLER_AFTER_MS) this.tryFill();
  }

  /** A reply's audio is about to go out: a backchannel stops first, and no filler is owed. */
  replyAudio(): void {
    this.cutBackchannel("reply");
    this.bobSpoke = true;
    this.replying = true;
    this.clearFill();
  }

  /**
   * One of Bob's own live lines, as xAI transcribed it (rules 2, 4, and the honesty check). `openerNoted`: the
   * personality mirror already asked him to start his next turn another way, so this layer does not ask again.
   */
  bobLine(text: string, options: { openerNoted?: boolean } = {}): void {
    if (this.stopped) return;
    this.lastBobLine = text;
    const notes: HumanNote[] = this.rhythm.noteLine(text).filter((note) => !(options.openerNoted && note.kind === "opener"));
    // Follow-up 8c: a name said another way than they said it, or than they put it right.
    const slip = this.names?.check(text);
    if (slip) notes.push({ kind: "name", detail: `kind=${slip.kind}`, body: nameSlipNote(slip) });
    this.lastOpener = firstWord(text);
    if (this.personal) {
      notes.push(...this.gate.noteLine(text));
      const name = this.call.onBehalfOf?.trim();
      const phrase = name ? attributionsTo(text, name, [this.call.goal, ...this.heard])[0] : undefined;
      if (name && phrase) notes.push({ kind: "attribution", detail: `phrase="${phrase}"`, body: attributionNote(name, phrase) });
    }
    for (const note of notes) {
      this.host.note(note.body);
      this.host.event(`human_${note.kind}`, note.detail);
    }
  }

  /**
   * Follow-up 8c: their final turn. Its names are known as they said them, and one that puts a name of Bob's last line
   * right is kept word for word: in the in-call memory, and in a note to say it their way from now on.
   */
  private noteNames(line: string): void {
    const names = this.names;
    if (!names) return;
    const fix = this.lastBobLine ? nameCorrection(line, this.lastBobLine) : null;
    names.hear(line);
    if (!fix) return;
    names.fix(fix);
    if (this.personal) this.memory.remember({ kind: "name", value: fix.right });
    this.host.note(nameFixedNote(fix));
    this.host.event("human_name", "kind=corrected");
  }

  /**
   * Follow-up 8a (call 1f824222): Bob called end_call on a call whose goal asks him to keep the conversation going. Null
   * when the goal does not ask that: the end_call goes as it always has. Otherwise whether it may end the call now, and,
   * when not, what end_call answers and the reply to ask for. After KEEP_CHATTING_REFUSALS turn-downs, one that is not
   * for their talking goes through, so Bob is never stuck.
   */
  endCallVerdict(input: { elapsedMs: number; talking: boolean; unfinished: boolean; timeLimit: boolean }): (CloseVerdict & {
    error: string;
    ask: Record<string, unknown> | null;
  }) | null {
    if (!this.keep || this.stopped) return null;
    const verdict = this.pace.verdict({ ...input, minMs: this.keep.minMs });
    const talking = verdict.reason === "talking" || verdict.reason === "unfinished";
    if (!verdict.close && !talking && this.refusals >= KEEP_CHATTING_REFUSALS) {
      this.host.event("human_keep_chatting", `reason=limit low=${verdict.lows}`);
      return { close: true, reason: verdict.reason, lows: verdict.lows, error: "", ask: null };
    }
    // Only a turn-down that was not for their talking counts toward the limit: those pass as they stop on their own.
    if (!verdict.close && !talking) this.refusals += 1;
    return {
      ...verdict,
      error: keepChattingRefusal(verdict.reason),
      ask: verdict.close || talking ? null : keepChattingAsk(this.pace.lastSaid()),
    };
  }

  /** The owner took the call, or it ended: nothing more plays. */
  pause(): void {
    this.clearFill();
    this.planner.turnEnded();
    this.backchannel = null;
  }

  stop(): void {
    this.pause();
    this.stopped = true;
  }

  private cutBackchannel(why: "turn_end" | "reply"): void {
    const playing = this.backchannel;
    this.backchannel = null;
    if (!playing || this.host.now() >= playing.until) return;
    this.host.cut();
    this.host.event("human_backchannel_cut", `reason=${why} leftMs=${Math.round(playing.until - this.host.now())}`);
  }

  private armFill(): void {
    this.clearFill();
    if (!this.clips || this.used.size >= FILLERS[this.call.register].length) return;
    const timer = setTimeout(() => this.tryFill(), FILLER_AFTER_MS);
    timer.unref?.();
    this.fill = { stoppedAt: this.host.now(), words: this.turnFinal, done: false, tool: false, timer };
  }

  private clearFill(): void {
    if (this.fill?.timer) clearTimeout(this.fill.timer);
    this.fill = null;
  }

  /**
   * FILLER_AFTER_MS after their turn ended, and again when its words come in, when xAI's reply turns out to be a tool
   * call, or when a reply ends with no audio, until FILLER_LATEST_MS.
   */
  private tryFill(): void {
    const fill = this.fill;
    if (!fill || fill.done) return;
    if (fill.timer) clearTimeout(fill.timer);
    fill.timer = null;
    const since = this.host.now() - fill.stoppedAt;
    if (since > FILLER_LATEST_MS) {
      this.clearFill();
      return;
    }
    if (!fill.words) {
      // Their words may still come in. Past the wait, the turn had none to answer.
      if (since >= FILLER_WORDS_WAIT_MS) {
        this.clearFill();
        return;
      }
      fill.timer = setTimeout(() => this.tryFill(), FILLER_WORDS_WAIT_MS - since);
      fill.timer.unref?.();
      return;
    }
    const clips = this.clips;
    if (!clips || !fillerFits(fill.words)) {
      fill.done = true;
      return;
    }
    // Not now: xAI has a reply going, or something holds the call. A tool call, or a reply ending with no audio, asks again.
    if (!this.host.mayFill(fill.tool)) return;
    fill.done = true;
    const open = FILLERS[this.call.register].filter(
      (text) => !this.used.has(text) && firstWord(text) !== this.lastOpener && clips(text) !== null,
    );
    const text = pickOne(open, null, this.random);
    const audio = text ? clips(text) : null;
    if (!text || !audio) return;
    this.used.add(text);
    const ms = this.host.play(audio, "filler");
    this.host.event("human_filler", `clip="${text}" afterMs=${Math.round(since)} ms=${Math.round(ms)}`);
  }
}
