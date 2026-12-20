'use strict';

// Synthesis prompt isolation and recovery when a final synthesis call ends with
// malformed_function_call or empty text.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWithStubs } = require('../helpers/deskStudyFixture');

function mockLogger() {
  const events = [];
  return {
    events,
    info(event, msg, fields) { events.push({ level: 'info', event, msg, fields }); },
    warn(event, msg, fields) { events.push({ level: 'warn', event, msg, fields }); },
    error(event, msg, fields) { events.push({ level: 'error', event, msg, fields }); }
  };
}

async function loadQueryModule(overrides = {}) {
  const logger = overrides.logger || mockLogger();
  const completionsCreate = overrides.completionsCreate || (async () => (async function* () {})());
  const mod = await loadWithStubs('src/http/routes/query.js', {
    '../../system/orchestrator': {
      OUT_OF_SCOPE_REPLY: 'I only help with the Human Protein Atlas.',
      getToolSpecs: () => [],
      execute: async () => ({}),
      studyForUnexpressible: () => null
    },
    '../../system/agents/clarify': { ANSWERED_PREFIX: 'The user just answered a questionnaire:' },
    '../../system/aso/reportFigures': { reportFigureArtifacts: () => [] },
    '../../inference/gateway': {
      inference: {
        chat: { completions: { create: completionsCreate } },
        withContext: (_ctx, fn) => fn()
      },
      getActiveModel: () => ({ configKey: 'vertex-gemini-3.8-flash', modelId: 'gemini-3.8-flash', supportsToolRoleMessages: false })
    },
    '../../config/runtime': { requireBoolean: () => false },
    '../timeline': { buildModelHistory: () => [] },
    '../../policy/config': { platformConfig: () => ({ queryMaxCharacters: 4000, modelHistoryMessages: 20 }) },
    '../../logging/logger': { joinArgs: (...a) => a.join(' '), log: logger }
  });
  return { mod, logger };
}

test('synthesis system prompt omits tool-selection rules and forbids tool calls', async () => {
  const { mod } = await loadQueryModule();
  const prompt = mod.buildAnswerSystemPrompt(null);
  assert.doesNotMatch(prompt, /TOOL USAGE RULES/);
  assert.doesNotMatch(prompt, /deep_research_hpa|investigator_hpa|dictionary_expert_hpa|aso_hpa|clarify_hpa/);
  assert.match(prompt, /Do not call, invoke, or emit any tool/i);

  const withGene = mod.buildAnswerSystemPrompt({ geneName: 'EGFR', ensg: 'ENSG00000146648' });
  assert.match(withGene, /EGFR \(ENSG00000146648\)/);
  assert.doesNotMatch(withGene, /TOOL USAGE RULES/);
});

test('first synthesis attempt matches v1.1.0 byte-for-byte while retry strips tool rules and tool-role messages', async () => {
  const { mod } = await loadQueryModule();
  const base = [
    { role: 'system', content: 'TOOL USAGE RULES: 1. deep_research_hpa' },
    { role: 'user', content: 'Earlier question' },
    { role: 'assistant', content: 'Earlier answer' },
    { role: 'user', content: 'Tell me about EGFR in glioma' }
  ];
  const answerBase = [
    { role: 'system', content: mod.buildAnswerSystemPrompt(null) },
    ...base.slice(1)
  ];
  const styleSystemMessage = 'Present the answer directly.';
  const toolCall = { id: 'call_1', type: 'function', function: { name: 'investigator_hpa', arguments: '{"gene":"EGFR"}' } };
  const toolResult = { status: 'ok', result: { answer: 'EGFR is expressed in glioma.', summary_md: 'EGFR summary' } };

  // v1.1.0 construction for supportsToolRoleMessages = false
  const expectedNonToolRoleV110 = [
    ...base,
    { role: 'system', content: styleSystemMessage },
    { role: 'user', content: `Tool output:\n${JSON.stringify(toolResult.result)}` }
  ];
  const nonToolRole = mod.buildSynthesisMessages({
    base,
    answerBase,
    styleSystemMessage,
    toolCall,
    toolResult,
    supportsToolRoleMessages: false
  });
  assert.deepEqual(nonToolRole.primaryMessages, expectedNonToolRoleV110);
  assert.equal(nonToolRole.retryMessages[0].content, answerBase[0].content);
  assert.doesNotMatch(nonToolRole.retryMessages[0].content, /TOOL USAGE RULES/);

  // v1.1.0 construction for supportsToolRoleMessages = true
  const expectedToolRoleV110 = [
    ...base,
    { role: 'assistant', content: null, tool_calls: [toolCall] },
    {
      role: 'tool',
      tool_call_id: toolCall.id,
      content: JSON.stringify({ status: 'ok', summary_md: null, result: toolResult.result })
    },
    { role: 'system', content: styleSystemMessage }
  ];
  const toolRole = mod.buildSynthesisMessages({
    base,
    answerBase,
    styleSystemMessage,
    toolCall,
    toolResult,
    supportsToolRoleMessages: true
  });
  assert.deepEqual(toolRole.primaryMessages, expectedToolRoleV110);
  assert.equal(toolRole.retryMessages[0].content, answerBase[0].content);
  assert.equal(toolRole.retryMessages.some(m => m.role === 'tool' || Array.isArray(m.tool_calls)), false);
  assert.match(toolRole.retryMessages.at(-1).content, /^Tool output:/);
});

