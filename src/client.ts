import type {
  AuthTokens,
  Notebook,
  SourceSummary,
  SourceDetail,
  ResearchResult,
  ResearchSource,
  StudioArtifact,
  QueryResponse,
} from "./types.js";
import {
  RPC_IDS,
  DEFAULT_TIMEOUT,
  EXTENDED_TIMEOUT,
  OWNERSHIP_MINE,
  SOURCE_TYPES,
  RESULT_TYPES,
  RESEARCH_SOURCES,
  RESEARCH_MODES,
  STUDIO_TYPES,
  AUDIO_FORMATS,
  AUDIO_LENGTHS,
  VIDEO_FORMATS,
  VIDEO_STYLES,
  INFOGRAPHIC_ORIENTATIONS,
  INFOGRAPHIC_DETAILS,
  SLIDE_DECK_FORMATS,
  SLIDE_DECK_LENGTHS,
  FLASHCARD_DIFFICULTIES,
  FLASHCARD_COUNT_DEFAULT,
  REPORT_FORMATS,
  CLIENT_CONTEXT,
  isNotebookLmUrl,
} from "./constants.js";
import {
  extractCsrfFromPage,
  extractSessionIdFromPage,
} from "./auth.js";
import { AuthState } from "./rpc/auth-state.js";
import { RpcTransport } from "./rpc/transport.js";
import {
  extractTextFromBlocks as extractWireText,
  sourceTypeCode,
  studioArtifactId,
  studioDownloadUrl,
  studioTypeName,
} from "./rpc/wire.js";

export class AuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthenticationError";
  }
}

export class RpcError extends Error {
  constructor(
    rpcId: string,
    readonly codes: unknown[],
  ) {
    super(`NotebookLM RPC ${rpcId} failed with error code(s) ${JSON.stringify(codes)}`);
    this.name = "RpcError";
  }
}

// Type of a Drive source, from the MIME type the caller passed (the
// response row for Drive adds has not been recorded live).
function driveSourceType(mimeType: string): string {
  if (mimeType === "application/vnd.google-apps.document") return "google_docs";
  if (mimeType === "application/vnd.google-apps.presentation" || mimeType === "application/vnd.google-apps.spreadsheet") {
    return "google_slides_sheets";
  }
  if (mimeType === "application/pdf") return "pdf";
  return "unknown";
}

export class NotebookLMClient {
  private auth: AuthState;
  private transport: RpcTransport;
  private conversationHistory: Map<string, unknown[]> = new Map();
  private queryTimeout: number;

  constructor(tokens: AuthTokens, queryTimeout: number = EXTENDED_TIMEOUT) {
    this.auth = new AuthState(tokens);
    this.transport = new RpcTransport(this.auth, queryTimeout);
    this.queryTimeout = queryTimeout;
  }

  // ─── Core HTTP/RPC ───────────────────────────────────

  private extractRpcResult(parsed: unknown[], rpcId: string): unknown {
    for (const chunk of parsed) {
      if (!Array.isArray(chunk)) continue;
      for (const item of chunk) {
        if (!Array.isArray(item)) continue;

        // Extract Session ID if provided by Google
        if (item[0] === "af.httprm" && item.length >= 3 && typeof item[2] === "string") {
          this.auth.recordSessionId(item[2]);
        }

        if (item.length < 3) continue;
        if (item[0] === "wrb.fr" && item[1] === rpcId) {
          // item[5] holds the error code array when the call fails. null/absent = success.
          // Auth errors (code 16) trigger token refresh; any other non-empty error code
          // is a real server-side failure and must not be silently swallowed.
          const errorCodes = Array.isArray(item[5]) ? (item[5] as unknown[]) : null;
          if (errorCodes && errorCodes.length > 0) {
            if (errorCodes.includes(16)) {
              throw new AuthenticationError(
                "Authentication expired. Run `npx @m4ykeldev/notebooklm-mcp auth` to re-authenticate.",
              );
            }
            throw new RpcError(rpcId, errorCodes);
          }

          const resultStr = item[2];
          if (typeof resultStr === "string") {
            try {
              return JSON.parse(resultStr);
            } catch {
              return resultStr;
            }
          }
          return resultStr;
        }
      }
    }
    return null;
  }

