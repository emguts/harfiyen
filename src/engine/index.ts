import { FINAL_BEAM, VAD_ENDPOINT, type DecodeOptions, type ModelConfig } from "./config";
import { ContextGraph } from "./context";

/**
 * Beam size with hotwords: a narrower beam fills up with hypotheses in the middle of one, and loses words (four
 * lost a whole clause of a news clip to a name; twelve kept it and got the name right).
 */
const HOTWORD_BEAM = 12;
import { LodrFst } from "./lodr";
import { createEncoder, Decoder, Joiner, RnnLm, type Encoder, type EncoderProvider, type Ort } from "./models";
import { Recognizer } from "./recognizer";
import { GreedySearch, ModifiedBeamSearch, type Search } from "./search";
import { SymbolTable } from "./tokens";
import { SileroVad } from "./vad";

export type { DecodeOptions, DecodingMethod, LangChoice, ModelConfig, SpeechLang } from "./config";
export type { EncoderProvider } from "./models";
export type { Word } from "./tokens";
export { Recognizer } from "./recognizer";
export { Resampler, downmix } from "./resampler";

export type BytesSource = Uint8Array | (() => Promise<Uint8Array>);

export interface ModelFiles {
  config: ModelConfig;
  encoder: BytesSource;
  decoder: BytesSource;
  joiner: BytesSource;
  tokens: string;
  lm?: BytesSource;
  lodr?: ArrayBuffer;
  /** The final export's encoder (config.final), used for files. */
  final?: BytesSource;
  /** Silero VAD: segments end at pauses instead of by sherpa-onnx's rules. */
  vad?: BytesSource;
}

const resolveBytes = (src: BytesSource) => (typeof src === "function" ? src() : Promise.resolve(src));

/** Defers compiling an encoder session until its first chunk (e.g. Seda's streaming encoder when files use final). */
class LazyEncoder implements Encoder {
  private inner: Encoder | null = null;
  private loading: Promise<Encoder> | null = null;
  private source: BytesSource | null;

  constructor(
    private ort: Ort,
    source: BytesSource,
    private provider: EncoderProvider,
    private cfg: ModelConfig,
  ) {
    this.source = source;
  }

  reset() {
    this.inner?.reset();
  }

  async run(x: Float32Array) {
    if (!this.inner) {
      this.loading ??= (async () => {
        const src = this.source;
        if (!src) throw new Error("encoder already released");
        const bytes = await resolveBytes(src);
        const enc = await createEncoder(this.ort, bytes, this.provider, this.cfg);
        this.source = null;
        this.inner = enc;
        return enc;
      })().catch((e) => {
        this.loading = null;
        throw e;
      });
      await this.loading;
    }
    return this.inner!.run(x);
  }

  async release() {
    this.source = null;
    const enc = this.inner ?? (this.loading ? await this.loading.catch(() => null) : null);
    this.inner = null;
    this.loading = null;
    await enc?.release();
  }
}

/** One export of the encoder, with the config it runs with. */
interface Pass {
  config: ModelConfig;
  encoder: Encoder;
}

/** Small models run on the CPU: per-frame calls are too tiny for the GPU. */
export type SmallProvider = "wasm" | "cpu";

/** Holds the loaded sessions; creates one Recognizer per transcription. */
export class Engine {
  private constructor(
    private streaming: Pass,
    private final: Pass | null,
    private decoder: Decoder,
    private joiner: Joiner,
    private syms: SymbolTable,
    private lm: RnnLm | null,
    private lodr: LodrFst | null,
    private vad: SileroVad | null,
    readonly provider: EncoderProvider,
  ) {}

  get config() {
    return this.streaming.config;
  }

