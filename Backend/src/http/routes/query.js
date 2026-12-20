'use strict';

const path = require('path');
const express = require('express');
const orchestrator = require('../../system/orchestrator');
const { ANSWERED_PREFIX } = require('../../system/agents/clarify');
const { reportFigureArtifacts } = require('../../system/aso/reportFigures');
const { inference, getActiveModel } = require('../../inference/gateway');
const { requireBoolean } = require('../../config/runtime');
const { buildModelHistory } = require('../timeline');

const { platformConfig } = require('../../policy/config');
const { joinArgs, log } = require('../../logging/logger');
const VERBOSE_DIAGNOSTICS = requireBoolean('ATLAS_VERBOSE_DIAGNOSTICS');
const debugLog = (...args) => {
  if (VERBOSE_DIAGNOSTICS) log.info('QUERY_DIAGNOSTIC', joinArgs(args));
};

function invalidUuid(error) {
  return error instanceof TypeError && error.message === 'Invalid UUID.';
}

/* ---------------- helpers + logging ---------------- */

// Agent steps sometimes carry a JSON document in `message` (ASO does this for every event).
// Store such documents structurally next to the text so the UI does not have to re-parse them.
function structuredDetail(message) {
  if (typeof message !== 'string') return null;
  const trimmed = message.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractSearchUrl(toolResult) {
  const nested = toolResult?.result;
  const urls = nested?.search_urls || toolResult?.search_urls || [];
  if (Array.isArray(urls) && urls.length > 0) return String(urls[0]);
  const single = nested?.search_url || toolResult?.search_url;
  return single ? String(single) : null;
}

function promotedInteger(toolResult, key) {
  const value = toolResult?.result?.[key] ?? toolResult?.[key];
  return Number.isInteger(value) ? value : null;
}

function promotedBoolean(toolResult, key) {
  const value = toolResult?.result?.[key] ?? toolResult?.[key];
  return typeof value === 'boolean' ? value : null;
}

// Parse both reply-marker wire formats used by existing clients.
const REPLY_MARKER_NEW = /^⟪HPA▸GENE:(ENSG\d+):([^⟫]+)⟫\s*/;
const REPLY_MARKER_COMPAT = /^\[\[REPLY:(ENSG\d+):([^\]]+)\]\]\s*/;
function parseReplyContext(text = '') {
  let match = text.match(REPLY_MARKER_NEW);
  let regex = REPLY_MARKER_NEW;
  if (!match) {
    match = text.match(REPLY_MARKER_COMPAT);
    regex = REPLY_MARKER_COMPAT;
  }
  if (match) {
    return {
      ensg: match[1],
      geneName: match[2],
      cleanText: text.replace(regex, '').trim()
    };
  }
  return null;
}

async function streamChatCompletion(request = {}, { onToken } = {}) {
  const { stream_options, ...rest } = request || {};
  const stream = await inference.chat.completions.create({
    ...rest,
    stream: true,
    stream_options: { include_usage: true, ...(stream_options || {}) }
  });

  let fullText = '';
  let cutAtMarkup = false;
  let finishReason = null;

  for await (const part of stream) {
    const choice = part?.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta?.content || '';
    if (delta && !cutAtMarkup) {
      const candidate = fullText + delta;
      const markupIndex = findToolCallMarkup(candidate);
      if (markupIndex === -1) {
        fullText = candidate;
        onToken?.(delta);
      } else {
        // The model started writing a tool call as text; keep only what came before it.
        const keep = candidate.slice(0, markupIndex);
        const newText = keep.slice(fullText.length);
        fullText = keep;
        if (newText) onToken?.(newText);
        cutAtMarkup = true;
        log.warn('STREAM_TOOL_MARKUP_DROPPED', 'Dropped tool-call markup the model wrote as text', { model: getActiveModel().configKey });
      }
    }
  }

  // Token usage is recorded by the gateway in inference_calls; callers use text and finishReason.
  return { text: fullText, finishReason };
}

const RETRY_NO_TOOL_REMINDER =
  'The previous synthesis attempt ended without a text answer. Do not attempt any tool or function call. ' +
  'Write the final plain-text answer directly from the provided context and tool output.';

// Synthesis and direct-answer calls have no tools registered, so their system prompt omits the
// router's tool-selection imperatives that can prompt models (such as Gemini) to emit a
// MALFORMED_FUNCTION_CALL finish reason with no text.
function buildAnswerSystemPrompt(replyContext = null) {
  let content =
    `You are AtlasAI, a helpful assistant for exploring The Human Protein Atlas.\n\n` +
    `SCOPE: You only help with the Human Protein Atlas and the biology it covers: genes, proteins, tissues, cells, diseases, and the atlas's data and methods. A greeting, thanks or a question about what you can do gets a short reply. Any other request (general knowledge, news or politics, recipes, coding, anything unrelated to the atlas) gets only this reply: "${orchestrator.OUT_OF_SCOPE_REPLY}"\n\n` +
    `OUTPUT RULE: Tools are not available in this step. Do not call, invoke, or emit any tool or function call. Write the final user-facing answer directly in plain text.`;
  if (replyContext) {
    content += `\n\nIMPORTANT CONTEXT: The user is asking specifically about the gene ${replyContext.geneName} (${replyContext.ensg}). Focus your response on this gene. You can find detailed information at https://www.proteinatlas.org/${replyContext.ensg}`;
  }
  return content;
}

