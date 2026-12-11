import { constants } from "node:http2";
import {
  InvalidLinkError,
  type EmoteFraming,
  type SevenTvEmote,
  type SevenTvEmoteId,
  type SevenTvEmoteSet,
  type SevenTvSetId,
  type SevenTvUser,
  type SevenTvUserId,
  type TrendingPeriod,
} from "../../domain/index.ts";
import type { ImagePipeline } from "../../image/pipeline.ts";
import { logger, Logger, LogLevel } from "../../logger.ts";
import { SevenTvPort, type ImageOptions, type ImageResult } from "../../ports/index.ts";
import { EventApiClient, WebSocketEventSocket, type Dispatch, type EventSocket } from "./events.ts";
import { SevenTvLink } from "./links.ts";
import {
  isApiEmote,
  isApiSet,
  isApiUser,
  mapEmote,
  mapSet,
  mapUser,
  parseSearchPage,
  sourceUrl,
  type ApiEmote,
} from "./mapping.ts";

/** Five minutes: polling only backs up the EventAPI, so it stays light on 7TV. */
const DEFAULT_POLL_INTERVAL_MS = 300_000;

/** 30 seconds: a request that never answers must not keep a shared sync place. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const API = "https://7tv.io/v3";
const SEARCH_PAGE_SIZE = 100;
const CATEGORY: Record<TrendingPeriod, string> = {
  day: "TRENDING_DAY",
  week: "TRENDING_WEEK",
  month: "TRENDING_MONTH",
  "all-time": "TOP",
};

const SEARCH_QUERY =
  "query SearchEmotes($query: String!, $page: Int, $sort: Sort, $limit: Int, $filter: EmoteSearchFilter) { emotes(query: $query, page: $page, sort: $sort, limit: $limit, filter: $filter) { count items { id name animated } } }";

/** Network, HTTP or payload failure; not a missing emote, set or user. */
export class SevenTvRequestError extends Error {
  public constructor(
    message: string,
    public readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class SevenTvSearchError extends SevenTvRequestError {}

class InvalidSevenTvPayloadError extends SevenTvRequestError {}

export interface SevenTvAdapterOptions {
  fetch?: typeof fetch;
  /** Defaults to the global WebSocket. */
  createSocket?: (url: string) => EventSocket;
  /** Connect to the EventAPI while listeners exist. Default true. */
  enableEvents?: boolean;
  /** Polling fallback interval while listeners exist; 0 disables the timer. Default 5 minutes. */
  pollIntervalMs?: number;
  /** Time limit of one request, including reading its body. Default 30 seconds. */
  requestTimeoutMs?: number;
}

/** Sets and users it has looked up are watched for changes while at least one listener exists. */
export class SevenTvAdapter extends SevenTvPort {
  /** The previews that pick a crop re-render one emote many times, so a few sources stay in memory. */
  private static readonly SOURCE_CACHE_ENTRIES = 16;
  /** Five minutes, the lifetime of an /emote add preview, after which nobody can pick a crop. */
  private static readonly SOURCE_CACHE_TTL_MS = 300_000;

  private readonly sourceCache = new Map<
    SevenTvEmoteId,
    { bytes: Uint8Array; expiresAt: number }
  >();
  private readonly watchedSets = new Map<SevenTvSetId, string>();
  private readonly watchedUsers = new Map<SevenTvUserId, string | null | undefined>();
  private events: EventApiClient | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  public constructor(
    private readonly imagePipeline: ImagePipeline,
    private readonly opts: SevenTvAdapterOptions = {},
  ) {
    super();
  }

  public async resolveEmoteLink(link: string): Promise<SevenTvEmote> {
    const parsed = SevenTvLink.parse(link);
    if (!parsed?.canBe("emote")) throw new InvalidLinkError("emote");
    const emote = await this.getJson(`${API}/emotes/${parsed.id}`, (value) => isApiEmote(value));
    if (!emote) throw new InvalidLinkError("emote");
    return mapEmote(emote);
  }

  public async resolveUserLink(link: string): Promise<SevenTvUser> {
    const parsed = SevenTvLink.parse(link);
    if (!parsed?.canBe("user")) throw new InvalidLinkError("user");
    const user = await this.getUser(parsed.id);
    if (!user) throw new InvalidLinkError("user");
    return user;
  }

  public async getUser(id: SevenTvUserId): Promise<SevenTvUser | null> {
    const raw = await this.getJson(`${API}/users/${id}`, (value) => isApiUser(value));
    if (!raw) return null;
    const user = mapUser(raw);
    this.watchUser(user);
    return user;
  }

  public async getSet(id: SevenTvSetId): Promise<SevenTvEmoteSet | null> {
    const raw = await this.getJson(`${API}/emote-sets/${id}`, (value) => isApiSet(value));
    if (!raw) return null;
    const set = mapSet(raw);
    this.watchSet(set);
    return set;
  }

  public async getTrending(period: TrendingPeriod, limit: number): Promise<SevenTvEmote[]> {
    const out: SevenTvEmote[] = [];
    for (let page = 1; out.length < limit; page++) {
      const size = Math.min(SEARCH_PAGE_SIZE, limit - out.length);
      const { items } = await this.searchPage("", CATEGORY[period], false, page, size);
      out.push(...items.map((e) => mapEmote(e)));
      if (items.length < size) break;
    }
    return out.slice(0, limit);
  }

  public async findEmoteByExactName(name: string): Promise<SevenTvEmote | null> {
    for (let page = 1; ; page++) {
      const { items, count } = await this.searchPage(
        name,
        CATEGORY["all-time"],
        true,
        page,
        SEARCH_PAGE_SIZE,
      );
      const match = items.find((item) => this.matchesExactName(item.name, name));
      if (match) return mapEmote(match);
      if (items.length < SEARCH_PAGE_SIZE || page * SEARCH_PAGE_SIZE >= count) return null;
    }
  }

  private async searchPage(
    query: string,
    category: string,
    nameOnly: boolean,
    page: number,
    limit: number,
  ) {
    const request: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operationName: "SearchEmotes",
        variables: {
          query,
          limit,
          page,
          sort: { value: "popularity", order: "DESCENDING" },
          filter: {
            category,
            exact_match: nameOnly,
            case_sensitive: false,
            ignore_tags: nameOnly,
            zero_width: false,
            animated: false,
            aspect_ratio: "",
          },
        },
        query: SEARCH_QUERY,
      }),
    };
    let status: number | undefined;
    try {
      const res = await this.http(`${API}/gql`, request);
      status = res.status;
      if (!res.ok) throw new SevenTvSearchError("7TV search returned an HTTP error", status);
      const json: unknown = await res.json();
      const result = parseSearchPage(json);
      if (!result) throw new SevenTvSearchError("7TV search returned an invalid result");
      return result;
    } catch (cause) {
      const error =
        cause instanceof SevenTvSearchError
          ? cause
          : new SevenTvSearchError("7TV search failed", status, { cause });
      logger.write(
        LogLevel.Warn,
        `seventv_search_failed operation=${nameOnly ? "exact_name" : "trending"} page=${page} ${Logger.failure(error)}`,
      );
      throw error;
    }
  }

  public async downloadImage(
    id: SevenTvEmoteId,
    framing?: EmoteFraming,
    options?: ImageOptions,
  ): Promise<ImageResult> {
    const cached = this.cachedSource(id);
    if (cached) return this.prepareImage(id, cached, framing, options);
    let emote: ApiEmote | null;
    try {
      emote = await this.getJson(`${API}/emotes/${id}`, (value) => isApiEmote(value));
    } catch (error) {
      const retryable = !(error instanceof InvalidSevenTvPayloadError);
      return SevenTvAdapter.imageUnavailable(id, "lookup_emote", Logger.failure(error), retryable);
    }
    if (!emote) return SevenTvAdapter.imageUnavailable(id, "lookup_emote", "reason=not_found");
    const url = sourceUrl(emote);
    if (!url)
      return SevenTvAdapter.imageUnavailable(id, "select_source", "reason=no_supported_file");
    let bytes: Uint8Array;
    try {
      const res = await this.http(url, { redirect: "error" });
      if (!res.ok) {
        const retryable =
          res.status === constants.HTTP_STATUS_REQUEST_TIMEOUT ||
          res.status === constants.HTTP_STATUS_TOO_MANY_REQUESTS ||
          res.status >= constants.HTTP_STATUS_INTERNAL_SERVER_ERROR;
        return SevenTvAdapter.imageUnavailable(
          id,
          "download_cdn",
          `status=${res.status}`,
          retryable,
        );
      }
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch (error) {
      return SevenTvAdapter.imageUnavailable(id, "download_cdn", Logger.failure(error), true);
    }
    this.cacheSource(id, bytes);
    return this.prepareImage(id, bytes, framing, options);
  }

  private async prepareImage(
    id: SevenTvEmoteId,
    bytes: Uint8Array,
    framing?: EmoteFraming,
    options?: ImageOptions,
  ): Promise<ImageResult> {
    try {
      return await this.imagePipeline.prepare(bytes, framing, options);
    } catch (error) {
      return SevenTvAdapter.imageUnavailable(id, "prepare_image", Logger.failure(error));
    }
  }

  private cachedSource(id: SevenTvEmoteId): Uint8Array | undefined {
    const entry = this.sourceCache.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt > Date.now()) return entry.bytes;
    this.sourceCache.delete(id);
    return undefined;
  }

  private cacheSource(id: SevenTvEmoteId, bytes: Uint8Array): void {
    const now = Date.now();
    for (const [key, entry] of this.sourceCache)
      if (entry.expiresAt <= now) this.sourceCache.delete(key);
    this.sourceCache.delete(id);
    // Map iteration follows insertion order, so the first key is the oldest entry.
    const oldest = this.sourceCache.keys().next().value;
    if (this.sourceCache.size >= SevenTvAdapter.SOURCE_CACHE_ENTRIES && oldest !== undefined)
      this.sourceCache.delete(oldest);
    this.sourceCache.set(id, { bytes, expiresAt: now + SevenTvAdapter.SOURCE_CACHE_TTL_MS });
  }

  private static imageUnavailable(
    id: SevenTvEmoteId,
    operation: string,
    details: string,
    retryable = false,
  ): ImageResult {
    logger.write(
      LogLevel.Warn,
      `seventv_image_unavailable operation=${operation} emote=${Logger.field(id)} retryable=${retryable} ${details}`,
    );
    return { ok: false, reason: retryable ? "retryable" : "unavailable" };
  }

  protected override onFirstListener(): void {
    this.startWatching();
  }

  protected override onNoListeners(): void {
    this.stopWatching();
  }

  /** One polling round: re-fetch watched sets/users and emit what changed. Also run by the timer. */
  public async pollOnce(): Promise<void> {
    for (const [id, before] of [...this.watchedUsers]) {
      const raw = await this.pollJson("get_user", id, `${API}/users/${id}`, (value) =>
        isApiUser(value),
      );
      if (!raw) continue;
      const user = mapUser(raw);
      if (before === undefined) this.watchedUsers.set(id, user.activeSetId);
      else if (user.activeSetId !== before) {
        this.watchedUsers.set(id, user.activeSetId);
        this.emit({ type: "active-set-switched", userId: id });
      }
    }
    for (const [id, before] of [...this.watchedSets]) {
      const raw = await this.pollJson("get_set", id, `${API}/emote-sets/${id}`, (value) =>
        isApiSet(value),
      );
      if (!raw) continue;
      const sig = SevenTvAdapter.signature(mapSet(raw));
      if (before === "") this.watchedSets.set(id, sig);
      else if (sig !== before) {
        this.watchedSets.set(id, sig);
        this.emit({ type: "set-changed", setId: id });
      }
    }
  }

  private async pollJson<T>(
    operation: string,
    id: string,
    url: string,
    valid: (payload: unknown) => payload is T,
  ): Promise<T | null> {
    const fields = `operation=${operation} object=${Logger.field(id)}`;
    try {
      const result = await this.getJson(url, valid);
      if (!result) logger.write(LogLevel.Warn, `seventv_poll_failed ${fields} reason=not_found`);
      return result;
    } catch (error) {
      logger.write(LogLevel.Warn, `seventv_poll_failed ${fields} ${Logger.failure(error)}`);
      return null;
    }
  }

  // A lookup can see a change before the EventAPI or a poll does, so it reports the change itself:
  // only the Servers of that user or set sync, and no later change would catch up the others.
  private watchUser(user: SevenTvUser): void {
    const before = this.watchedUsers.get(user.id);
    this.watchedUsers.set(user.id, user.activeSetId);
    this.events?.watch("user.update", user.id);
    if (before !== undefined && before !== user.activeSetId)
      this.emit({ type: "active-set-switched", userId: user.id });
  }

  private watchSet(set: SevenTvEmoteSet): void {
    const before = this.watchedSets.get(set.id);
    const signature = SevenTvAdapter.signature(set);
    this.watchedSets.set(set.id, signature);
    this.events?.watch("emote_set.update", set.id);
    if (before && before !== signature) this.emit({ type: "set-changed", setId: set.id });
  }

  private startWatching(): void {
    if (this.opts.enableEvents !== false) {
      const createSocket =
        this.opts.createSocket ?? ((url: string) => new WebSocketEventSocket(url));
      this.events = new EventApiClient({ createSocket, onDispatch: (d) => this.onDispatch(d) });
      for (const id of this.watchedUsers.keys()) this.events.watch("user.update", id);
      for (const id of this.watchedSets.keys()) this.events.watch("emote_set.update", id);
      this.events.start();
    }
    const interval = this.opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (interval > 0) {
      this.pollTimer = setInterval(() => {
        void this.pollOnce().catch((error: unknown) =>
          logger.write(
            LogLevel.Error,
            `seventv_poll_failed operation=poll_round ${Logger.failure(error)}`,
          ),
        );
      }, interval);
      this.pollTimer.unref();
    }
  }

  private stopWatching(): void {
    this.events?.stop();
    this.events = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private onDispatch(d: Dispatch): void {
    if (d.type === "emote_set.update") {
      if (!this.watchedSets.has(d.objectId)) return;
      // forget the snapshot so the next poll does not report the same change again
      this.watchedSets.set(d.objectId, "");
      this.emit({ type: "set-changed", setId: d.objectId });
    } else {
      if (!this.watchedUsers.has(d.objectId)) return;
      const keys = d.changedKeys;
      if (keys.length > 0 && !keys.includes("connections")) return;
      this.watchedUsers.set(d.objectId, undefined);
      this.emit({ type: "active-set-switched", userId: d.objectId });
    }
  }

  private http(url: string, init?: RequestInit): Promise<Response> {
    const signal = AbortSignal.timeout(this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    return (this.opts.fetch ?? fetch)(url, { ...init, signal });
  }

  /** GET JSON; 400/404 mean "no such thing" and give null, anything else non-OK throws. */
  private async getJson<T>(
    url: string,
    valid: (payload: unknown) => payload is T,
  ): Promise<T | null> {
    let status: number | undefined;
    try {
      const res = await this.http(url);
      status = res.status;
      if (
        status === constants.HTTP_STATUS_NOT_FOUND ||
        status === constants.HTTP_STATUS_BAD_REQUEST
      )
        return null;
      if (!res.ok) throw new SevenTvRequestError("7TV request returned an HTTP error", status);
      const json: unknown = await res.json().catch((cause: unknown) => {
        if (cause instanceof SyntaxError)
          throw new InvalidSevenTvPayloadError("7TV response is not JSON", status, { cause });
        throw cause;
      });
      if (!valid(json)) throw new InvalidSevenTvPayloadError("7TV response has an invalid payload");
      return json;
    } catch (cause) {
      if (cause instanceof SevenTvRequestError) throw cause;
      throw new SevenTvRequestError("7TV request failed", status, { cause });
    }
  }

  private static signature(set: SevenTvEmoteSet): string {
    return set.emotes.map((e) => `${e.id}:${e.name}`).join("|") || "-";
  }
}