  static async create(
    ort: Ort,
    files: ModelFiles,
    provider: EncoderProvider,
    small: SmallProvider = "wasm",
  ): Promise<Engine> {
    const cfg = files.config;
    const opts = { executionProviders: [small], graphOptimizationLevel: "all" as const, logSeverityLevel: 3 as const };
    // Sequential on purpose: onnxruntime-web initialises its wasm runtime on
    // the first session and rejects concurrent initialisation. When a final
    // encoder is present (Seda), compile it eagerly so WebGPU health is verified
    // at init time and defer the streaming encoder until live mode needs it.
    let streamingEnc: Encoder;
    let final: Pass | null = null;
    if (files.final && cfg.final) {
      const config = { ...cfg, ...cfg.final };
      final = { config, encoder: await createEncoder(ort, await resolveBytes(files.final), provider, config) };
      streamingEnc = new LazyEncoder(ort, files.encoder, provider, cfg);
    } else {
      streamingEnc = await createEncoder(ort, await resolveBytes(files.encoder), provider, cfg);
    }
    const dec = await ort.InferenceSession.create(await resolveBytes(files.decoder), opts);
    const join = await ort.InferenceSession.create(await resolveBytes(files.joiner), opts);
    const lm = files.lm ? await ort.InferenceSession.create(await resolveBytes(files.lm), opts) : null;
    const vad = files.vad ? await SileroVad.create(ort, await resolveBytes(files.vad), small) : null;
    return new Engine(
      { config: cfg, encoder: streamingEnc },
      final,
      new Decoder(ort, dec, cfg.contextSize),
      new Joiner(ort, join, 512),
      new SymbolTable(files.tokens),
      lm && cfg.lm ? new RnnLm(ort, lm, cfg.lm) : null,
      files.lodr ? new LodrFst(files.lodr) : null,
      vad,
      provider,
    );
  }

  async release(): Promise<void> {
    await this.streaming.encoder.release();
    await this.final?.encoder.release();
    await this.decoder.release();
    await this.joiner.release();
    await this.lm?.release();
    await this.vad?.release();
  }

  get hasLm() {
    return this.lm !== null;
  }

  /** The last hotwords' graph, kept while the words stay the same (live jobs ask often). */
  private context: { key: string; graph: ContextGraph | null } | null = null;

  private contextFor(words: string[] | undefined, lang: string): ContextGraph | null {
    if (!words?.length) return null;
    const key = `${lang}\n${words.join("\n")}`;
    if (this.context?.key !== key) this.context = { key, graph: ContextGraph.build(words, this.syms.pieces(), lang) };
    return this.context.graph;
  }

  /**
   * One recognizer at a time: they share the encoders, their state buffers
   * and the VAD. `live` needs text while the speaker talks: the streaming
   * export; otherwise the final export, if there is one.
   */
  createRecognizer(opts: DecodeOptions, live = false): Recognizer {
    const pass = (!live && this.final) || this.streaming;
    const cfg = pass.config;
    const isFinal = pass === this.final;
    let search: Search;
    const context = this.contextFor(opts.hotwords, opts.lang ?? "tr");
    // Hotwords need more than one hypothesis: the fast method searches like the balanced one when there are some.
    if (opts.method === "greedy" && !context) {
      search = new GreedySearch(cfg, this.decoder, this.joiner);
    } else {
      const lm =
        opts.method === "beam-lm" && this.lm
          ? { lm: this.lm, lodr: this.lodr, scale: opts.lmScale, lodrScale: opts.lodrScale }
          : null;
      const paths = context ? Math.max(HOTWORD_BEAM, opts.maxActivePaths) : opts.maxActivePaths;
      const beam = isFinal ? Math.max(FINAL_BEAM, paths) : paths;
      search = new ModifiedBeamSearch(cfg, this.decoder, this.joiner, beam, lm, context);
    }
    pass.encoder.reset();
    const maxSegment = VAD_ENDPOINT.maxSegment[isFinal ? "final" : "streaming"];
    return new Recognizer(cfg, pass.encoder, search, this.syms, this.vad, maxSegment);
  }
}