  private async execute(
    rpcId: string,
    params: unknown,
    sourcePath = "/",
    timeout: number = DEFAULT_TIMEOUT,
    isRetry = false,
  ): Promise<unknown> {
    // If CSRF or SID are missing, try to extract them first. Deliberately
    // outside the try: a signed-out landing page must fail clearly, not start
    // the browser recovery (it kills Chrome on the shared profile).
    if (!this.auth.csrfToken || !this.auth.sessionId) {
      await this.refreshAuthTokens();
    }

    try {
      const envelopes = await this.transport.callBatchexecute(
        rpcId,
        params,
        sourcePath,
        timeout,
      );
      return this.extractRpcResult(envelopes, rpcId);
    } catch (e) {
      if (e instanceof AuthenticationError && !isRetry) {
        console.error("🔄 Session expired. Checking for updated tokens on disk...");

        // Try to reload tokens from disk first
        if (await this.auth.reloadIfNewer()) {
          console.error("✅ Found fresher tokens on disk. Retrying with new tokens...");
          return this.execute(rpcId, params, sourcePath, timeout, true);
        }

        console.error("🔄 Effortlessly restoring your connection in the background...");
        try {
          await this.auth.refreshOnce();

          // Warm up session with a real RPC call (Settings)
          try {
            await this.execute(RPC_IDS.SETTINGS, [null, 1], "/", 5000, true);
          } catch {
            // ignore warmup error
          }

          await new Promise((r) => setTimeout(r, 1000));

          // Retry original request
          return this.execute(rpcId, params, sourcePath, timeout, true);
        } catch (finalError) {
          console.error("❌ Authentication failed:", (finalError as Error).message);
          throw e;
        }
      }
      throw e;
    }
  }

  private async refreshAuthTokens(): Promise<void> {
    const { html, url } = await this.transport.fetchLandingHtml(DEFAULT_TIMEOUT);
    if (!isNotebookLmUrl(url)) {
      throw new AuthenticationError(
        `NotebookLM redirected to ${url || "an unknown page"} (Google sign-in): the session is signed out. Run \`npx @m4ykeldev/notebooklm-mcp auth\` to re-authenticate.`,
      );
    }
    const csrf = extractCsrfFromPage(html);
    const sid = extractSessionIdFromPage(html);

    if (!csrf) {
      throw new AuthenticationError(
        "NotebookLM page has no CSRF token: the session is likely signed out. Run `npx @m4ykeldev/notebooklm-mcp auth` to re-authenticate.",
      );
    }
    this.auth.recordCsrfToken(csrf);
    console.error("✅ New CSRF token extracted.");

    if (sid) {
      this.auth.recordSessionId(sid);
      console.error("✅ New Session ID extracted.");
    } else {
      console.error("⚠️ Failed to extract Session ID from page.");
    }
  }

  // ─── Notebook Methods ────────────────────────────────

  private parseTimestamp(ts: unknown): string | null {
    if (Array.isArray(ts) && ts.length >= 1 && typeof ts[0] === "number") {
      return new Date(ts[0] * 1000).toISOString();
    }
    return null;
  }

  private parseNotebook(data: unknown): Notebook {
    if (!Array.isArray(data)) {
      throw new Error(
        "Invalid notebook data received from Google. This usually happens if the notebook ID is incorrect, it was deleted, or you don't have permission to access it.",
      );
    }

    // Unwrap if Google returns [[notebookData]]
    let d = data as any[];
    if (d.length > 0 && Array.isArray(d[0]) && typeof d[0][2] === "string" && d[0][2].includes("-")) {
      d = d[0];
    }

    const sources: SourceSummary[] = [];
    if (Array.isArray(d[1])) {
      for (const s of d[1]) {
        if (Array.isArray(s) && s[0]) {
          sources.push({
            id: Array.isArray(s[0]) ? s[0][0] : String(s[0]),
            title: s[1] || "Untitled",
            type: SOURCE_TYPES.getName(sourceTypeCode(s)),
          });
        }
      }
    }

    const meta = d[5] as any[] | undefined;
    return {
      id: d[2] || "",
      title: d[0] || "Untitled",
      emoji: d[3] || null,
      sources,
      is_shared: meta?.[1] === true,
      ownership: meta?.[0] === OWNERSHIP_MINE ? "mine" : "shared",
      created_at: meta ? this.parseTimestamp(meta[8]) : null,
      modified_at: meta ? this.parseTimestamp(meta[5]) : null,
    };
  }