test('streamAnswerWithRetry retries once on malformed_function_call with empty text and streams the recovery answer', async () => {
  const calls = [];
  const tokens = [];
  const { mod, logger } = await loadQueryModule({
    completionsCreate: async (request) => {
      calls.push(request.messages);
      if (calls.length === 1) {
        return (async function* () {
          yield { choices: [{ delta: {}, finish_reason: 'malformed_function_call' }] };
        })();
      }
      return (async function* () {
        yield { choices: [{ delta: { content: 'Found 267 liver-enriched genes.' }, finish_reason: null }] };
        yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
      })();
    }
  });

  const primary = [{ role: 'user', content: 'q' }];
  const retry = [{ role: 'user', content: 'q-plain' }];
  const out = await mod.streamAnswerWithRetry({
    messages: primary,
    retryMessages: retry,
    fallbackText: 'Fallback summary',
    onToken: (t) => tokens.push(t),
    logger,
    toolName: 'deep_research_hpa',
    purpose: 'synthesis'
  });

  assert.equal(calls.length, 2);
  assert.equal(out.retried, true);
  assert.equal(out.usedFallback, false);
  assert.equal(out.text, 'Found 267 liver-enriched genes.');
  assert.equal(tokens.join(''), 'Found 267 liver-enriched genes.');
  assert.equal(logger.events.length, 1);
  assert.equal(logger.events[0].event, 'SYNTHESIS_EMPTY_RETRY');
  assert.equal(logger.events[0].fields.finishReason, 'malformed_function_call');
  assert.equal(calls[1][0].content, 'q-plain');
  assert.match(calls[1].at(-1).content, /Do not attempt any tool or function call/);
});

test('streamAnswerWithRetry falls back to tool summary_md when both synthesis attempts return empty', async () => {
  const tokens = [];
  let attempts = 0;
  const { mod, logger } = await loadQueryModule({
    completionsCreate: async () => {
      attempts += 1;
      return (async function* () {
        yield { choices: [{ delta: {}, finish_reason: 'malformed_function_call' }] };
      })();
    }
  });

  const fallback = mod.fallbackTextForTool('investigator_hpa', {
    result: { summary_md: 'GPNMB: HPA release 26 contains brain tissue IHC but no primary glioma scRNA-seq.' }
  });

  const out = await mod.streamAnswerWithRetry({
    messages: [{ role: 'user', content: 'GPNMB in glioma' }],
    retryMessages: [{ role: 'user', content: 'GPNMB in glioma' }],
    fallbackText: fallback,
    onToken: (t) => tokens.push(t),
    logger,
    toolName: 'investigator_hpa',
    purpose: 'synthesis'
  });

  assert.equal(attempts, 2);
  assert.equal(out.retried, true);
  assert.equal(out.usedFallback, true);
  assert.equal(out.text, fallback);
  assert.equal(tokens.join(''), fallback);
  assert.deepEqual(logger.events.map(e => e.event), ['SYNTHESIS_EMPTY_RETRY', 'SYNTHESIS_FALLBACK_SUMMARY']);
});

test('streamAnswerWithRetry does not retry when attempt 1 returns text', async () => {
  let attempts = 0;
  const { mod, logger } = await loadQueryModule({
    completionsCreate: async () => {
      attempts += 1;
      return (async function* () {
        yield { choices: [{ delta: { content: 'Hello!' }, finish_reason: null }] };
        yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
      })();
    }
  });

  const out = await mod.streamAnswerWithRetry({
    messages: [{ role: 'user', content: 'hi' }],
    onToken: () => {},
    logger,
    purpose: 'answer'
  });

  assert.equal(attempts, 1);
  assert.equal(out.retried, false);
  assert.equal(out.usedFallback, false);
  assert.equal(out.text, 'Hello!');
  assert.equal(logger.events.length, 0);
});