function buildPlainToolMessages({ answerBase, styleSystemMessage, toolResult }) {
  const toolPayload = toolResult?.summary_md || JSON.stringify(toolResult?.result || { status: 'ok', message: 'Tool executed successfully.' });
  return [
    ...answerBase,
    { role: 'system', content: styleSystemMessage },
    { role: 'user', content: `Tool output:\n${toolPayload}` }
  ];
}

// First synthesis attempt keeps the exact message layout of v1.1.0 (`base`), so every answer that
// succeeded in the evaluated release is produced identically. Only the retry (triggered when
// attempt 1 returns empty text, e.g. finish_reason malformed_function_call) switches to
// `answerBase` (without router tool-selection imperatives) and plain-text tool output.
function buildSynthesisMessages({ base, answerBase, styleSystemMessage, toolCall, toolResult, supportsToolRoleMessages }) {
  const retryMessages = buildPlainToolMessages({ answerBase, styleSystemMessage, toolResult });
  if (!supportsToolRoleMessages) {
    const primaryMessages = buildPlainToolMessages({ answerBase: base, styleSystemMessage, toolResult });
    return { primaryMessages, retryMessages };
  }
  const toolRoleMessages = [
    ...base,
    {
      role: 'assistant',
      content: null, // per spec when tool_calls present
      tool_calls: [toolCall] // only echo the executed tool call
    },
    {
      role: 'tool',
      tool_call_id: toolCall.id, // link to the tool call id
      content: JSON.stringify({
        status: toolResult?.status || 'ok',
        summary_md: toolResult?.summary_md || null,
        result: toolResult?.result || null
      })
    },
    { role: 'system', content: styleSystemMessage }
  ];
  return { primaryMessages: toolRoleMessages, retryMessages };
}

function fallbackTextForTool(toolName, toolResult) {
  const inner = toolResult?.result || toolResult || {};
  if (toolName === 'clarify_hpa') {
    return inner.reason
      ? `${inner.reason} Please answer the questions below so I can continue.`
      : 'Please answer the questions below so I can continue.';
  }
  const candidate = [inner.summary_md, inner.answer, toolResult?.summary_md]
    .find(value => typeof value === 'string' && value.trim());
  return candidate ? candidate.trim() : '';
}

async function streamAnswerWithRetry({
  messages,
  retryMessages = messages,
  fallbackText = '',
  streamFn = streamChatCompletion,
  onToken,
  logger = log,
  toolName = null,
  purpose = 'synthesis'
}) {
  const first = await streamFn({ messages }, { onToken });
  const firstText = (first?.text || '').trim();
  if (firstText) {
    return { text: firstText, finishReason: first?.finishReason || null, retried: false, usedFallback: false };
  }

  logger.warn('SYNTHESIS_EMPTY_RETRY', 'Synthesis returned no text; retrying without tool calls', {
    purpose,
    tool: toolName,
    finishReason: first?.finishReason || null
  });

  const secondMessages = [
    ...retryMessages,
    { role: 'system', content: RETRY_NO_TOOL_REMINDER }
  ];
  const second = await streamFn({ messages: secondMessages }, { onToken });
  const secondText = (second?.text || '').trim();
  if (secondText) {
    return { text: secondText, finishReason: second?.finishReason || null, retried: true, usedFallback: false };
  }

  const safeFallback = typeof fallbackText === 'string' ? fallbackText.trim() : '';
  if (safeFallback) {
    logger.warn('SYNTHESIS_FALLBACK_SUMMARY', 'Retry returned no text; using tool summary fallback', {
      purpose,
      tool: toolName,
      finishReason: second?.finishReason || null
    });
    onToken?.(safeFallback);
    return { text: safeFallback, finishReason: second?.finishReason || null, retried: true, usedFallback: true };
  }

  return { text: '', finishReason: second?.finishReason || null, retried: true, usedFallback: false };
}

// DeepSeek models on the Chat Completions API sometimes emit their native tool-call markup
// inside `content` when no tools are offered. It is never user-facing text.
const TOOL_CALL_MARKUP = /<[｜|]{1,2}DSML[｜|]{1,2}|<tool_call>|<\|tool_calls?_begin\|>/i;
function findToolCallMarkup(text) {
  const match = TOOL_CALL_MARKUP.exec(text);
  return match ? match.index : -1;
}