  async listNotebooks(maxResults = 100): Promise<Notebook[]> {
    const result = await this.execute(
      RPC_IDS.LIST_NOTEBOOKS,
      [null, maxResults],
    );
    if (!Array.isArray(result) || !Array.isArray(result[0])) return [];

    const notebooks: Notebook[] = [];
    for (const item of result[0]) {
      if (Array.isArray(item)) {
        notebooks.push(this.parseNotebook(item));
      }
    }
    return notebooks.slice(0, maxResults);
  }

  async getNotebook(notebookId: string): Promise<Notebook> {
    const result = await this.execute(
      RPC_IDS.GET_NOTEBOOK,
      [notebookId],
      `/notebook/${notebookId}`,
    );
    return this.parseNotebook(result);
  }

  async createNotebook(title: string): Promise<Notebook> {
    const result = await this.execute(RPC_IDS.CREATE_NOTEBOOK, [
      title,
    ]);
    return this.parseNotebook(result);
  }

  async renameNotebook(notebookId: string, newTitle: string): Promise<void> {
    await this.execute(
      RPC_IDS.RENAME_NOTEBOOK,
      [notebookId, [[null, null, null, [null, newTitle]]]],
      `/notebook/${notebookId}`,
    );
  }

  async deleteNotebook(notebookId: string): Promise<void> {
    // Wire format: [[notebookId], [2]] — id wrapped in an array plus the
    // project-context tag. The bare [notebookId] form Google rejects with
    // INVALID_ARGUMENT (error code 3).
    await this.execute(
      RPC_IDS.DELETE_NOTEBOOK,
      [[notebookId], [2]],
      `/notebook/${notebookId}`,
    );
  }

  async describeNotebook(notebookId: string): Promise<{ summary: string; suggested_questions: string[] }> {
    const result = await this.execute(
      RPC_IDS.GET_SUMMARY,
      [notebookId, null, [2]],
      `/notebook/${notebookId}`,
    );
    // Recorded 2026-10: [[[summary], [[[question, prompt], ...]], null, null, null, [[question, n], ...]], token]
    const guide = Array.isArray(result) && Array.isArray(result[0]) ? (result[0] as any[]) : [];
    const summary = Array.isArray(guide[0]) && typeof guide[0][0] === "string" ? guide[0][0] : "";
    const pairs = Array.isArray(guide[1]?.[0]) ? (guide[1][0] as unknown[]) : [];
    const suggested_questions = pairs
      .map((p) => (Array.isArray(p) && typeof p[0] === "string" ? p[0] : null))
      .filter((q): q is string => q !== null);
    return { summary, suggested_questions };
  }

  // ─── Source Methods ──────────────────────────────────

  async addUrlSource(
    notebookId: string,
    url: string,
  ): Promise<SourceSummary> {
    // By hostname: a substring test typed https://example.com/?r=youtube.com as YouTube.
    let host = "";
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      // not a URL; NotebookLM will reject it below
    }
    const isYouTube = host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com");

    const sourceData = isYouTube
      ? [null, null, null, null, null, null, null, [url], null, null, 1]
      : [null, null, [url], null, null, null, null, null, null, null, 1];

    // Like research import, NotebookLM fetches the page server-side and
    // answers code 9 when it can't; the source may still be listed (seen live
    // 2026-10-19), so point the caller at notebook_get rather than a blind retry.
    let result: unknown;
    try {
      result = await this.execute(
        RPC_IDS.ADD_SOURCE,
        [
          [sourceData],
          notebookId,
          [2],
          [1, null, null, null, null, null, null, null, null, null, [1]],
        ],
        `/notebook/${notebookId}`,
        EXTENDED_TIMEOUT,
      );
    } catch (e) {
      if (e instanceof RpcError && e.codes.includes(9)) {
        throw new Error(
          `NotebookLM could not fetch ${url}. It may be private, blocked or temporarily unreachable. Check notebook_get: ` +
            "if the source is listed anyway, keep it or delete it; otherwise retry, or add the text with source_add_text.",
        );
      }
      throw e;
    }