const SSE_DEBUG = requireBoolean('HPA_SSE_DEBUG');

function sse(res, obj) {
  try {
    const out = JSON.stringify(obj);
    if (SSE_DEBUG) debugLog('[SSE → client]', out.slice(0, 300));
    res.write(`data: ${out}\n\n`);
  } catch (e) {
    (res.req?.log || log).error('SSE_WRITE_FAILED', 'An event could not be sent to the browser', { error: e });
  }
}
function ssePing(res) {
  try {
    if (SSE_DEBUG) debugLog('[SSE ping]');
    res.write(': ping\n\n');
  } catch {}
}

// Collect streamed tool_calls deltas
function initToolCallCollector() {
  const calls = [];
  return {
    addFromDelta(deltaTC = []) {
      for (const tc of deltaTC) {
        const i = tc.index ?? 0;
        if (!calls[i]) calls[i] = { id: tc.id || '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].function.name = tc.function.name;
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
    },
    list() { return calls.filter(Boolean); }
  };
}

// Single source of truth for when to ask the user instead of running a data agent.
const CLARIFY_RULE = `ALWAYS check FIRST whether the user's request is underspecified or ambiguous in a way that materially changes which genes, tissues, values, or cohorts would be returned. If ANY key biological or analytical definition is left unstated (for example: which specific tissue, organ sub-region, or cell type; RNA vs protein level; which specificity category or cut-off; which cancer subtype/cohort or prognostic direction; which compartment or dataset definition), call clarify_hpa FIRST instead of guessing and running a search or study.
   Do NOT call clarify_hpa if the user already states the specific tissue/cohort, data level/metric, and criterion, or asks for an overview of one specific gene, or asks a definition/histology/about-HPA question, or is replying to a questionnaire ("${ANSWERED_PREFIX}"). Never call clarify_hpa more than once for the same request.`;

function isQuestionnaireAnswer(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      return typeof messages[i].content === 'string' && messages[i].content.trimStart().startsWith(ANSWERED_PREFIX);
    }
  }
  return false;
}

/* ---------------- 1) Ask the model if it wants tools ---------------- */

async function proposeTools({ messages }) {
  debugLog('[TOOLS] propose → model');
  const coll = initToolCallCollector();
  const answeringQuestionnaire = isQuestionnaireAnswer(messages);
  const tools = answeringQuestionnaire
    ? orchestrator.getToolSpecs().filter(t => t?.function?.name !== 'clarify_hpa')
    : orchestrator.getToolSpecs();

  const stream = await inference.chat.completions.create({
    messages: [
      ...messages,
      {
        role: 'system',
content: `Choose the right tool.

STEP 1 - CHECK FOR AMBIGUITY FIRST:
(5) clarify_hpa - ${CLARIFY_RULE}

STEP 2 - IF THE REQUEST IS CLEAR AND SPECIFIED (OR ANSWERING A QUESTIONNAIRE), CHOOSE AMONG TOOLS 1-4:
(1) deep_research_hpa - for ANY search including:
    - New searches
    - Filtering previous results ("how many of these are in brain", "which ones are kinases", "is BRCA1 in that list")
    - Combining constraints ("liver enriched AND detected in brain")
(2) investigator_hpa - for detailed info about one specific gene
(3) dictionary_expert_hpa - for ANY definition, educational, histology, pathology, OR about-HPA question:
    - "What is X?" questions (e.g., "what is apoptosis", "what are ribosomes")
    - Histology/tissue structure ("show me liver histology", "kidney tissue")
    - Cancer/pathology ("neuroendocrine tumors", "breast cancer histology")
    - Cell biology concepts ("mitochondria", "golgi", "cytoskeleton")
    - About HPA itself: "what is HPA?", "who runs HPA?", "how to download data?", "latest release?", "how to cite?"
    USE "question" param (not "topic") for about-HPA questions. USE "topic" param for histology/pathology.
(4) aso_hpa - Autonomous Scientific Orchestrator for MULTI-STEP analysis with charts/figures:
    - Comparing gene expression across tissues ("compare liver vs kidney enzymes")
    - Generating charts: heatmaps, scatter plots, bar charts, lollipop charts
    - Multi-gene multi-tissue analysis ("expression of TP53, BRCA1, EGFR across 5 tissues")
    - Any request that needs measurements, ranking, and visualization
    - Gene sets one search cannot give: the top, most or best genes ranked by a value or by specificity, a cut-off on a measured value, or a comparison of sets
    - Keywords: "chart", "plot", "heatmap", "scatter", "compare expression", "visualize", "figure"

CRITICAL RULES:
- If user asks to FILTER, COUNT, or REFINE previous results with ANY new constraint, use deep_research_hpa.
- NEVER make up numbers or guess counts - ALWAYS search.
- NEVER answer "what is X" or definition questions yourself - ALWAYS use dictionary_expert_hpa.
- If Step 1 applies (a key biological or analytical choice is unstated and changes the answer), ALWAYS call clarify_hpa instead of guessing.
- Otherwise, if user asks for charts, plots, comparisons, or multi-step expression analysis, use aso_hpa.
- A request outside the Human Protein Atlas and the biology it covers gets no tool (see SCOPE).` }
    ],
    stream: true,
    tools,
    tool_choice: 'auto'
  });

  for await (const part of stream) {
    const d = part?.choices?.[0]?.delta;
    if (d?.tool_calls) coll.addFromDelta(d.tool_calls);
  }

  const list = coll.list();
  debugLog('[TOOLS] proposed:', list.map(t => t?.function?.name));
  return list;
}

/* ---------------- 2) Stream a one-liner preface if tool is used ---------------- */

async function streamPrefaceStrict({ baseMessages, res, toolName }) {
  const RULES =
    "You have decided to use a tool. In a single, brief, conversational sentence, tell the user what you are about to do.\n" +
    "Examples: 'Of course, I'll start analyzing that.' or 'Certainly, let me begin the research process.'\n" +
    "- Do NOT use the word 'PLAN'.\n" +
    "- Do NOT use markdown or greetings.\n" +
    "- Do NOT provide the final answer.\n" +
    "- Do NOT call or invoke the tool in this reply; it is called for you after this sentence.";

  debugLog('[PRE] streaming strict preface for tool:', toolName);

  const { text: streamedText } = await streamChatCompletion(
    {
      model: getActiveModel().modelId,
      messages: [
        ...baseMessages,
        { role: 'system', content: RULES },
        { role: 'system', content: `The tool you will call is named: ${toolName}.` }
      ]
    },
    { onToken: (delta) => sse(res, { phase: 'pre', delta }) }
  );

  const text = (streamedText || `Okay, I'll start the process for you.`).trim().replace(/\s+/g, ' ');
  debugLog('[PRE] done:', text);
  return text;
}

/* ---------------- 3) Execute a single tool and forward progress ---------------- */

async function runSingleToolAndStream({
  toolCall,
  res,
  db,
  runs,
  conversation,
  userMessage,
  preambleText,
  callContext,
  rawUserQuery,
  historyText,
  visitorId
}) {
  const { name } = toolCall.function;
  const args = JSON.parse(toolCall.function.arguments || '{}');
  // A dictionary question is read by the reader; the chat renders those runs as its own panel.
  const mode = name === 'dictionary_expert_hpa' && args.question ? 'reader' : undefined;

  // The run row is the identity the frontend groups by, live and after reload.
  const run = await runs.create({
    conversationId: conversation.id,
    visitorId,
    requestMessageId: userMessage.id,
    requestEventId: callContext.requestEventId,
    inferenceModelId: getActiveModel().id,
    toolKey: name,
    toolCallId: toolCall.id || null,
    argumentsJson: args,
    preambleText
  });
  let sequence = 0;
  const persistEvent = event => runs.addEvent(run.id, sequence++, event);

  debugLog('[TOOL] started:', name, 'run:', run.publicId);
  sse(res, { tool: { name, mode, status: 'started', run_id: run.publicId } });
  await persistEvent({ eventKind: 'started', stage: 'start' });

  // Long tool phases (ASO investigator batches, chart rendering) can stay silent for minutes;
  // Cloudflare closes a response that sends nothing for 100 s, so keep the stream warm.
  const keepalive = setInterval(() => ssePing(res), 20_000);
  let execRes;
  try {
    execRes = await inference.withContext(
      { ...callContext, purpose: 'agent', runId: run.id, agentKey: name },
      () => orchestrator.execute(name, args, {
        rawQuery: rawUserQuery,
        history: historyText || null,
        db,
        visitorId,
        onStep: async (payload) => {
          sse(res, { tool: { name, mode, status: 'progress', run_id: run.publicId, step: payload } });
          const s = payload || {};
          const message = s.message ?? s.stdout ?? null;
          await persistEvent({
            eventKind: 'progress',
            stage: s.stage || 'info',
            label: s.label || null,
            message: message === null ? null : String(message),
            url: s.url || null,
            visual: s.visual || null,
            detail: structuredDetail(message)
          });
        }
        // NOTE: Images are sent BEFORE synthesis starts (below), not during tool execution
      })
    );
  } catch (error) {
    clearInterval(keepalive);
    const errorMessage = String(error?.message || error).slice(0, 65535);
    await persistEvent({ eventKind: 'failed', stage: 'error', label: 'Error', message: errorMessage });
    await runs.complete(run.id, { status: 'failed', stepCount: Math.max(sequence - 2, 0), errorMessage });
    sse(res, { tool: { name, mode, status: 'failed', run_id: run.publicId, error: errorMessage } });
    throw error;
  }
  clearInterval(keepalive);

  const toolResult = execRes.result && typeof execRes.result === 'object' ? execRes.result : {};
  const failed = toolResult.status === 'error';
  const resultMeta = { steps: execRes.steps?.length || 0 };
  const errorMessage = failed ? String(toolResult.error || 'Tool failed.').slice(0, 65535) : null;
  await persistEvent({
    eventKind: failed ? 'failed' : 'completed',
    stage: 'complete',
    label: failed ? 'Failed' : 'Complete',
    message: errorMessage,
    detail: { steps: resultMeta.steps }
  });
  await runs.complete(run.id, {
    status: failed ? 'failed' : 'completed',
    stepCount: resultMeta.steps,
    searchUrl: extractSearchUrl(toolResult),
    rowsFound: promotedInteger(toolResult, 'rows_found'),
    validationPassed: promotedBoolean(toolResult, 'validation_passed'),
    attempts: promotedInteger(toolResult, 'attempts'),
    workspaceId: toolResult.workspace_uuid ? await runs.findWorkspaceId(toolResult.workspace_uuid) : null,
    result: toolResult,
    summaryMd: toolResult.summary_md || null,
    errorMessage
  });
  sse(res, { tool: { name, mode, status: 'completed', run_id: run.publicId, result_meta: resultMeta } });

  debugLog('[TOOL] completed:', name, 'run:', run.publicId);
  // CRITICAL: Return orchestration result so we can synthesize from actual tool output.
  return { execRes, run };
}