    const data = result as any[];
    const source = data?.[0]?.[0];
    return {
      id: Array.isArray(source?.[0]) ? source[0][0] : String(source?.[0] || ""),
      title: source?.[1] || url,
      type: isYouTube ? "youtube" : "web_page",
    };
  }

  async addTextSource(
    notebookId: string,
    text: string,
    title: string,
  ): Promise<SourceSummary> {
    const sourceData = [
      null,
      [title, text],
      null,
      2,
      null,
      null,
      null,
      null,
      null,
      null,
      1,
    ];

    const result = await this.execute(
      RPC_IDS.ADD_SOURCE,
      [
        [sourceData],
        notebookId,
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]],
      ],
      `/notebook/${notebookId}`,
      EXTENDED_TIMEOUT,
    );

    const data = result as any[];
    const source = data?.[0]?.[0];
    return {
      id: Array.isArray(source?.[0]) ? source[0][0] : String(source?.[0] || ""),
      title: source?.[1] || title,
      type: "pasted_text",
    };
  }

  async addDriveSource(
    notebookId: string,
    documentId: string,
    title: string,
    mimeType: string,
  ): Promise<SourceSummary> {
    const sourceData = [
      [documentId, mimeType, 1, title],
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      1,
    ];

    const result = await this.execute(
      RPC_IDS.ADD_SOURCE,
      [
        [sourceData],
        notebookId,
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]],
      ],
      `/notebook/${notebookId}`,
      EXTENDED_TIMEOUT,
    );

    const data = result as any[];
    const source = data?.[0]?.[0];
    return {
      id: Array.isArray(source?.[0]) ? source[0][0] : String(source?.[0] || ""),
      title: source?.[1] || title,
      type: driveSourceType(mimeType),
    };
  }

  async getSource(
    sourceId: string,
    notebookId: string,
  ): Promise<SourceDetail> {
    const result = await this.execute(
      RPC_IDS.GET_SOURCE,
      [[sourceId]],
      `/notebook/${notebookId}`,
    );
    const data = result as any[];
    const meta = data?.[0];
    return {
      id: sourceId,
      title: meta?.[1] || "Untitled",
      type: SOURCE_TYPES.getName(sourceTypeCode(meta)),
      content: extractWireText(data?.[3]),
      summary: null,
      keywords: [],
    };
  }

  async getSourceGuide(
    sourceId: string,
    notebookId: string,
  ): Promise<{ summary: string; keywords: string[] }> {
    const result = await this.execute(
      RPC_IDS.GET_SOURCE_GUIDE,
      [sourceId, notebookId, [2]],
      `/notebook/${notebookId}`,
    );
    const data = result as any[];
    return {
      summary: data?.[0] || "",
      keywords: Array.isArray(data?.[1]) ? data[1] : [],
    };
  }

  async syncDrive(sourceIds: string[], notebookId: string): Promise<void> {
    for (const sourceId of sourceIds) {
      await this.execute(
        RPC_IDS.SYNC_DRIVE,
        [sourceId, notebookId],
        `/notebook/${notebookId}`,
        EXTENDED_TIMEOUT,
      );
    }
  }

  async deleteSource(sourceId: string, notebookId: string): Promise<void> {
    // Wire format: [[[sourceId]], [2]] — array of source-id wrappers, plus project-context tag.
    // The notebook ID goes in the source-path URL param (already handled by execute()),
    // not in the payload. Passing the notebook ID in the payload yields INVALID_ARGUMENT.
    await this.execute(
      RPC_IDS.DELETE_SOURCE,
      [[[sourceId]], [2]],
      `/notebook/${notebookId}`,
    );
  }

  // ─── Query Method ────────────────────────────────────

  async query(
    notebookId: string,
    queryText: string,
    sourceIds?: string[],
    conversationId?: string,
    isRetry = false,
  ): Promise<QueryResponse> {
    // Outside the try for the same reason as in execute().
    if (!this.auth.csrfToken || !this.auth.sessionId) {
      await this.refreshAuthTokens();
    }

    const history = conversationId
      ? this.conversationHistory.get(conversationId) || []
      : [];

    const sourcesNested = sourceIds ? sourceIds.map((sid) => [[sid]]) : [];

    // Discovered format: [sources, query, history, config, convId, null, null, notebookId, 1]
    const params = [
      sourcesNested,
      queryText,
      history,
      CLIENT_CONTEXT,
      conversationId || null,
      null,
      null,
      notebookId,
      1,
    ];

    try {
      const fReq = JSON.stringify([null, JSON.stringify(params)]);
      const bodyParts = [`f.req=${encodeURIComponent(fReq)}`];
      if (this.auth.csrfToken) {
        bodyParts.push(`at=${encodeURIComponent(this.auth.csrfToken)}`);
      }
      if (this.auth.sessionId) {
        bodyParts.push(`f.sid=${encodeURIComponent(this.auth.sessionId)}`);
      }
      const body = bodyParts.join("&");

      const parsed = await this.transport.callQuery(
        notebookId,
        body,
        this.queryTimeout,
      );

      let bestAnswer = "";
      let convId: string | null = conversationId || null;

      for (const chunk of parsed) {
        if (!Array.isArray(chunk)) continue;
        for (const item of chunk) {
          if (!Array.isArray(item) || item.length < 3) continue;
          if (item[0] === "wrb.fr") {
            // Check for auth error (code 16)
            if (
              item.length > 6 &&
              item[6] === "generic" &&
              Array.isArray(item[5]) &&
              item[5].includes(16)
            ) {
              throw new AuthenticationError(
                "Authentication expired. Run `npx @m4ykeldev/notebooklm-mcp auth` to re-authenticate.",
              );
            }

            const resultStr = item[2];
            if (typeof resultStr === "string") {
              try {
                const data = JSON.parse(resultStr);
                if (Array.isArray(data) && Array.isArray(data[0])) {
                  // Format: [[answer, null, [convId, messageId, n], null, [formatting]], ...]
                  const inner = data[0];
                  const answer = inner[0];
                  if (typeof answer === "string" && answer.length > bestAnswer.length) {
                    bestAnswer = answer;
                  }
                  if (Array.isArray(inner[2]) && typeof inner[2][0] === "string") convId = inner[2][0];
                }
              } catch {
                // skip
              }
            }
          }
        }
      }

      // Store history for next turn
      if (convId && bestAnswer) {
        const previous = this.conversationHistory.get(convId) || [];
        // Newest turn first, answer before question — the order the web app sends.
        this.conversationHistory.set(
          convId,
          [[bestAnswer, null, 2], [queryText, null, 1], ...previous].slice(0, 10),
        );
      }

      return {
        answer: bestAnswer,
        conversation_id: convId,
        sources_used: [],
      };
    } catch (e) {
      if (e instanceof AuthenticationError && !isRetry) {
        console.error("🔄 Session expired. Checking for updated tokens on disk...");

        // Try to reload tokens from disk first
        if (await this.auth.reloadIfNewer()) {
          console.error("✅ Found fresher tokens on disk. Retrying with new tokens...");
          return this.query(notebookId, queryText, sourceIds, conversationId, true);
        }

        console.error("🔄 Effortlessly restoring your connection in the background...");
        try {
          await this.auth.refreshOnce();

          // Warm up session with a real RPC call (Settings)
          try {
            await this.execute(RPC_IDS.SETTINGS, [null, 1], "/", 5000, true);
          } catch {
            // ignore warmup error
          }

          await new Promise((r) => setTimeout(r, 1000));

          // Retry original request
          return this.query(notebookId, queryText, sourceIds, conversationId, true);
        } catch (finalError) {
          console.error("❌ Authentication failed:", (finalError as Error).message);
          throw e;
        }
      }
      if ((e as Error).name === "AbortError") {
        throw new Error("Query timed out. Try increasing the timeout with --query-timeout.");
      }
      throw e;
    }
  }

  // ─── Research Methods ────────────────────────────────

  async startResearch(
    notebookId: string,
    queryText: string,
    source = "web",
    mode = "fast",
  ): Promise<{ taskId: string }> {
    const sourceCode = RESEARCH_SOURCES.getCode(source);
    const modeCode = RESEARCH_MODES.getCode(mode);

    let result: unknown;
    if (modeCode === 5) {
      // Deep research
      result = await this.execute(
        RPC_IDS.START_DEEP_RESEARCH,
        [null, [1], [queryText, sourceCode], 5, notebookId],
        `/notebook/${notebookId}`,
      );
    } else {
      // Fast research
      result = await this.execute(
        RPC_IDS.START_FAST_RESEARCH,
        [[queryText, sourceCode], null, 1, notebookId],
        `/notebook/${notebookId}`,
      );
    }

    const data = result as any[];
    return { taskId: data?.[0] || "" };
  }

  async pollResearch(
    notebookId: string,
    taskId?: string,
  ): Promise<ResearchResult[]> {
    const result = await this.execute(
      RPC_IDS.POLL_RESEARCH,
      [null, null, notebookId],
      `/notebook/${notebookId}`,
    );

    const data = result as any[];
    if (!Array.isArray(data?.[0])) return [];

    const results: ResearchResult[] = [];
    for (const task of data[0]) {
      if (!Array.isArray(task)) continue;
      const tid = task[0];
      if (taskId && tid !== taskId) continue;

      const taskInfo = task[1] as any[];
      const statusCode = taskInfo?.[4];
      const statusMap: Record<number, ResearchResult["status"]> = {
        1: "in_progress",
        2: "completed",
        6: "imported",
        // Seen after an import that created no source; the task can be imported again.
        7: "import_failed",
      };

      const sources: ResearchSource[] = [];
      const sourcesArray = taskInfo?.[3]?.[0];
      if (Array.isArray(sourcesArray)) {
        for (const s of sourcesArray) {
          if (Array.isArray(s)) {
            sources.push({
              url: s[0] || null,
              title: s[1] || "",
              description: s[2] || null,
              type: RESULT_TYPES.getName(s[3] ?? null),
            });
          }
        }
      }

      results.push({
        task_id: tid,
        // An unmapped code is reported as such: callers poll while "in_progress".
      status: statusMap[statusCode] ?? (statusCode == null ? "in_progress" : "unknown"),
        query: taskInfo?.[1]?.[0] || "",
        sources,
        summary: taskInfo?.[3]?.[1] || null,
      });
    }

    return results;
  }

  async importResearch(
    notebookId: string,
    taskId: string,
    sourceIndices?: number[],
  ): Promise<{ requested: number; imported: number; skipped: number }> {
    const task = (await this.pollResearch(notebookId, taskId))[0];
    if (!task) {
      throw new Error(`Research task ${taskId} not found in notebook ${notebookId}.`);
    }
    if (task.status === "in_progress") {
      throw new Error(`Research task ${taskId} is still running; wait until research_status reports "completed".`);
    }
    // Only web results have been observed on the wire; Drive results carry no
    // URL and their import shape is unknown. Without indices, import the web
    // results; with indices, refuse a Drive result rather than skip it.
    let picked: ResearchSource[];
    let skipped = 0;
    if (sourceIndices) {
      if (sourceIndices.length === 0) {
        throw new Error("source_indices must list at least one index; omit it to import every web result.");
      }
      picked = [...new Set(sourceIndices)].map((i) => {
        const s = task.sources[i];
        if (!s) {
          throw new Error(`Source index ${i} out of range (task has ${task.sources.length} sources).`);
        }
        return s;
      });
      const withoutUrl = picked.filter((s) => !s.url).length;
      if (withoutUrl > 0) {
        throw new Error(`Only web results can be imported; ${withoutUrl} selected source(s) have no URL.`);
      }
    } else {
      picked = task.sources.filter((s) => s.url);
      skipped = task.sources.length - picked.length;
      if (picked.length === 0) {
        throw new Error(`Research task ${taskId} has no web results to import.`);
      }
    }
    // Entry shape recorded from the web app (2026-10).
    const entries = picked.map((s) => [null, null, [s.url, s.title], null, null, null, null, null, null, null, 2]);
    // NotebookLM fetches each URL on import and drops the ones it can't reach;
    // when none succeed the whole call fails with code 9.
    let result: unknown;
    try {
      result = await this.execute(
        RPC_IDS.IMPORT_RESEARCH,
        [CLIENT_CONTEXT, [1], taskId, notebookId, entries],
        `/notebook/${notebookId}`,
        EXTENDED_TIMEOUT,
      );
    } catch (e) {
      if (e instanceof RpcError && e.codes.includes(9)) {
        throw new Error(
          `NotebookLM could not fetch any of the ${entries.length} selected source(s). These failures are often transient: retry, or pick other results.`,
        );
      }
      throw e;
    }
    const createdSources = Array.isArray(result) ? result[0] : null;
    if (!Array.isArray(createdSources)) {
      throw new Error("NotebookLM returned an unexpected response to the import; check the notebook before retrying.");
    }
    return { requested: entries.length, imported: createdSources.length, skipped };
  }

  // ─── Studio Methods ──────────────────────────────────

  private formatSourcesNested(sourceIds: string[]): unknown[] {
    return sourceIds.map((sid) => [[sid]]);
  }

  private formatSourcesSimple(sourceIds: string[]): unknown[] {
    return sourceIds.map((sid) => [sid]);
  }

  async createAudioOverview(
    notebookId: string,
    sourceIds: string[],
    options: {
      format?: string;
      length?: string;
      language?: string;
      focus_prompt?: string;
    } = {},
  ): Promise<string> {
    const formatCode = AUDIO_FORMATS.getCode(options.format || "deep_dive");
    const lengthCode = AUDIO_LENGTHS.getCode(options.length || "default");
    const sourcesNested = this.formatSourcesNested(sourceIds);
    const sourcesSimple = this.formatSourcesSimple(sourceIds);

    const audioOptions = [
      null,
      [
        options.focus_prompt || null,
        lengthCode,
        null,
        sourcesSimple,
        options.language || null,
        null,
        formatCode,
      ],
    ];

    const content = [
      null,
      null,
      STUDIO_TYPES.getCode("audio"),
      sourcesNested,
      null,
      null,
      audioOptions,
    ];

    const result = await this.execute(
      RPC_IDS.CREATE_STUDIO,
      [[2], notebookId, content],
      `/notebook/${notebookId}`,
    );
    return studioArtifactId(result);
  }

  async createVideoOverview(
    notebookId: string,
    sourceIds: string[],
    options: {
      format?: string;
      visual_style?: string;
      language?: string;
      focus_prompt?: string;
    } = {},
  ): Promise<string> {
    const formatCode = VIDEO_FORMATS.getCode(options.format || "explainer");
    const styleCode = VIDEO_STYLES.getCode(
      options.visual_style || "auto_select",
    );
    const sourcesNested = this.formatSourcesNested(sourceIds);
    const sourcesSimple = this.formatSourcesSimple(sourceIds);

    const videoOptions = [
      null,
      null,
      [
        sourcesSimple,
        options.language || null,
        options.focus_prompt || null,
        null,
        formatCode,
        styleCode,
      ],
    ];

    const content = [
      null,
      null,
      STUDIO_TYPES.getCode("video"),
      sourcesNested,
      null,
      null,
      null,
      null,
      videoOptions,
    ];

    const result = await this.execute(
      RPC_IDS.CREATE_STUDIO,
      [[2], notebookId, content],
      `/notebook/${notebookId}`,
    );
    return studioArtifactId(result);
  }

  async createInfographic(
    notebookId: string,
    sourceIds: string[],
    options: {
      orientation?: string;
      detail_level?: string;
      language?: string;
      focus_prompt?: string;
    } = {},
  ): Promise<string> {
    const orientationCode = INFOGRAPHIC_ORIENTATIONS.getCode(
      options.orientation || "landscape",
    );
    const detailCode = INFOGRAPHIC_DETAILS.getCode(
      options.detail_level || "standard",
    );
    const sourcesNested = this.formatSourcesNested(sourceIds);

    const infographicOptions = [
      [
        options.focus_prompt || null,
        options.language || null,
        null,
        orientationCode,
        detailCode,
      ],
    ];

    // positions 4-13 are null
    const content: unknown[] = [
      null,
      null,
      STUDIO_TYPES.getCode("infographic"),
      sourcesNested,
    ];
    for (let i = 0; i < 10; i++) content.push(null);
    content.push(infographicOptions);

    const result = await this.execute(
      RPC_IDS.CREATE_STUDIO,
      [[2], notebookId, content],
      `/notebook/${notebookId}`,
    );
    return studioArtifactId(result);
  }

  async createSlideDeck(
    notebookId: string,
    sourceIds: string[],
    options: {
      format?: string;
      length?: string;
      language?: string;
      focus_prompt?: string;
    } = {},
  ): Promise<string> {
    const formatCode = SLIDE_DECK_FORMATS.getCode(
      options.format || "detailed_deck",
    );
    const lengthCode = SLIDE_DECK_LENGTHS.getCode(options.length || "default");
    const sourcesNested = this.formatSourcesNested(sourceIds);

    const slideDeckOptions = [
      [
        options.focus_prompt || null,
        options.language || null,
        formatCode,
        lengthCode,
      ],
    ];

    // positions 4-15 are null
    const content: unknown[] = [
      null,
      null,
      STUDIO_TYPES.getCode("slide_deck"),
      sourcesNested,
    ];
    for (let i = 0; i < 12; i++) content.push(null);
    content.push(slideDeckOptions);

    const result = await this.execute(
      RPC_IDS.CREATE_STUDIO,
      [[2], notebookId, content],
      `/notebook/${notebookId}`,
    );
    return studioArtifactId(result);
  }

  async createReport(
    notebookId: string,
    sourceIds: string[],
    options: {
      report_format?: string;
      custom_prompt?: string;
      language?: string;
      interactive?: boolean;
    } = {},
  ): Promise<string> {
    const formatName = options.report_format || "Briefing Doc";
    const fmt = REPORT_FORMATS[formatName];
    if (!fmt) {
      throw new Error(`Invalid report_format "${formatName}". Options: ${Object.keys(REPORT_FORMATS).join(", ")}`);
    }
    const prompt =
      formatName === "Create Your Own"
        ? options.custom_prompt || ""
        : fmt.prompt;

    const sourcesNested = this.formatSourcesNested(sourceIds);
    const sourcesSimple = this.formatSourcesSimple(sourceIds);

    // Web UI "Crear informe" offers Formato Interactivo vs Documento. The RPC
    // carries it in the last slot of the inner options array (verified by
    // capturing the web app's batchexecute: interactive sends true here,
    // document sends false/null). Default stays document (false) so existing
    // callers keep plain-text behaviour; pass interactive:true for the
    // Studio-embedded interactive report.
    const reportOptions = [
      null,
      [
        fmt.title,
        fmt.description,
        null,
        sourcesSimple,
        options.language || null,
        prompt,
        null,
        options.interactive ? true : false,
      ],
    ];

    const content = [
      null,
      null,
      STUDIO_TYPES.getCode("report"),
      sourcesNested,
      null,
      null,
      null,
      reportOptions,
    ];

    const result = await this.execute(
      RPC_IDS.CREATE_STUDIO,
      [[2], notebookId, content],
      `/notebook/${notebookId}`,
    );
    return studioArtifactId(result);
  }

  async createFlashcards(
    notebookId: string,
    sourceIds: string[],
    difficulty = "medium",
  ): Promise<string> {
    const difficultyCode = FLASHCARD_DIFFICULTIES.getCode(difficulty);
    const sourcesNested = this.formatSourcesNested(sourceIds);

    const flashcardOptions = [
      null,
      [1, null, null, null, null, null, [difficultyCode, FLASHCARD_COUNT_DEFAULT]],
    ];

    const content = [
      null,
      null,
      STUDIO_TYPES.getCode("flashcards"),
      sourcesNested,
      null,
      null,
      null,
      null,
      null,
      flashcardOptions,
    ];

    const result = await this.execute(
      RPC_IDS.CREATE_STUDIO,
      [[2], notebookId, content],
      `/notebook/${notebookId}`,
    );
    return studioArtifactId(result);
  }

  async createQuiz(
    notebookId: string,
    sourceIds: string[],
    questionCount = 5,
    difficulty = "medium",
  ): Promise<string> {
    const difficultyCode = FLASHCARD_DIFFICULTIES.getCode(difficulty);
    const sourcesNested = this.formatSourcesNested(sourceIds);

    const quizOptions = [
      null,
      [2, null, null, null, null, null, null, [questionCount, difficultyCode]],
    ];

    const content = [
      null,
      null,
      STUDIO_TYPES.getCode("flashcards"), // shared type with flashcards
      sourcesNested,
      null,
      null,
      null,
      null,
      null,
      quizOptions,
    ];

    const result = await this.execute(
      RPC_IDS.CREATE_STUDIO,
      [[2], notebookId, content],
      `/notebook/${notebookId}`,
    );
    return studioArtifactId(result);
  }

  async pollStudio(notebookId: string): Promise<StudioArtifact[]> {
    const result = await this.execute(
      RPC_IDS.POLL_STUDIO,
      [[2], notebookId],
      `/notebook/${notebookId}`,
    );

    const data = result as any[];
    if (!Array.isArray(data)) return [];

    const artifacts: StudioArtifact[] = [];
    const items = Array.isArray(data[0]) ? data[0] : data;

    for (const item of items) {
      if (!Array.isArray(item)) continue;
      const statusMap: Record<number, StudioArtifact["status"]> = {
        1: "pending",
        2: "generating",
        3: "completed",
        4: "failed",
      };

      artifacts.push({
        id: item[0] || "",
        type: studioTypeName(item),
        status: statusMap[item[4]] || "pending",
        download_url: studioDownloadUrl(item),
      });
    }

    return artifacts;
  }

  // ─── Auth Refresh (tool) ─────────────────────────────

  async refreshAuth(): Promise<void> {
    await this.refreshAuthTokens();
  }
}