/* ---------------- router factory ---------------- */

exports.createRouter = function({ db, conversations, runs }) {
  const router = express.Router();

  router.post('/stream', async (req, res, next) => {
    // Where the request is when something fails, for the error log: the step, the tool, the
    // conversation and the run. Ids only; the question and the answers are never logged.
    const trace = { stage: 'validate', tool: null, conversationId: null, runId: null };
    try {
      const { conversationId, query } = req.body || {};
      if (!conversationId || typeof query !== 'string' || !query.trim()) {
        return res.status(400).json({ error: 'conversation_id_and_query_required' });
      }
      const config = platformConfig();
      if (query.length > config.queryMaxCharacters) {
        return res.status(413).json({ error: 'query_too_large', limit: config.queryMaxCharacters });
      }

      const conversation = await conversations.findOwned(conversationId, req.auth.visitorId);
      if (!conversation) return res.status(404).json({ error: 'conversation_not_found' });
      trace.stage = 'load_history';
      trace.conversationId = conversationId;

      // Init SSE
      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      ssePing(res);

      // Context before this turn, then the user message itself.
      const [historyRows, conversationRuns] = await Promise.all([
        conversations.history(conversation.id, config.modelHistoryMessages),
        runs.listForConversation(conversation.id)
      ]);
      trace.stage = 'store_question';
      const userMessage = await conversations.addMessage(conversation.id, 'user', query.trim());
      const callContext = {
        visitorId: req.auth.visitorId,
        conversationId: conversation.id,
        requestEventId: Number.isInteger(req.requestEventId) ? req.requestEventId : null,
        callIds: []
      };

      // Parse reply context if present (strips [[REPLY:ENSG...:GeneName]] marker)
      const replyContext = parseReplyContext(query.trim());
      const userQueryForAI = replyContext ? replyContext.cleanText : query.trim();

      // Build system message with optional gene context
let systemContent = `You are AtlasAI, a helpful assistant for exploring The Human Protein Atlas.

SCOPE: You only help with the Human Protein Atlas and the biology it covers: genes, proteins, tissues, cells, diseases, and the atlas's data and methods. A greeting, thanks or a question about what you can do gets a short reply. Any other request (general knowledge, news or politics, recipes, coding, anything unrelated to the atlas) gets no tool and only this reply: "${orchestrator.OUT_OF_SCOPE_REPLY}"

TOOL USAGE RULES (check rule 5 clarify_hpa FIRST before choosing tools 1-4):
1. deep_research_hpa: Use for ANY search query including:
   - New searches ("find liver-enriched genes")
   - Filtering/refining previous results ("how many of these are in brain", "which ones are not detected in heart")
   - When filtering, COMBINE the original criteria with the new constraint
   - Whether a specific gene (like BRCA1) is in previous results
2. investigator_hpa: For detailed info about a specific gene
3. dictionary_expert_hpa: For ANY definition, histology, pathology, educational, OR about-HPA question:
   - "What is X?" questions about biological concepts, tissues, or cell structures
   - Histology requests ("show me liver histology", "what does kidney tissue look like")
   - Cancer/pathology topics ("neuroendocrine tumors", "lung cancer histology")
   - Cell biology terms ("mitochondria", "golgi apparatus", "endoplasmic reticulum")
   - About HPA itself: "what is HPA?", "who runs HPA?", "how to download data?", "latest release?", "how to cite?"
   USE "question" param (not "topic") for about-HPA questions. USE "topic" param for histology/pathology.
4. aso_hpa: Autonomous Scientific Orchestrator for multi-step analysis with charts/figures:
   - Comparing gene expression across tissues ("compare liver vs kidney enzymes")
   - Generating charts: heatmaps, scatter plots, bar charts, lollipop charts
   - Multi-gene multi-tissue analysis ("expression of TP53, BRCA1, EGFR across 5 tissues")
   - Any request needing measurements, ranking, and visualization
   - deep_research_hpa runs ONE atlas search: every gene matching categories the search filters on. A request that also ranks genes or asks for the top, most or best ones (by a value or by specificity), applies a cut-off to a measured value, or compares gene sets is a study: use aso_hpa
5. clarify_hpa: ${CLARIFY_RULE}

QUESTIONNAIRE ANSWERS: a user message that starts with "The user just answered a questionnaire" carries the answers to the
questions clarify_hpa asked. Take the original request from the earlier user message, apply the answers, and call the right
tool among 1-4 with the combined request. Never call clarify_hpa in reply to answers.

CRITICAL RULES:
- NEVER make up numbers or statistics. If the user asks "how many" or wants to filter results, you MUST use deep_research_hpa to get the actual count.
- NEVER answer definition or histology questions from your own knowledge. ALWAYS use dictionary_expert_hpa for topics like "what is X", tissue structure, cancer types, or cell biology concepts.
- FIRST check if a key biological or analytical definition is left unstated (rule 5): if so, call clarify_hpa BEFORE deep_research_hpa or aso_hpa.
- Otherwise, if the user asks for charts, plots, expression comparisons, or multi-step analysis, use aso_hpa.`;


      if (replyContext) {
        systemContent += `\n\nIMPORTANT CONTEXT: The user is asking specifically about the gene ${replyContext.geneName} (${replyContext.ensg}). Focus your response on this gene. You can find detailed information at https://www.proteinatlas.org/${replyContext.ensg}`;
        debugLog('[REPLY] User asking about gene:', replyContext.geneName, replyContext.ensg);
      }

      const modelHistory = buildModelHistory(historyRows, conversationRuns);
      const base = [
        { role: 'system', content: systemContent },
        ...modelHistory,
        { role: 'user', content: userQueryForAI }
      ];
      const answerBase = [
        { role: 'system', content: buildAnswerSystemPrompt(replyContext) },
        ...modelHistory,
        { role: 'user', content: userQueryForAI }
      ];

      // Ask the model if any tool should be used
      trace.stage = 'choose_tool';
      const toolCalls = await inference.withContext(
        { ...callContext, purpose: 'router' },
        () => proposeTools({ messages: base })
      );
      let finalText = '';
      let finalCallId = null;
      let run = null;

      if (toolCalls.length > 0 && toolCalls[0]?.function?.name) {
        let toolCall = toolCalls[0];
        let toolName = toolCall.function.name;
        trace.tool = toolName;
        trace.stage = 'preface';
        const toolArgs = (() => { try { return JSON.parse(toolCall.function.arguments || '{}'); } catch { return {}; } })();

        // Pre-message (single sentence); a clarification takes seconds and speaks for itself.
        const readerRun = toolName === 'dictionary_expert_hpa' && Boolean(toolArgs.question);
        const preambleText = (toolName === 'clarify_hpa' || readerRun) ? '' : await inference.withContext(
          { ...callContext, purpose: 'preface' },
          () => streamPrefaceStrict({ baseMessages: base, res, toolName })
        );

        // Execute the tool and stream progress (pass the raw user query!)
        trace.stage = 'tool';
        const toolInput = {
          res,
          db,
          runs,
          conversation,
          userMessage,
          callContext,
          rawUserQuery: query,
          historyText: historyRows.slice(-6).map(row => `${row.role}: ${String(row.text || '').slice(0, 400)}`).join('\n'),
          visitorId: req.auth.visitorId
        };
        let toolRun = await runSingleToolAndStream({ ...toolInput, toolCall, preambleText });

        // A search that stopped on criteria the atlas search cannot express goes on as a study in
        // the same reply, as its own run, instead of ending the reply on the search's error.
        const study = orchestrator.studyForUnexpressible(toolName, toolRun.execRes?.result, { userText: userQueryForAI, searchGoal: toolArgs.goal });
        if (study) {
          const handoverText = 'The search alone cannot express all of this request, so I am running a study instead.';
          sse(res, { phase: 'pre', delta: ` ${handoverText}` });
          toolCall = { id: 'study-after-search', type: 'function', function: { name: study.name, arguments: JSON.stringify(study.args) } };
          toolName = study.name;
          toolRun = await runSingleToolAndStream({ ...toolInput, toolCall, preambleText: handoverText });
        }
        run = toolRun.run;
        trace.runId = run?.id ?? null;
        const toolResult = toolRun.execRes;

        // Send investigator resources BEFORE synthesis (so they appear above)
        const resources = toolResult?.result?.mode === 'reader' ? [] : (toolResult?.result?.resources || []);   // the reader panel shows its own pages
        if (resources.length > 0) {
          debugLog('[RESOURCES] sending before synthesis:', resources.length, 'resources');
          sse(res, { resources });
        }

        // Send dictionary images BEFORE synthesis (so they appear as answer starts)
        const dictionaryResult = toolResult?.result;
        if (toolName === 'dictionary_expert_hpa' && dictionaryResult?.images?.length > 0) {
          const dictionaryData = {
            dictionary_url: dictionaryResult.dictionary_url,
            matched_category: dictionaryResult.matched_category,
            category_type: dictionaryResult.category_type,
            isMultiTopic: dictionaryResult.isMultiTopic || false,
            categories: dictionaryResult.categories || [],
            images: dictionaryResult.images,
            related_links: dictionaryResult.related_links || []
          };
          debugLog('[DICTIONARY] sending before synthesis:', dictionaryData.images.length, 'images');
          sse(res, { dictionary_images: dictionaryData });
        }

        // Send ASO chart artifacts BEFORE synthesis (so images appear above text)
        if (toolName === 'aso_hpa' && toolResult?.result?.artifacts) {
          // Chart specifications only; the rendered PNGs sit next to them in the workspace.
          const chartArtifacts = reportFigureArtifacts(toolResult.result).filter(a => /\.json$/.test(String(a.storage_uri || '')));
          const wsUuid = toolResult.result.workspace_uuid;
          if (chartArtifacts.length > 0 && wsUuid) {
            const charts = chartArtifacts.map(a => ({
              artifact_uuid: a.artifact_uuid,
              url: `/workspaces/${wsUuid}/artifacts/${path.basename(a.storage_uri)}`,
              summary: a.summary
            }));
            debugLog('[ASO] sending', charts.length, 'chart(s) before synthesis');
            sse(res, { aso_charts: charts });
          }
        }

        // Send the clarification questions BEFORE synthesis (the chat shows them as cards under the text)
        if (toolName === 'clarify_hpa' && Array.isArray(toolResult?.result?.questions) && toolResult.result.questions.length > 0) {
          sse(res, { questionnaire: { reason: toolResult.result.reason ?? null, questions: toolResult.result.questions } });
        }

        // Synthesize final answer from the tool's actual output
        debugLog('[SYNTH] after tool; streaming final answer');
        trace.stage = 'synthesis';

        // Different synthesis styles based on tool type
        let styleSystemMessage;
if (toolName === 'clarify_hpa') {
  styleSystemMessage =
    "The request was ambiguous and the questions that settle it are displayed as cards under your text; the user picks an option or types an answer for each. " +
    "In one or two sentences say what is unclear and ask the user to answer the questions below. " +
    "Do not list the questions or the options yourself, and do not answer the request.";
} else if (toolName === 'dictionary_expert_hpa') {
  // Dictionary mode: histology/pathology (a question about the atlas is answered by the reader below, verbatim)
  styleSystemMessage =
    "The tool retrieved educational content from the HPA Dictionary. " +
    "Your job is to ANSWER THE USER'S ORIGINAL QUESTION using this content as your source. " +
    "Do NOT just summarize the page - directly address what they asked. " +
    "Examples: " +
    "- If they asked 'what is glioma?' → Explain what glioma is using the content. " +
    "- If they asked 'show me liver histology' → Describe the liver's histological features. " +
    "- If they asked 'what cells are in the kidney?' → Answer about kidney cell types from the content. " +
    "Mention that tissue images are displayed below for visual reference. " +
    "Keep your answer focused and relevant to their question.";
} else if (toolName === 'investigator_hpa') {
          // For investigator: Present the comprehensive answer directly
          styleSystemMessage =
            "The tool has returned comprehensive information about the gene. " +
            "Present the answer field from the result DIRECTLY and COMPLETELY to the user. " +
            "Do NOT summarize or paraphrase - output the full detailed answer as-is. " +
            "You may add a brief intro like 'Here's what I found about [gene]:' but then present ALL the data. " +
            "The user wants to see all the specific values, numbers, and details.";
        } else if (toolName === 'aso_hpa') {
          // For ASO: Summarize the scientific analysis and reference charts
          styleSystemMessage =
            "A study just completed: a planned graph of operations over the Human Protein Atlas whose full report, " +
            "figures and graph are displayed above your text. Give the reader the answer in 3-6 sentences: the main " +
            "finding, the strongest candidates or numbers with their node ids in brackets as the report cites them " +
            "(for example [n16]), and any limitation the report states (steps that failed, requirements the database " +
            "could not express). Use only what the report says. Do not repeat the report or list every gene.";
        } else {
          // For deep_research and others: Brief confirmation style
          styleSystemMessage =
            "Provide a brief confirmation of the search results. State the count of results. " +
            "Example: 'I found 267 liver-enriched genes! The results are displayed below.' " +
            "Keep it to 1-3 short sentences. " +
            "IMPORTANT: If the tool output mentions 'Limitations' or filters that couldn't be matched, " +
            "you MUST briefly tell the user what was approximated (e.g., 'Note: HPA doesn't have a specific filter for X, so I used Y instead.'). " +
            "Do NOT list gene names. No links needed. " +
            "If zero results, explain that the specific filter combination returned no matches and suggest adjusting the query.";
        }

        const { primaryMessages, retryMessages } = buildSynthesisMessages({
          base,
          answerBase,
          styleSystemMessage,
          toolCall,
          toolResult,
          supportsToolRoleMessages: Boolean(getActiveModel().supportsToolRoleMessages)
        });

        let text;
        if (toolName === 'dictionary_expert_hpa' && toolResult?.result?.mode === 'reader') {
          // The reader's answer is verified quotes from the atlas's pages: the chat renders the structured
          // result as quote cards, the text form is what the conversation stores. No model rewrite.
          const r = toolResult.result;
          sse(res, { reader: { question: r.question, text: r.text || '', citations: r.citations || [], pages: r.pages || [], dropped_sentences: r.dropped_sentences || [], not_found: r.not_found || '' } });
          text = r.summary_md || 'The atlas pages read did not answer this question.';
        } else {
          ({ text } = await inference.withContext(
            { ...callContext, purpose: 'synthesis', runId: run.id },
            () => streamAnswerWithRetry({
              messages: primaryMessages,
              retryMessages,
              fallbackText: fallbackTextForTool(toolName, toolResult),
              onToken: (delta) => sse(res, { token: delta }),
              logger: req.log || log,
              toolName,
              purpose: 'synthesis'
            })
          ));
        }
        finalText = (text || '').trim();
        finalCallId = callContext.callIds.at(-1) ?? null;

        // Send the search URL directly to frontend (not relying on AI to output it).
        // It is stored on the run, so reloads read it from there.
        const searchUrls = toolResult?.result?.result?.search_urls || toolResult?.result?.search_urls || [];
        if (searchUrls.length > 0) {
          sse(res, { search_url: searchUrls[0] });
        }

        // Dictionary images and resources already sent before synthesis (above)

      } else {
        // No tools: answer directly
        debugLog('[SYNTH] no tools; streaming final answer');
        trace.stage = 'answer';

        const directStyleMessage = { role: 'system', content: `Provide a concise, polite final answer. Do not mention tools or making a plan. If the request is outside the scope above, reply only with: "${orchestrator.OUT_OF_SCOPE_REPLY}"` };
        const directMessages = [...base, directStyleMessage];
        const directRetryMessages = [...answerBase, directStyleMessage];
        const { text } = await inference.withContext(
          { ...callContext, purpose: 'answer' },
          () => streamAnswerWithRetry({
            messages: directMessages,
            retryMessages: directRetryMessages,
            onToken: (delta) => sse(res, { token: delta }),
            logger: req.log || log,
            toolName: null,
            purpose: 'answer'
          })
        );
        finalText = (text || '').trim();
        finalCallId = callContext.callIds.at(-1) ?? null;
      }

      const aiText = finalText || "I'm sorry, I couldn't generate a response.";
      trace.stage = 'store_answer';
      const assistantMessage = await conversations.addMessage(conversation.id, 'assistant', aiText, {
        parentMessageId: userMessage.id,
        inferenceCallId: finalCallId
      });
      if (run) await runs.setResponseMessage(run.id, assistantMessage.id);
      await conversations.touch(conversation.id);

      // The answer's id, so the page can offer the optional evaluation prompt for it (/evaluation).
      sse(res, { done: true, message_id: assistantMessage.publicId });
      res.end();
    } catch (err) {
      if (!res.headersSent && invalidUuid(err)) {
        return res.status(400).json({ error: 'invalid_conversation_id' });
      }
      (req.log || log).error('HPA_QUERY_STREAM_ERROR', err?.message || 'Chat request failed', {
        ...trace,
        visitorId: req.auth?.visitorId || null,
        streamStarted: res.headersSent,
        error: err
      });
      if (!res.headersSent) return next(err);
      sse(res, { error: 'Internal Server Error', requestId: req.requestId || null });
      res.end();
    }
  });

  // (Optional) add a non-stream endpoint if needed; mirror the same logic.
  return router;
};

exports.buildAnswerSystemPrompt = buildAnswerSystemPrompt;
exports.buildSynthesisMessages = buildSynthesisMessages;
exports.fallbackTextForTool = fallbackTextForTool;
exports.streamAnswerWithRetry = streamAnswerWithRetry;
